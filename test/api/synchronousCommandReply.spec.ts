import { BehaviorSubject, config, Subject } from 'rxjs';
import { EspDevice } from '../../src/api/espDevice';
import { createFrameParser, encodeFrame } from '../../src/api/framer';
import { LightCommandRequest, LightStateResponse, ListEntitiesLightResponse } from '../../src/api/protobuf/api';
import { MessageTypes } from '../../src/api/requestResponseMatching';
import { LightComponent } from '../../src/components/light';
import { createInMemoryConnection } from '../testHelpers/inMemoryConnection';

const entity = {
    key: 42,
    objectId: 'light',
    name: 'light',
    uniqueId: '',
    supportsBrightness: false,
    supportsRgb: false,
    effects: [],
};

describe('synchronous command replies', () => {
    it('keeps a nested observer command gated after a synchronous reply', () => {
        const states = new Subject<{ key: number; state: boolean }>();
        const sent: boolean[] = [];
        const light = new LightComponent(entity, states, {
            sendEspMessage: (_type, bytes) => {
                const state = LightCommandRequest.decode(bytes).state;
                sent.push(state);
                if (sent.length === 1) states.next({ key: 42, state: true });
            },
        });
        try {
            light.state$.subscribe((state) => {
                if (state.state) light.turnOff();
            });
            light.turnOn();
            light.turnOn();
            expect(sent).toEqual([true, false]);
            states.next({ key: 42, state: false });
            expect(sent).toEqual([true, false, true]);
        } finally {
            light.terminate();
        }
    });

    it('releases the gate after a synchronous sink exception', async () => {
        vi.useFakeTimers();
        const previous = config.onUnhandledError;
        const errors: unknown[] = [];
        config.onUnhandledError = (error) => errors.push(error);
        const states = new Subject<{ key: number; state: boolean }>();
        const failure = new Error('send failed');
        const sent: boolean[] = [];
        const light = new LightComponent(entity, states, {
            sendEspMessage: (_type, bytes) => {
                sent.push(LightCommandRequest.decode(bytes).state);
                if (sent.length === 1) throw failure;
            },
        });
        try {
            light.turnOn();
            light.turnOff();
            await vi.advanceTimersByTimeAsync(0);
            expect(errors).toEqual([failure]);
            expect(sent).toEqual([true, false]);
        } finally {
            light.terminate();
            config.onUnhandledError = previous;
            vi.useRealTimers();
        }
    });

    it('does not send queued commands after termination inside a sink', () => {
        vi.useFakeTimers();
        const states = new Subject<{ key: number; state: boolean }>();
        const sent: boolean[] = [];
        const light = new LightComponent(entity, states, {
            sendEspMessage: (_type, bytes) => {
                sent.push(LightCommandRequest.decode(bytes).state);
                light.terminate();
            },
        });
        try {
            light.turnOn();
            light.turnOff();
            states.next({ key: 42, state: true });
            vi.advanceTimersByTime(30_001);
            expect(sent).toEqual([true]);
        } finally {
            light.terminate();
            vi.useRealTimers();
        }
    });

    it('does not release a send from a cached state replay when rebound during handoff', () => {
        const initial = new Subject<{ key: number; state: boolean }>();
        const replacement = new BehaviorSubject({ key: 42, state: true });
        const sent: boolean[] = [];
        const light = new LightComponent(entity, initial, {
            sendEspMessage: (_type, bytes) => {
                sent.push(LightCommandRequest.decode(bytes).state);
                if (sent.length === 1) light.rebind({ entity, state$: replacement });
            },
        });
        try {
            light.turnOn();
            light.turnOff();
            expect(sent).toEqual([true]);
            replacement.next({ key: 42, state: true });
            expect(sent).toEqual([true, false]);
        } finally {
            light.terminate();
        }
    });
    it.each([false, true])('releases a direct command issued from observer=%s', (observer) => {
        const states = new Subject<{ key: number; state: boolean }>();
        const sent: boolean[] = [];
        let reply = true;
        const report = (state: boolean): void => states.next({ key: 42, state });
        const light = new LightComponent(entity, states, {
            sendEspMessage: (_type, bytes) => {
                sent.push(LightCommandRequest.decode(bytes).state);
                if (reply) {
                    reply = false;
                    report(true);
                }
            },
        });
        try {
            if (observer)
                light.state$.subscribe((state) => {
                    if (!state.state) light.turnOn();
                });
            report(false);
            if (!observer) light.turnOn();
            light.turnOff();
            expect(sent).toEqual([true, false]);
        } finally {
            light.terminate();
        }
    });

    it.each([false, true])('releases a command from observer=%s through Connection.write', (observer) => {
        const { connection, server } = createInMemoryConnection();
        const parser = createFrameParser();
        const sent: boolean[] = [];
        let reply = true;
        const report = (state: boolean): void =>
            server.push(
                Buffer.from(
                    encodeFrame(
                        MessageTypes.LightStateResponse,
                        LightStateResponse.encode({
                            ...LightStateResponse.decode(new Uint8Array()),
                            key: 42,
                            state,
                        }).finish(),
                    ),
                ),
            );
        const injected = {
            ...connection,
            write(data: Uint8Array): void {
                connection.write(data);
                for (const frame of parser.push(Buffer.from(data))) {
                    if (frame.type !== MessageTypes.LightCommandRequest) continue;
                    sent.push(LightCommandRequest.decode(frame.payload).state);
                    if (reply) {
                        reply = false;
                        report(true);
                    }
                }
            },
        };
        const device = new EspDevice('test', '', 6053, { connection: injected });
        try {
            server.connect();
            server.push(
                Buffer.from(
                    encodeFrame(
                        MessageTypes.ListEntitiesLightResponse,
                        ListEntitiesLightResponse.encode({
                            ...ListEntitiesLightResponse.decode(new Uint8Array()),
                            key: 42,
                            objectId: 'light',
                        }).finish(),
                    ),
                ),
            );
            const light = device.components.light as LightComponent;
            expect(light).toBeInstanceOf(LightComponent);
            if (observer)
                light.state$.subscribe((state) => {
                    if (!state.state) light.turnOn();
                });
            report(false);
            if (!observer) light.turnOn();
            light.turnOff();
            expect(sent).toEqual([true, false]);
        } finally {
            device.terminate();
        }
    });
});
