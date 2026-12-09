import { EspDevice } from '../../src/api/espDevice';
import { EspSocket } from '../../src/api/espSocket';
import { encodeFrame } from '../../src/api/framer';
import { ListEntitiesBinarySensorResponse, BinarySensorStateResponse } from '../../src/api/protobuf/api';
import { MessageTypes } from '../../src/api/requestResponseMatching';
import { BinarySensorComponent } from '../../src/components/binarySensor';
import { createInMemoryConnection } from '../testHelpers/inMemoryConnection';

describe('device boolean freshness', () => {
    it('does not deliver a multicast frame to later subscribers after a synchronous reconnect', () => {
        const { connection, server } = createInMemoryConnection();
        const socket = new EspSocket('localhost', 6053, { connection });
        const later: number[] = [];
        socket.espData$.subscribe(() => {
            server.disconnect();
            server.connect();
        });
        socket.espData$.subscribe((data) => later.push(data.type));
        server.connect();
        server.push(Buffer.from(encodeFrame(MessageTypes.PingResponse, new Uint8Array())));
        expect(later).toEqual([]);
        socket.terminate();
    });

    it('keeps the new codec active when reconnect happens inside the disconnect error callback', () => {
        const { connection, server } = createInMemoryConnection();
        const device = new EspDevice('localhost', '', 6053, { connection });
        server.connect();
        device.error$.subscribe(() => {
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
        });
        server.disconnect();
        expect(device.components.sensor).toBeInstanceOf(BinarySensorComponent);
        device.terminate();
    });

    it.each([false, true])('drops the remainder of an old chunk after disconnect (reconnect=%s)', (reconnect) => {
        const { connection, server } = createInMemoryConnection();
        const device = new EspDevice('localhost', '', 6053, { connection });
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
        const seen: boolean[] = [];
        sensor.state$.subscribe((state) => {
            seen.push(!!state.state);
            if (state.state) {
                server.disconnect();
                if (reconnect) server.connect();
            }
        });
        const frame = (state: boolean): Uint8Array =>
            encodeFrame(
                MessageTypes.BinarySensorStateResponse,
                BinarySensorStateResponse.encode({ key: 1, state, missingState: false }).finish(),
            );
        server.push(Buffer.concat([frame(true), frame(false)]));
        expect(seen).toEqual([true]);
        expect(sensor.freshStatus).toBeUndefined();
        device.terminate();
    });

    it('does not deliver an old value to another observer after synchronous reconnect', () => {
        const { connection, server } = createInMemoryConnection();
        const device = new EspDevice('localhost', '', 6053, { connection });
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
        sensor.freshStatus$.subscribe((status) => {
            if (status === true) {
                server.disconnect();
                server.connect();
            }
        });
        const seen: (boolean | undefined)[] = [];
        sensor.freshStatus$.subscribe((status) => seen.push(status));
        server.push(
            Buffer.from(
                encodeFrame(
                    MessageTypes.BinarySensorStateResponse,
                    BinarySensorStateResponse.encode({ key: 1, state: true, missingState: false }).finish(),
                ),
            ),
        );
        expect(sensor.freshStatus).toBeUndefined();
        expect(seen).not.toContain(true);
        expect(server.written.filter((frame) => frame[2] === Number(MessageTypes.HelloRequest))).toHaveLength(2);
        server.push(
            Buffer.from(
                encodeFrame(
                    MessageTypes.BinarySensorStateResponse,
                    BinarySensorStateResponse.encode({ key: 1, state: false, missingState: false }).finish(),
                ),
            ),
        );
        expect(sensor.freshStatus).toBe(false);
        device.terminate();
    });

    it('invalidates all components before completing any freshness stream at device teardown', () => {
        const { connection, server } = createInMemoryConnection();
        const device = new EspDevice('localhost', '', 6053, { connection });
        server.connect();
        for (const key of [1, 2]) {
            server.push(
                Buffer.from(
                    encodeFrame(
                        MessageTypes.ListEntitiesBinarySensorResponse,
                        ListEntitiesBinarySensorResponse.encode({
                            ...ListEntitiesBinarySensorResponse.decode(new Uint8Array()),
                            key,
                            objectId: `sensor${key}`,
                        }).finish(),
                    ),
                ),
            );
            server.push(
                Buffer.from(
                    encodeFrame(
                        MessageTypes.BinarySensorStateResponse,
                        BinarySensorStateResponse.encode({ key, state: true, missingState: false }).finish(),
                    ),
                ),
            );
        }
        const first = device.components.sensor1 as BinarySensorComponent;
        const second = device.components.sensor2 as BinarySensorComponent;
        const observed: (boolean | undefined)[] = [];
        first.freshState$.subscribe({
            complete: () => {
                server.disconnect();
                server.connect();
                server.push(
                    Buffer.from(
                        encodeFrame(
                            MessageTypes.BinarySensorStateResponse,
                            BinarySensorStateResponse.encode({ key: 2, state: true, missingState: false }).finish(),
                        ),
                    ),
                );
                observed.push(second.freshStatus);
            },
        });
        device.terminate();
        expect(observed).toEqual([undefined]);
    });

    it('invalidates every component before notifying any observer of a disconnect', () => {
        const { connection, server } = createInMemoryConnection();
        const device = new EspDevice('localhost', '', 6053, { connection });
        server.connect();
        for (const key of [1, 2]) {
            server.push(
                Buffer.from(
                    encodeFrame(
                        MessageTypes.ListEntitiesBinarySensorResponse,
                        ListEntitiesBinarySensorResponse.encode({
                            ...ListEntitiesBinarySensorResponse.decode(new Uint8Array()),
                            key,
                            objectId: `sensor${key}`,
                        }).finish(),
                    ),
                ),
            );
            server.push(
                Buffer.from(
                    encodeFrame(
                        MessageTypes.BinarySensorStateResponse,
                        BinarySensorStateResponse.encode({ key, state: true, missingState: false }).finish(),
                    ),
                ),
            );
        }
        const first = device.components.sensor1 as BinarySensorComponent;
        const second = device.components.sensor2 as BinarySensorComponent;
        const observed: (boolean | undefined)[] = [];
        first.freshStatus$.subscribe((value) => {
            if (value === undefined) observed.push(second.freshStatus);
        });
        server.disconnect();
        expect(observed).toEqual([undefined]);
        device.terminate();
    });

    it('invalidates a retained value immediately when the connection drops', () => {
        const { connection, server } = createInMemoryConnection();
        const device = new EspDevice('localhost', '', 6053, { connection });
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
        expect(sensor.freshStatus).toBe(true);
        server.disconnect();
        expect(sensor.freshStatus).toBeUndefined();
        device.terminate();
    });
});
