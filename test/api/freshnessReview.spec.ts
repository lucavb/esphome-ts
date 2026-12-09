import { EspDevice } from '../../src/api/espDevice';
import { take } from 'rxjs';
import { EspSocket } from '../../src/api/espSocket';
import { encodeFrame } from '../../src/api/framer';
import {
    BinarySensorStateResponse,
    ListEntitiesBinarySensorResponse,
    ListEntitiesSensorResponse,
    ListEntitiesSwitchResponse,
    SwitchStateResponse,
} from '../../src/api/protobuf/api';
import { MessageTypes } from '../../src/api/requestResponseMatching';
import { BinarySensorComponent } from '../../src/components/binarySensor';
import { SensorComponent } from '../../src/components/sensor';
import { SwitchComponent } from '../../src/components/switch';
import { createInMemoryConnection } from '../testHelpers/inMemoryConnection';

function setup() {
    const { connection, server } = createInMemoryConnection();
    const device = new EspDevice('test', '', 6053, { connection });
    const send = (type: MessageTypes, payload: Uint8Array): void =>
        server.push(Buffer.from(encodeFrame(type, payload)));
    const listSensor = (key: number): void =>
        send(
            MessageTypes.ListEntitiesBinarySensorResponse,
            ListEntitiesBinarySensorResponse.encode({
                ...ListEntitiesBinarySensorResponse.decode(new Uint8Array()),
                key,
                objectId: `entity${key}`,
            }).finish(),
        );
    const listSwitch = (key: number): void =>
        send(
            MessageTypes.ListEntitiesSwitchResponse,
            ListEntitiesSwitchResponse.encode({
                ...ListEntitiesSwitchResponse.decode(new Uint8Array()),
                key,
                objectId: `entity${key}`,
            }).finish(),
        );
    const listNumber = (key: number): void =>
        send(
            MessageTypes.ListEntitiesSensorResponse,
            ListEntitiesSensorResponse.encode({
                ...ListEntitiesSensorResponse.decode(new Uint8Array()),
                key,
                objectId: `entity${key}`,
            }).finish(),
        );
    const sensorReport = (key: number, state: boolean): void =>
        send(
            MessageTypes.BinarySensorStateResponse,
            BinarySensorStateResponse.encode({ key, state, missingState: false }).finish(),
        );
    const switchReport = (key: number, state: boolean): void =>
        send(
            MessageTypes.SwitchStateResponse,
            SwitchStateResponse.encode({ key, state, missingState: false }).finish(),
        );
    server.connect();
    return { device, server, listSensor, listSwitch, listNumber, sensorReport, switchReport };
}

describe('freshness review regressions', () => {
    it.each([false, true])('recreates a manually terminated switch on rediscovery (reconnect=%s)', (reconnect) => {
        const h = setup();
        h.listSwitch(1);
        h.switchReport(1, true);
        const old = h.device.components.entity1 as SwitchComponent;
        old.terminate();
        if (reconnect) {
            h.server.disconnect();
            h.server.connect();
        }
        h.listSwitch(1);
        const current = h.device.components.entity1 as SwitchComponent;
        expect(current === old).toBe(false);
        expect(current.freshState.status).toBe('unknown');
        const observed: (boolean | undefined)[] = [];
        current.freshStatus$.subscribe((value) => observed.push(value));
        h.switchReport(1, false);
        expect(current.freshStatus).toBe(false);
        expect(observed).toEqual([undefined, false]);
        expect(old.freshState.status).toBe('stale');
        const before = h.server.written.length;
        current.turnOn();
        expect(h.server.written).toHaveLength(before + 1);
        h.device.terminate();
    });

    it('blocks replacement callbacks and later calls from commanding the terminated switch', () => {
        const h = setup();
        h.listSwitch(1);
        const old = h.device.components.entity1 as SwitchComponent;
        h.switchReport(1, true);
        const before = h.server.written.length;
        old.freshState$.subscribe((state) => {
            if (state.status === 'stale') old.turnOn();
        });
        h.listSensor(1);
        old.turnOff();
        expect(h.server.written.length).toBe(before);
        h.device.terminate();
    });

    it('does not install an obsolete kind after replacement callback reconnects and rediscovers', () => {
        const h = setup();
        h.listSwitch(1);
        const old = h.device.components.entity1 as SwitchComponent;
        h.switchReport(1, true);
        let rediscovered: unknown;
        old.freshState$.subscribe((state) => {
            if (state.status === 'stale') {
                h.server.disconnect();
                h.server.connect();
                h.listNumber(1);
                rediscovered = h.device.components.entity1;
            }
        });
        h.listSensor(1);
        expect(rediscovered).toBeInstanceOf(SensorComponent);
        expect(h.device.components.entity1).toBe(rediscovered);
        h.device.terminate();
    });
    it('recreates the original kind if it is rediscovered during its own retirement', () => {
        const h = setup();
        h.listSwitch(1);
        const old = h.device.components.entity1 as SwitchComponent;
        old.freshState$.subscribe((state) => {
            if (state.status === 'stale') {
                h.server.disconnect();
                h.server.connect();
                h.listSwitch(1);
            }
        });
        h.listSensor(1);
        const current = h.device.components.entity1;
        expect(current).toBeInstanceOf(SwitchComponent);
        expect(current === old).toBe(false);
        h.switchReport(1, true);
        expect((current as SwitchComponent).freshStatus).toBe(true);
        h.device.terminate();
    });

    it('replays the current legacy report when subscribed inside a fresh report callback', () => {
        const h = setup();
        h.listSensor(1);
        const sensor = h.device.components.entity1 as BinarySensorComponent;
        h.sensorReport(1, false);
        const seen: boolean[] = [];
        sensor.freshState$.subscribe((fresh) => {
            if (fresh.status === 'valid' && fresh.value) {
                sensor.state$.pipe(take(1)).subscribe((state) => seen.push(!!state.state));
                expect(sensor.status).toBe(true);
            }
        });
        h.sensorReport(1, true);
        expect(seen).toEqual([true]);
        h.device.terminate();
    });
    it('keeps a nested legacy subscription ordered when its replay reconnects and reports again', () => {
        const h = setup();
        h.listSensor(1);
        const sensor = h.device.components.entity1 as BinarySensorComponent;
        h.sensorReport(1, false);
        const late: boolean[] = [];
        const existing: boolean[] = [];
        sensor.state$.subscribe((event) => existing.push(!!event.state));
        sensor.freshState$.subscribe((fresh) => {
            if (fresh.status === 'valid' && fresh.value) {
                sensor.state$.subscribe((event) => {
                    late.push(!!event.state);
                    if (event.state) {
                        h.server.disconnect();
                        h.server.connect();
                        h.sensorReport(1, false);
                    }
                });
            }
        });
        h.sensorReport(1, true);
        expect(late).toEqual([true, false]);
        expect(existing).toEqual([false]);
        expect(sensor.freshStatus).toBe(false);
        h.device.terminate();
    });

    it('ignores a state response of another entity kind even when its key matches', () => {
        const h = setup();
        h.listSensor(1);
        const sensor = h.device.components.entity1 as BinarySensorComponent;
        h.switchReport(1, true);
        expect(sensor.freshState.status).toBe('unknown');
        expect(sensor.ready).toBe(false);
        h.sensorReport(1, false);
        expect(sensor.freshStatus).toBe(false);
        h.listSwitch(2);
        const toggle = h.device.components.entity2 as SwitchComponent;
        h.sensorReport(2, true);
        expect(toggle.freshState.status).toBe('unknown');
        h.switchReport(2, true);
        expect(toggle.freshStatus).toBe(true);
        h.device.terminate();
    });

    it('does not publish an in-flight legacy report after its session disconnects', () => {
        const h = setup();
        h.listSensor(1);
        const sensor = h.device.components.entity1 as BinarySensorComponent;
        sensor.freshStatus$.subscribe((value) => {
            if (value === true) h.server.disconnect();
        });
        const seen: boolean[] = [];
        sensor.state$.subscribe((state) => seen.push(!!state.state));
        h.sensorReport(1, true);
        expect(seen).toEqual([]);
        expect(sensor.freshState.status).toBe('stale');
        h.device.terminate();
    });

    it('suppresses an older legacy report resumed after a reentrant new-session report', () => {
        const h = setup();
        h.listSensor(1);
        const sensor = h.device.components.entity1 as BinarySensorComponent;
        sensor.freshStatus$.subscribe((value) => {
            if (value === true) {
                h.server.disconnect();
                h.server.connect();
                h.sensorReport(1, false);
            }
        });
        const seen: boolean[] = [];
        sensor.state$.subscribe((state) => seen.push(!!state.state));
        h.sensorReport(1, true);
        expect(seen).toEqual([false]);
        expect(sensor.status).toBe(false);
        h.device.terminate();
    });

    it('suppresses an old legacy multicast after a legacy observer receives a newer report', () => {
        const h = setup();
        h.listSensor(1);
        const sensor = h.device.components.entity1 as BinarySensorComponent;
        sensor.state$.subscribe((state) => {
            if (state.state) {
                h.server.disconnect();
                h.server.connect();
                h.sensorReport(1, false);
            }
        });
        const seen: boolean[] = [];
        sensor.state$.subscribe((state) => seen.push(!!state.state));
        h.sensorReport(1, true);
        expect(seen).toEqual([false]);
        h.device.terminate();
    });

    it('does not replay a newly reported value when an older invalidation loop resumes', () => {
        const h = setup();
        h.listSensor(1);
        h.listSensor(2);
        const first = h.device.components.entity1 as BinarySensorComponent;
        const second = h.device.components.entity2 as BinarySensorComponent;
        h.sensorReport(1, true);
        h.sensorReport(2, true);
        first.freshState$.subscribe((state) => {
            if (state.status === 'stale') {
                h.server.connect();
                h.sensorReport(2, false);
            }
        });
        const seen: string[] = [];
        second.freshState$.subscribe((state) =>
            seen.push(state.status === 'valid' ? String(state.value) : state.status),
        );
        h.server.disconnect();
        expect(seen).toEqual(['true', 'false']);
        h.device.terminate();
    });

    it('still notifies a later observer of stale when reconnect has no new report', () => {
        const h = setup();
        h.listSensor(1);
        h.listSensor(2);
        h.sensorReport(1, true);
        h.sensorReport(2, true);
        const first = h.device.components.entity1 as BinarySensorComponent;
        const second = h.device.components.entity2 as BinarySensorComponent;
        first.freshState$.subscribe((state) => {
            if (state.status === 'stale') h.server.connect();
        });
        const seen: string[] = [];
        second.freshState$.subscribe((state) => seen.push(state.status));
        h.server.disconnect();
        expect(seen).toEqual(['valid', 'stale']);
        expect(second.freshStatus).toBeUndefined();
        h.device.terminate();
    });

    it('emits stale before completing during entity replacement and device termination', () => {
        const h = setup();
        h.listSensor(1);
        h.listSensor(2);
        h.sensorReport(1, true);
        h.sensorReport(2, true);
        const first = h.device.components.entity1 as BinarySensorComponent;
        const second = h.device.components.entity2 as BinarySensorComponent;
        const replacement: string[] = [];
        first.freshState$.subscribe({
            next: (s) => replacement.push(s.status),
            complete: () => replacement.push('complete'),
        });
        h.listSwitch(1);
        expect(replacement).toEqual(['valid', 'stale', 'complete']);
        const teardown: string[] = [];
        second.freshState$.subscribe({
            next: (s) => teardown.push(s.status),
            complete: () => teardown.push('complete'),
        });
        h.device.terminate();
        expect(teardown).toEqual(['valid', 'stale', 'complete']);
    });

    it('blocks commands from another component inside a teardown callback', () => {
        const h = setup();
        h.listSensor(1);
        h.listSwitch(2);
        h.switchReport(2, true);
        const first = h.device.components.entity1 as BinarySensorComponent;
        const toggle = h.device.components.entity2 as SwitchComponent;
        const observed: (boolean | undefined)[] = [];
        first.freshState$.subscribe({
            next: (state) => {
                if (state.status === 'stale') {
                    observed.push(toggle.freshStatus);
                    toggle.turnOn();
                }
            },
            complete: () => toggle.turnOn(),
        });
        const before = h.server.written.length;
        h.device.terminate();
        expect(observed).toEqual([undefined]);
        expect(h.server.written.length).toBe(before);
    });

    it('preserves repeated adapter connection values on public connected$', () => {
        const { connection, server } = createInMemoryConnection();
        const socket = new EspSocket('test', 6053, { connection });
        const seen: boolean[] = [];
        socket.connected$.subscribe((v) => seen.push(v));
        server.connect();
        server.connect();
        server.disconnect();
        server.disconnect();
        expect(seen).toEqual([false, true, true, false, false]);
        socket.terminate();
    });
});
