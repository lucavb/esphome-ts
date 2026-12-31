import { config, Subject } from 'rxjs';
import { ColorBrightnessRejectedError, EspDevice, LightComponent, MessageTypes } from '../../src';
import { encodeFrame, createFrameParser } from '../../src/api/framer';
import {
    ColorMode,
    LightCommandRequest,
    LightStateResponse,
    ListEntitiesLightResponse,
} from '../../src/api/protobuf/api';
import { createInMemoryConnection } from '../testHelpers/inMemoryConnection';

const RGB = ColorMode.COLOR_MODE_RGB;
const WHITE = ColorMode.COLOR_MODE_COLD_WARM_WHITE;

function setup(modes: number[] = [RGB, WHITE]): {
    device: EspDevice;
    light: LightComponent;
    report: () => void;
    commands: () => LightCommandRequest[];
    disconnect: () => void;
    connect: () => void;
    list: (modes: number[]) => void;
    malformed: () => void;
    addLight: (key: number) => LightComponent;
} {
    const { connection, server } = createInMemoryConnection();
    const device = new EspDevice('test', '', 6053, { connection });
    server.connect();
    const entity = {
        ...ListEntitiesLightResponse.decode(new Uint8Array()),
        key: 42,
        objectId: 'light',
        supportedColorModes: modes,
    };
    server.push(
        Buffer.from(
            encodeFrame(MessageTypes.ListEntitiesLightResponse, ListEntitiesLightResponse.encode(entity).finish()),
        ),
    );
    const light = device.components.light as LightComponent;
    const report = (): void => {
        const state = { ...LightStateResponse.decode(new Uint8Array()), key: 42, colorMode: RGB };
        server.push(
            Buffer.from(encodeFrame(MessageTypes.LightStateResponse, LightStateResponse.encode(state).finish())),
        );
    };
    const commands = (): LightCommandRequest[] => {
        const parser = createFrameParser();
        return server.written
            .flatMap((bytes) => parser.push(Buffer.from(bytes)))
            .filter((frame) => frame.type === MessageTypes.LightCommandRequest)
            .map((frame) => LightCommandRequest.decode(frame.payload));
    };
    const list = (newModes: number[]): void => {
        server.push(
            Buffer.from(
                encodeFrame(
                    MessageTypes.ListEntitiesLightResponse,
                    ListEntitiesLightResponse.encode({ ...entity, supportedColorModes: newModes }).finish(),
                ),
            ),
        );
    };
    const malformed = (): void => {
        server.push(Buffer.from(encodeFrame(MessageTypes.DeviceInfoResponse, Uint8Array.from([10, 255]))));
    };
    const addLight = (key: number): LightComponent => {
        const other = { ...entity, key, objectId: `light${key}` };
        server.push(
            Buffer.from(
                encodeFrame(MessageTypes.ListEntitiesLightResponse, ListEntitiesLightResponse.encode(other).finish()),
            ),
        );
        return device.components[other.objectId] as LightComponent;
    };
    return {
        device,
        light,
        report,
        commands,
        disconnect: () => server.disconnect(),
        connect: () => server.connect(),
        list,
        malformed,
        addLight,
    };
}

describe('legacy colorBrightness setter rejection visibility', () => {
    it('reports a typed rejection without requiring any subscription', () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const h = setup();
        try {
            h.light.colorBrightness = 50;
            expect(log).toHaveBeenCalledTimes(1);
            expect(log.mock.calls[0][0]).toBeInstanceOf(ColorBrightnessRejectedError);
            expect(log.mock.calls[0][0]).toMatchObject({
                name: 'ColorBrightnessRejectedError',
                reason: 'mode-unconfirmed',
                value: 50,
                key: 42,
            });
            expect(h.commands()).toHaveLength(0);
        } finally {
            h.device.terminate();
            log.mockRestore();
        }
    });

    it('reaches EspDevice.error$ inside an RxJS observer without an unhandled RxJS error', async () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const h = setup();
        const errors: unknown[] = [];
        const unhandled: unknown[] = [];
        const old = config.onUnhandledError;
        config.onUnhandledError = (error) => {
            unhandled.push(error);
        };
        const errorSub = h.device.error$.subscribe((error) => {
            errors.push(error);
        });
        const stateSub = h.light.state$.subscribe(() => {
            h.light.colorBrightness = 40;
        });
        try {
            h.report();
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(errors).toHaveLength(1);
            expect(errors[0]).toBeInstanceOf(ColorBrightnessRejectedError);
            expect(errors[0]).toMatchObject({ name: 'ColorBrightnessRejectedError', value: 40, key: 42 });
            expect(log).toHaveBeenCalledTimes(1);
            expect(unhandled).toEqual([]);
            expect(h.commands()).toHaveLength(0);
        } finally {
            stateSub.unsubscribe();
            errorSub.unsubscribe();
            h.device.terminate();
            config.onUnhandledError = old;
            log.mockRestore();
        }
    });

    it('logs both reentrant assignments while bounding device-error notifications', async () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const h = setup();
        const seen: unknown[] = [];
        const rejections: number[] = [];
        const unhandled: unknown[] = [];
        const old = config.onUnhandledError;
        config.onUnhandledError = (error) => {
            unhandled.push(error);
        };
        const sub = h.device.error$.subscribe((error) => {
            seen.push(error);
            if (seen.length === 1) h.light.colorBrightness = 20;
        });
        const rejectionSub = h.light.colorBrightnessRejections$.subscribe((event) => rejections.push(event.value));
        try {
            h.light.colorBrightness = 10;
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(seen).toHaveLength(1);
            expect(seen[0]).toMatchObject({ value: 10, reason: 'mode-unconfirmed' });
            expect(rejections).toEqual([10, 20]);
            expect(log).toHaveBeenCalledTimes(2);
            expect(h.commands()).toHaveLength(0);
            expect(unhandled).toEqual([]);
        } finally {
            sub.unsubscribe();
            rejectionSub.unsubscribe();
            h.device.terminate();
            config.onUnhandledError = old;
            log.mockRestore();
        }
    });

    it('denies raw RGB plus unknown even when the public filtered list looks like a singleton', () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const h = setup([RGB, 127]);
        try {
            h.report();
            expect(h.light.supportedColorModes).toEqual([RGB]);
            h.light.colorBrightness = 50;
            expect(h.commands()).toHaveLength(0);
            expect(log).toHaveBeenCalledTimes(1);
        } finally {
            h.device.terminate();
            log.mockRestore();
        }
    });

    it('does not flush a single-mode brightness using stale traits across reconnect', () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const h = setup([RGB]);
        const errors: unknown[] = [];
        const sub = h.device.error$.subscribe((error) => {
            errors.push(error);
        });
        try {
            h.report();
            h.disconnect();
            h.light.colorBrightness = 50;
            h.connect();
            expect(h.commands()).toHaveLength(0);
            h.list([RGB, WHITE]);
            expect(h.device.components.light).toBe(h.light);
            h.report();
            h.light.colorBrightness = 25;
            expect(h.commands()).toHaveLength(0);
            expect(errors).toHaveLength(2);
            expect(log).toHaveBeenCalledTimes(2);
        } finally {
            sub.unsubscribe();
            h.device.terminate();
            log.mockRestore();
        }
    });

    it('reports the device error before a rejection observer terminates the device', () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const h = setup();
        const errors: unknown[] = [];
        const sub = h.device.error$.subscribe((error) => errors.push(error));
        const rejection = h.light.colorBrightnessRejections$.subscribe(() => h.device.terminate());
        try {
            h.light.colorBrightness = 10;
            expect(errors).toHaveLength(1);
            expect(errors[0]).toMatchObject({ value: 10, reason: 'mode-unconfirmed' });
            expect(log).toHaveBeenCalledTimes(1);
        } finally {
            sub.unsubscribe();
            rejection.unsubscribe();
            h.device.terminate();
            log.mockRestore();
        }
    });

    it('serializes a nested rejection consistently for multiple and late subscribers', () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const h = setup();
        const first: number[] = [];
        const second: number[] = [];
        const a = h.light.colorBrightnessRejections$.subscribe((event) => {
            first.push(event.value);
            if (event.value === 10) h.light.colorBrightness = 20;
        });
        const b = h.light.colorBrightnessRejections$.subscribe((event) => second.push(event.value));
        try {
            h.light.colorBrightness = 10;
            const late: number[] = [];
            const c = h.light.colorBrightnessRejections$.subscribe((event) => late.push(event.value));
            expect(first).toEqual([10, 20]);
            expect(second).toEqual([10, 20]);
            expect(late).toEqual([20]);
            expect(log).toHaveBeenCalledTimes(2);
            c.unsubscribe();
        } finally {
            a.unsubscribe();
            b.unsubscribe();
            h.device.terminate();
            log.mockRestore();
        }
    });

    it('coalesces to the latest nested rejection even when the device-error observer reenters', () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const h = setup();
        const first: number[] = [];
        const second: number[] = [];
        const errorSub = h.device.error$.subscribe((error) => {
            if (error instanceof ColorBrightnessRejectedError && error.value === 20) h.light.colorBrightness = 30;
        });
        const a = h.light.colorBrightnessRejections$.subscribe((event) => {
            first.push(event.value);
            if (event.value === 10) h.light.colorBrightness = 20;
        });
        const b = h.light.colorBrightnessRejections$.subscribe((event) => second.push(event.value));
        try {
            h.light.colorBrightness = 10;
            const late: number[] = [];
            const c = h.light.colorBrightnessRejections$.subscribe((event) => late.push(event.value));
            expect(first).toEqual([10, 30]);
            expect(second).toEqual([10, 30]);
            expect(late).toEqual([30]);
            expect(log).toHaveBeenCalledTimes(3);
            c.unsubscribe();
        } finally {
            errorSub.unsubscribe();
            a.unsubscribe();
            b.unsubscribe();
            h.device.terminate();
            log.mockRestore();
        }
    });

    it('bounds recursive rejection observers, logs every assignment and replays only an emitted value', () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const h = setup();
        const received: number[] = [];
        const sub = h.light.colorBrightnessRejections$.subscribe((event) => {
            received.push(event.value);
            h.light.colorBrightness = event.value + 10;
        });
        try {
            h.light.colorBrightness = 10;
            const late: number[] = [];
            const lateSub = h.light.colorBrightnessRejections$.subscribe((event) => late.push(event.value));
            expect(received).toEqual([10, 20]);
            expect(late).toEqual([20]);
            expect(log.mock.calls.map(([error]) => (error as ColorBrightnessRejectedError).value)).toEqual([
                10, 20, 30,
            ]);
            expect(h.commands()).toHaveLength(0);
            lateSub.unsubscribe();
        } finally {
            sub.unsubscribe();
            h.device.terminate();
            log.mockRestore();
        }
    });

    it('returns every nested method result even when event delivery is bounded', () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const h = setup();
        const received: number[] = [];
        const results: number[] = [];
        const sub = h.light.colorBrightnessRejections$.subscribe((event) => {
            received.push(event.value);
            results.push(h.light.setColorBrightness(event.value + 10).value);
        });
        try {
            expect(h.light.setColorBrightness(10).value).toBe(10);
            expect(received).toEqual([10, 20]);
            expect(results).toEqual([20, 30]);
            expect(log).not.toHaveBeenCalled();
            expect(h.commands()).toHaveLength(0);
        } finally {
            sub.unsubscribe();
            h.device.terminate();
            log.mockRestore();
        }
    });

    it('re-arms the device error guard after an independent top-level assignment', () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const h = setup();
        const seen: number[] = [];
        const sub = h.device.error$.subscribe((error) => {
            if (error instanceof ColorBrightnessRejectedError) {
                seen.push(error.value);
                h.light.colorBrightness = error.value + 1;
            }
        });
        try {
            h.light.colorBrightness = 10;
            h.light.colorBrightness = 30;
            expect(seen).toEqual([10, 30]);
            expect(log.mock.calls.map(([error]) => (error as ColorBrightnessRejectedError).value)).toEqual([
                10, 11, 30, 31,
            ]);
        } finally {
            sub.unsubscribe();
            h.device.terminate();
            log.mockRestore();
        }
    });

    it('delivers a rejection value if an error observer terminates the device', () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const h = setup();
        const received: number[] = [];
        const errorSub = h.device.error$.subscribe(() => h.device.terminate());
        const rejectionSub = h.light.colorBrightnessRejections$.subscribe((event) => received.push(event.value));
        try {
            h.light.colorBrightness = 10;
            expect(received).toEqual([10]);
            expect(log).toHaveBeenCalledTimes(1);
        } finally {
            errorSub.unsubscribe();
            rejectionSub.unsubscribe();
            h.device.terminate();
            log.mockRestore();
        }
    });

    it('documents that terminating the device closes later error observers during dispatch', () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const h = setup();
        const first: unknown[] = [];
        const second: unknown[] = [];
        const a = h.device.error$.subscribe((error) => {
            first.push(error);
            h.device.terminate();
        });
        const b = h.device.error$.subscribe((error) => second.push(error));
        try {
            h.light.colorBrightness = 10;
            expect(first).toHaveLength(1);
            expect(second).toHaveLength(0);
            expect(log).toHaveBeenCalledTimes(1);
        } finally {
            a.unsubscribe();
            b.unsubscribe();
            h.device.terminate();
            log.mockRestore();
        }
    });

    it('resets its guard after a logging exception', () => {
        const log = vi
            .spyOn(console, 'error')
            .mockImplementationOnce(() => {
                throw new Error('logger failed');
            })
            .mockImplementation(() => undefined);
        const h = setup();
        const received: number[] = [];
        const sub = h.light.colorBrightnessRejections$.subscribe((event) => received.push(event.value));
        try {
            expect(() => {
                h.light.colorBrightness = 10;
            }).toThrow('logger failed');
            h.light.colorBrightness = 20;
            expect(received).toEqual([20]);
        } finally {
            sub.unsubscribe();
            h.device.terminate();
            log.mockRestore();
        }
    });

    it('resets both per-light guards after a custom reporter throws', () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const states = new Subject<{ key: number; colorMode: ColorMode }>();
        let reports = 0;
        const light = new LightComponent(
            {
                key: 42,
                objectId: 'light',
                name: 'light',
                uniqueId: '',
                effects: [],
                supportsBrightness: false,
                supportsRgb: false,
                supportedColorModes: [RGB],
            },
            states,
            { sendEspMessage: () => undefined },
            () => {
                reports++;
                if (reports === 1) throw new Error('reporter failed');
            },
        );
        const events: number[] = [];
        const sub = light.colorBrightnessRejections$.subscribe((event) => events.push(event.value));
        try {
            expect(() => {
                light.colorBrightness = 10;
            }).toThrow('reporter failed');
            light.colorBrightness = 20;
            expect(reports).toBe(2);
            expect(events).toEqual([20]);
            expect(log).toHaveBeenCalledTimes(2);
        } finally {
            sub.unsubscribe();
            light.terminate();
            log.mockRestore();
        }
    });

    it('does not hide an exception thrown by a consumer error observer or poison later reports', async () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const h = setup();
        const unhandled: unknown[] = [];
        const old = config.onUnhandledError;
        config.onUnhandledError = (error) => {
            unhandled.push(error);
        };
        const bad = h.device.error$.subscribe(() => {
            throw new Error('consumer failed');
        });
        try {
            h.light.colorBrightness = 10;
            await new Promise((resolve) => setTimeout(resolve, 20));
            expect(unhandled).toHaveLength(1);
            expect(unhandled[0]).toMatchObject({ message: 'consumer failed' });
            bad.unsubscribe();
            const seen: unknown[] = [];
            const good = h.device.error$.subscribe((error) => seen.push(error));
            h.light.colorBrightness = 20;
            expect(seen).toHaveLength(1);
            expect(seen[0]).toMatchObject({ value: 20 });
            good.unsubscribe();
        } finally {
            bad.unsubscribe();
            h.device.terminate();
            config.onUnhandledError = old;
            log.mockRestore();
        }
    });

    it('does not suppress unrelated device errors while reporting brightness rejection', () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const h = setup();
        const errors: unknown[] = [];
        const sub = h.device.error$.subscribe((error) => {
            errors.push(error);
            if (error instanceof ColorBrightnessRejectedError) h.malformed();
        });
        try {
            h.light.colorBrightness = 10;
            expect(errors).toHaveLength(2);
            expect(errors[0]).toBeInstanceOf(ColorBrightnessRejectedError);
            expect(errors[1]).not.toBeInstanceOf(ColorBrightnessRejectedError);
        } finally {
            sub.unsubscribe();
            h.device.terminate();
            log.mockRestore();
        }
    });

    it('bounds reentrant device-error reports across different lights on the same device', () => {
        const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const h = setup();
        const other = h.addLight(43);
        const errors: unknown[] = [];
        const sub = h.device.error$.subscribe((error) => {
            errors.push(error);
            other.colorBrightness = 20;
        });
        try {
            h.light.colorBrightness = 10;
            expect(errors).toHaveLength(1);
            expect(log.mock.calls.map(([error]) => (error as ColorBrightnessRejectedError).key)).toEqual([42, 43]);
            expect(h.commands()).toHaveLength(0);
        } finally {
            sub.unsubscribe();
            h.device.terminate();
            log.mockRestore();
        }
    });
});
