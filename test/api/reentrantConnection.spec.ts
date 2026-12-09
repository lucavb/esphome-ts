import { EspDevice } from '../../src/api/espDevice';
import { encodeFrame } from '../../src/api/framer';
import { BinarySensorStateResponse, ListEntitiesBinarySensorResponse } from '../../src/api/protobuf/api';
import { MessageTypes } from '../../src/api/requestResponseMatching';
import { BinarySensorComponent } from '../../src/components/binarySensor';
import { createInMemoryConnection } from '../testHelpers/inMemoryConnection';

describe('pre-existing connection subscribers', () => {
    it('does not invalidate or restart a healthy session for an ordinary duplicate true', () => {
        const { connection, server } = createInMemoryConnection();
        const device = new EspDevice('test', '', 6053, { connection });
        server.connect();
        server.push(
            Buffer.from(
                encodeFrame(
                    MessageTypes.ListEntitiesBinarySensorResponse,
                    ListEntitiesBinarySensorResponse.encode({
                        ...ListEntitiesBinarySensorResponse.decode(new Uint8Array()),
                        key: 1,
                        objectId: 'sensor',
                    }).finish(),
                ),
            ),
        );
        server.push(
            Buffer.from(
                encodeFrame(
                    MessageTypes.BinarySensorStateResponse,
                    BinarySensorStateResponse.encode({ key: 1, state: true, missingState: false }).finish(),
                ),
            ),
        );
        const sensor = device.components.sensor as BinarySensorComponent;
        const before = server.written.length;
        server.connect();
        expect(sensor.freshStatus).toBe(true);
        expect(server.written.length).toBe(before);
        device.terminate();
    });

    it('recovers the live codec after the obsolete false notification arrives', () => {
        const { connection, server } = createInMemoryConnection();
        let armed = false;
        const listener = connection.connected$.subscribe((connected) => {
            if (!connected && armed) {
                armed = false;
                server.connect();
            }
        });
        const device = new EspDevice('test', '', 6053, { connection });
        server.connect();
        server.push(
            Buffer.from(
                encodeFrame(
                    MessageTypes.ListEntitiesBinarySensorResponse,
                    ListEntitiesBinarySensorResponse.encode({
                        ...ListEntitiesBinarySensorResponse.decode(new Uint8Array()),
                        key: 1,
                        objectId: 'sensor',
                    }).finish(),
                ),
            ),
        );
        const sensor = device.components.sensor as BinarySensorComponent;
        const report = (state: boolean): void =>
            server.push(
                Buffer.from(
                    encodeFrame(
                        MessageTypes.BinarySensorStateResponse,
                        BinarySensorStateResponse.encode({ key: 1, state, missingState: false }).finish(),
                    ),
                ),
            );
        report(true);
        armed = true;
        server.disconnect();
        expect(sensor.freshState.status).toBe('stale');
        report(false);
        expect(sensor.freshStatus).toBe(false);
        device.terminate();
        listener.unsubscribe();
    });

    it('can expose the old value to an earlier disconnect listener even without reconnect', () => {
        const { connection, server } = createInMemoryConnection();
        let armed = false;
        let seenInside: boolean | undefined;
        const listener = connection.connected$.subscribe((connected) => {
            if (!connected && armed) seenInside = sensor.freshStatus;
        });
        const device = new EspDevice('test', '', 6053, { connection });
        server.connect();
        server.push(
            Buffer.from(
                encodeFrame(
                    MessageTypes.ListEntitiesBinarySensorResponse,
                    ListEntitiesBinarySensorResponse.encode({
                        ...ListEntitiesBinarySensorResponse.decode(new Uint8Array()),
                        key: 1,
                        objectId: 'sensor',
                    }).finish(),
                ),
            ),
        );
        const sensor = device.components.sensor as BinarySensorComponent;
        server.push(
            Buffer.from(
                encodeFrame(
                    MessageTypes.BinarySensorStateResponse,
                    BinarySensorStateResponse.encode({ key: 1, state: true, missingState: false }).finish(),
                ),
            ),
        );
        armed = true;
        server.disconnect();
        expect(seenInside).toBe(true);
        expect(sensor.freshState.status).toBe('stale');
        listener.unsubscribe();
        device.terminate();
    });

    it('can expose the old value to an earlier listener before invalidating on the received disconnect', () => {
        const { connection, server } = createInMemoryConnection();
        let armed = false;
        let seenBeforeReconnect: boolean | undefined;
        let seenInside: boolean | undefined;
        const listener = connection.connected$.subscribe((connected) => {
            if (!connected && armed) {
                armed = false;
                // This observer was registered first, so the library has not
                // yet received the false notification when these reads occur.
                seenBeforeReconnect = sensor.freshStatus;
                server.connect();
                seenInside = sensor.freshStatus;
            }
        });
        const device = new EspDevice('test', '', 6053, { connection });
        server.connect();
        server.push(
            Buffer.from(
                encodeFrame(
                    MessageTypes.ListEntitiesBinarySensorResponse,
                    ListEntitiesBinarySensorResponse.encode({
                        ...ListEntitiesBinarySensorResponse.decode(new Uint8Array()),
                        key: 1,
                        objectId: 'sensor',
                    }).finish(),
                ),
            ),
        );
        const sensor = device.components.sensor as BinarySensorComponent;
        const report = (state: boolean): void =>
            server.push(
                Buffer.from(
                    encodeFrame(
                        MessageTypes.BinarySensorStateResponse,
                        BinarySensorStateResponse.encode({ key: 1, state, missingState: false }).finish(),
                    ),
                ),
            );
        report(true);
        armed = true;
        server.disconnect();
        expect(seenBeforeReconnect).toBe(true);
        expect(seenInside).toBe(true);
        // Once the outer notification reaches the library, the old value is
        // invalidated even though this adapter has already reconnected.
        expect(sensor.freshState.status).toBe('stale');
        report(false);
        expect(sensor.freshStatus).toBe(false);
        device.terminate();
        listener.unsubscribe();
    });
});
