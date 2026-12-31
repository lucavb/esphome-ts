import { Subject } from 'rxjs';
import { LightComponent } from '../../src/components/light';
import { EspSocket } from '../../src/api/espSocket';
import { createFrameParser, encodeFrame } from '../../src/api/framer';
import { ColorMode, LightCommandRequest, LightStateResponse } from '../../src/api/protobuf/api';
import { MessageTypes } from '../../src/api/requestResponseMatching';
import { createInMemoryConnection } from '../testHelpers/inMemoryConnection';

const RGB = ColorMode.COLOR_MODE_RGB;
const WHITE = ColorMode.COLOR_MODE_COLD_WARM_WHITE;
const entity = {
    key: 42,
    objectId: 'light',
    name: 'light',
    uniqueId: '',
    effects: [],
    supportsBrightness: false,
    supportsRgb: false,
    supportedColorModes: [RGB, WHITE],
};

function matchingReportScenario(apply: boolean): { before: ColorMode; after: ColorMode; trace: string[] } {
    const { connection, server } = createInMemoryConnection();
    const trace: string[] = [];
    const parser = createFrameParser();
    const originalWrite = connection.write.bind(connection);
    let physicalMode: ColorMode = WHITE;
    connection.write = (bytes): void => {
        originalWrite(bytes);
        for (const frame of parser.push(Buffer.from(bytes))) {
            if (frame.type !== MessageTypes.LightCommandRequest) continue;
            trace.push(`write:${Buffer.from(frame.payload).toString('hex')}`);
            const command = LightCommandRequest.decode(frame.payload);
            if (command.hasColorMode && apply) physicalMode = command.colorMode;
            if (command.hasColorBrightness && !command.hasColorMode) physicalMode = RGB;
        }
    };
    const socket = new EspSocket('test', 6053, { connection });
    const states = new Subject<{ key: number; colorMode: ColorMode }>();
    const light = new LightComponent(entity, states, socket);
    const subscription = socket.espData$.subscribe(({ type, payload }) => {
        if (type === MessageTypes.LightStateResponse) states.next(LightStateResponse.decode(payload));
    });
    const report = (mode: ColorMode): void => {
        const payload = LightStateResponse.encode({
            ...LightStateResponse.decode(new Uint8Array()),
            key: 42,
            colorMode: mode,
        }).finish();
        trace.push(`report:${Buffer.from(payload).toString('hex')}`);
        server.push(Buffer.from(encodeFrame(MessageTypes.LightStateResponse, payload)));
    };
    try {
        socket.open();
        server.connect();
        report(WHITE);
        light.hsv = { hue: 120, saturation: 100, value: 100 };
        // Identical input: stale in the lost case, current in the applied case.
        report(RGB);
        const before = physicalMode;
        light.colorBrightness = 50;
        return { before, after: physicalMode, trace };
    } finally {
        light.terminate();
        subscription.unsubscribe();
        socket.terminate();
    }
}

describe('color brightness: ambiguity must fail closed at the wire', () => {
    it('exposes every rejection without an RxJS error channel, including after termination', () => {
        const states = new Subject<{ key: number; colorMode: ColorMode }>();
        const light = new LightComponent(entity, states, { sendEspMessage: () => undefined });
        type Rejection = { value: number; reason: string };
        type Channel = { subscribe: (observer: { next: (event: Rejection) => void; error: () => void }) => void };
        const api = light as unknown as {
            colorBrightnessRejections$: Channel;
            setColorBrightness: (value: number) => Rejection;
        };
        expect(api.colorBrightnessRejections$).toBeDefined();
        const events: Rejection[] = [];
        let errored = false;
        api.colorBrightnessRejections$.subscribe({
            next: (event) => events.push(event),
            error: () => {
                errored = true;
            },
        });
        light.colorBrightness = 20;
        expect(api.setColorBrightness(30)).toMatchObject({ value: 30, reason: 'mode-unconfirmed' });
        light.terminate();
        light.colorBrightness = 40;
        expect(events).toEqual([
            { status: 'rejected', value: 20, reason: 'mode-unconfirmed' },
            { status: 'rejected', value: 30, reason: 'mode-unconfirmed' },
            { status: 'rejected', value: 40, reason: 'terminated' },
        ]);
        expect(errored).toBe(false);
        const replay: Rejection[] = [];
        api.colorBrightnessRejections$.subscribe({
            next: (event) => replay.push(event),
            error: () => {
                errored = true;
            },
        });
        expect(replay).toEqual([{ status: 'rejected', value: 40, reason: 'terminated' }]);
        expect(errored).toBe(false);
    });

    it('rejects both indistinguishable histories, including a stale matching report', () => {
        const dropped = matchingReportScenario(false);
        const applied = matchingReportScenario(true);
        expect(dropped.before).toBe(WHITE);
        expect(applied.before).toBe(RGB);
        expect(dropped.trace).toEqual(applied.trace);
        expect(dropped.after).toBe(WHITE);
        expect(applied.after).toBe(RGB);
    });

    it.each([
        { initial: WHITE, target: RGB },
        { initial: RGB, target: WHITE },
    ])('rejects after socket timeout and reconnect: $initial to $target', async ({ initial, target }) => {
        vi.useFakeTimers();
        const { connection, server } = createInMemoryConnection();
        const socket = new EspSocket('test', 6053, { connection });
        const states = new Subject<{ key: number; colorMode: ColorMode }>();
        const light = new LightComponent(entity, states, socket);
        const reasons: string[] = [];
        const sub = light.colorBrightnessRejections$.subscribe((event) => reasons.push(event.reason));
        try {
            socket.open();
            server.connect();
            states.next({ key: 42, colorMode: initial });
            server.disconnect();
            light.setColorMode(target);
            expect(light.setColorBrightness(20).reason).toBe('mode-unconfirmed');
            await vi.advanceTimersByTimeAsync(5001);
            server.connect();
            states.next({ key: 42, colorMode: initial });
            light.colorBrightness = 40;
            states.next({ key: 42, colorMode: target });
            light.colorBrightness = 60;
            const parser = createFrameParser();
            const commands = server.written
                .flatMap((bytes) => parser.push(Buffer.from(bytes)))
                .filter((frame) => frame.type === MessageTypes.LightCommandRequest)
                .map((frame) => LightCommandRequest.decode(frame.payload));
            expect(commands).toHaveLength(0);
            expect(reasons).toEqual(['mode-unconfirmed', 'mode-unconfirmed', 'mode-unconfirmed']);
        } finally {
            sub.unsubscribe();
            light.terminate();
            socket.terminate();
            vi.useRealTimers();
        }
    });

    it('preserves an unexpired mode command across reconnect without queuing brightness', async () => {
        vi.useFakeTimers();
        const { connection, server } = createInMemoryConnection();
        const socket = new EspSocket('test', 6053, { connection });
        const states = new Subject<{ key: number; colorMode: ColorMode }>();
        const light = new LightComponent(entity, states, socket);
        try {
            socket.open();
            server.connect();
            states.next({ key: 42, colorMode: RGB });
            server.disconnect();
            light.setColorMode(WHITE);
            light.colorBrightness = 30;
            await vi.advanceTimersByTimeAsync(4999);
            server.connect();
            states.next({ key: 42, colorMode: WHITE });
            expect(light.setColorBrightness(40).reason).toBe('mode-unconfirmed');
            const parser = createFrameParser();
            const commands = server.written
                .flatMap((bytes) => parser.push(Buffer.from(bytes)))
                .filter((frame) => frame.type === MessageTypes.LightCommandRequest)
                .map((frame) => LightCommandRequest.decode(frame.payload));
            expect(commands).toHaveLength(1);
            expect(commands[0].colorMode).toBe(WHITE);
            expect(commands[0].hasColorBrightness).toBe(false);
        } finally {
            light.terminate();
            socket.terminate();
            vi.useRealTimers();
        }
    });

    it('does not release a rejected brightness at the 30-second command fallback', async () => {
        vi.useFakeTimers();
        const { connection, server } = createInMemoryConnection();
        const socket = new EspSocket('test', 6053, { connection });
        const states = new Subject<{ key: number; colorMode: ColorMode }>();
        const light = new LightComponent(entity, states, socket);
        try {
            socket.open();
            server.connect();
            states.next({ key: 42, colorMode: RGB });
            light.setColorMode(WHITE);
            expect(light.setColorBrightness(50).reason).toBe('mode-unconfirmed');
            await vi.advanceTimersByTimeAsync(30001);
            const parser = createFrameParser();
            const commands = server.written
                .flatMap((bytes) => parser.push(Buffer.from(bytes)))
                .filter((frame) => frame.type === MessageTypes.LightCommandRequest)
                .map((frame) => LightCommandRequest.decode(frame.payload));
            expect(commands).toHaveLength(1);
            expect(commands[0].hasColorBrightness).toBe(false);
        } finally {
            light.terminate();
            socket.terminate();
            vi.useRealTimers();
        }
    });

    it('does not leave a brightness send behind when a disconnected component is cancelled', () => {
        const { connection, server } = createInMemoryConnection();
        const socket = new EspSocket('test', 6053, { connection });
        const states = new Subject<{ key: number; colorMode: ColorMode }>();
        const light = new LightComponent(entity, states, socket);
        const events: string[] = [];
        const sub = light.colorBrightnessRejections$.subscribe((event) => events.push(event.reason));
        try {
            socket.open();
            server.connect();
            states.next({ key: 42, colorMode: RGB });
            server.disconnect();
            light.setColorMode(WHITE);
            light.colorBrightness = 50;
            light.terminate();
            server.connect();
            const parser = createFrameParser();
            const commands = server.written
                .flatMap((bytes) => parser.push(Buffer.from(bytes)))
                .filter((frame) => frame.type === MessageTypes.LightCommandRequest);
            expect(commands).toHaveLength(0);
            expect(events).toEqual(['mode-unconfirmed']);
        } finally {
            sub.unsubscribe();
            light.terminate();
            socket.terminate();
        }
    });

    it('rejects before initial state, through replacement and rebind, and after cancellation', () => {
        const states = new Subject<{ key: number; colorMode: ColorMode }>();
        const rebound = new Subject<{ key: number; colorMode: ColorMode }>();
        const writes: LightCommandRequest[] = [];
        const light = new LightComponent(entity, states, {
            sendEspMessage: (_type, data) => {
                writes.push(LightCommandRequest.decode(data));
            },
        });
        const events: string[] = [];
        const sub = light.colorBrightnessRejections$.subscribe((event) => events.push(event.reason));
        try {
            light.colorBrightness = 10;
            states.next({ key: 42, colorMode: RGB });
            light.setColorMode(WHITE);
            light.setColorMode(RGB);
            light.colorBrightness = 20;
            states.next({ key: 42, colorMode: WHITE });
            light.rebind({ state$: rebound, entity });
            rebound.next({ key: 42, colorMode: RGB });
            light.colorBrightness = 30;
            light.setColorMode(WHITE);
            light.terminate();
            light.colorBrightness = 40;
            expect(writes).toHaveLength(3);
            expect(writes.every((command) => !command.hasColorBrightness)).toBe(true);
            expect(events).toEqual(['mode-unconfirmed', 'mode-unconfirmed', 'mode-unconfirmed', 'terminated']);
        } finally {
            sub.unsubscribe();
            light.terminate();
        }
    });

    it('returns an explicit rejected status for every call', () => {
        const states = new Subject<{ key: number; colorMode: ColorMode }>();
        const light = new LightComponent(entity, states, { sendEspMessage: () => undefined });
        try {
            expect(light.setColorBrightness(50)).toMatchObject({ status: 'rejected', reason: 'mode-unconfirmed' });
        } finally {
            light.terminate();
        }
    });

    it('also rejects zero and positive writes for a single advertised RGB mode', () => {
        const states = new Subject<{ key: number; colorMode: ColorMode }>();
        const writes: Uint8Array[] = [];
        const light = new LightComponent({ ...entity, supportedColorModes: [RGB] }, states, {
            sendEspMessage: (_type, payload) => {
                writes.push(payload);
            },
        });
        try {
            states.next({ key: 42, colorMode: RGB });
            light.colorBrightness = 0;
            states.next({ key: 42, colorMode: RGB });
            light.colorBrightness = 50;
            expect(writes).toHaveLength(0);
        } finally {
            light.terminate();
        }
    });

    it('reports invalid values and unsupported lights without throwing', () => {
        const states = new Subject<{ key: number; colorMode: ColorMode }>();
        const light = new LightComponent({ ...entity, supportedColorModes: [WHITE] }, states, {
            sendEspMessage: () => {
                throw new Error('unexpected write');
            },
        });
        try {
            expect(light.setColorBrightness(Number.NaN).reason).toBe('invalid-value');
            expect(light.setColorBrightness(50).reason).toBe('unsupported');
        } finally {
            light.terminate();
        }
    });
});
