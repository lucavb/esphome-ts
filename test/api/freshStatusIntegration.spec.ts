import { EspDevice } from '../../src/api/espDevice';
import { encodeFrame } from '../../src/api/framer';
import {
    BinarySensorStateResponse,
    DeviceInfoResponse,
    HelloResponse,
    ListEntitiesBinarySensorResponse,
    ListEntitiesSwitchResponse,
    SwitchStateResponse,
} from '../../src/api/protobuf/api';
import { MessageTypes } from '../../src/api/requestResponseMatching';
import { BinarySensorComponent } from '../../src/components/binarySensor';
import { SwitchComponent } from '../../src/components/switch';
import { createInMemoryConnection } from '../testHelpers/inMemoryConnection';

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('freshness across complete device sessions', () => {
    it.each([false, true])('tracks sensor and switch including equal reconnect report %s', async (value) => {
        const { connection, server } = createInMemoryConnection();
        const device = new EspDevice('localhost', '', 6053, { connection });
        const send = (type: MessageTypes, payload = new Uint8Array()): void => {
            server.push(Buffer.from(encodeFrame(type, payload)));
        };
        const handshake = async (): Promise<void> => {
            server.connect();
            await flush();
            send(
                MessageTypes.HelloResponse,
                HelloResponse.encode({ serverInfo: 'test', apiVersionMajor: 1, apiVersionMinor: 14 }).finish(),
            );
            await flush();
            send(
                MessageTypes.DeviceInfoResponse,
                DeviceInfoResponse.encode(DeviceInfoResponse.decode(new Uint8Array())).finish(),
            );
            await flush();
            send(
                MessageTypes.ListEntitiesBinarySensorResponse,
                ListEntitiesBinarySensorResponse.encode({
                    ...ListEntitiesBinarySensorResponse.decode(new Uint8Array()),
                    key: 1,
                    objectId: 'sensor',
                }).finish(),
            );
            send(
                MessageTypes.ListEntitiesSwitchResponse,
                ListEntitiesSwitchResponse.encode({
                    ...ListEntitiesSwitchResponse.decode(new Uint8Array()),
                    key: 2,
                    objectId: 'switch',
                }).finish(),
            );
            send(MessageTypes.ListEntitiesDoneResponse);
            await flush();
        };
        const report = (missingState: boolean): void => {
            send(
                MessageTypes.BinarySensorStateResponse,
                BinarySensorStateResponse.encode({ key: 1, state: value, missingState }).finish(),
            );
            send(
                MessageTypes.SwitchStateResponse,
                SwitchStateResponse.encode({ key: 2, state: value, missingState }).finish(),
            );
        };
        await handshake();
        const sensor = device.components.sensor as BinarySensorComponent;
        const toggle = device.components.switch as SwitchComponent;
        expect(sensor.freshState.status).toBe('unknown');
        expect(toggle.freshState.status).toBe('unknown');
        report(false);
        expect(sensor.freshStatus).toBe(value);
        expect(toggle.freshStatus).toBe(value);
        const sensorEvents: (boolean | undefined)[] = [];
        const switchEvents: (boolean | undefined)[] = [];
        const s = sensor.freshStatus$.subscribe((v) => sensorEvents.push(v));
        const t = toggle.freshStatus$.subscribe((v) => switchEvents.push(v));
        server.disconnect();
        expect(sensor.freshState.status).toBe('stale');
        expect(toggle.freshState.status).toBe('stale');
        expect(sensor.status).toBe(value);
        s.unsubscribe();
        t.unsubscribe();
        await handshake();
        expect(device.components.sensor).toBe(sensor);
        expect(device.components.switch).toBe(toggle);
        expect(sensor.freshState.status).toBe('stale');
        expect(toggle.freshState.status).toBe('stale');
        sensor.freshStatus$.subscribe((v) => sensorEvents.push(v));
        toggle.freshStatus$.subscribe((v) => switchEvents.push(v));
        report(false);
        expect(sensor.freshStatus).toBe(value);
        expect(toggle.freshStatus).toBe(value);
        report(true);
        expect(sensor.freshState.status).toBe('missing');
        expect(toggle.freshState.status).toBe('missing');
        report(false);
        expect(sensor.freshStatus).toBe(value);
        expect(toggle.freshStatus).toBe(value);
        expect(sensorEvents).toEqual([value, undefined, undefined, value, undefined, value]);
        expect(switchEvents).toEqual([value, undefined, undefined, value, undefined, value]);
        device.terminate();
    });
});
