import { createServer, type Socket } from 'node:net';
import { once } from 'node:events';
import { filter, firstValueFrom, skip, Subject, timeout } from 'rxjs';
import { EspDevice, MessageTypes, SwitchComponent } from '../../src';
import { createFrameParser, encodeFrame } from '../../src/api/framer';

describe('switch freshness after TCP reconnect', () => {
    it('keeps an identical report stale until the new session reports it', async () => {
        const subscriptions = new Subject<Socket>();
        const sockets = new Set<Socket>();
        const server = createServer((socket) => {
            sockets.add(socket);
            socket.on('close', () => sockets.delete(socket));
            const parser = createFrameParser();
            socket.on('data', (chunk: Buffer) => {
                for (const frame of parser.push(chunk)) {
                    const send = (type: MessageTypes, payload: number[] = []): void => {
                        socket.write(encodeFrame(type, Uint8Array.from(payload)));
                    };
                    switch (frame.type) {
                        case MessageTypes.HelloRequest:
                            send(MessageTypes.HelloResponse, [8, 1, 16, 14]);
                            break;
                        case MessageTypes.ConnectRequest:
                            send(MessageTypes.ConnectResponse);
                            break;
                        case MessageTypes.DeviceInfoRequest:
                            send(MessageTypes.DeviceInfoResponse);
                            break;
                        case MessageTypes.ListEntitiesRequest:
                            // object_id=switch, fixed32 key=42, name=switch
                            send(
                                MessageTypes.ListEntitiesSwitchResponse,
                                [
                                    10, 6, 115, 119, 105, 116, 99, 104, 21, 42, 0, 0, 0, 26, 6, 115, 119, 105, 116, 99,
                                    104,
                                ],
                            );
                            send(MessageTypes.ListEntitiesDoneResponse);
                            break;
                        case MessageTypes.SubscribeStatesRequest:
                            subscriptions.next(socket);
                            break;
                    }
                }
            });
        });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Expected TCP address');
        let device: EspDevice | undefined;
        try {
            const first = firstValueFrom(subscriptions.pipe(timeout(5000)));
            device = new EspDevice('127.0.0.1', '', address.port);
            const firstSocket = await first;
            await firstValueFrom(device.discovery$.pipe(filter(Boolean), timeout(5000)));
            const component = device.components.switch;
            expect(component).toBeInstanceOf(SwitchComponent);
            const sw = component as SwitchComponent;
            expect(sw.freshState).toEqual({ status: 'unknown' });
            const initial = firstValueFrom(
                sw.freshState$.pipe(
                    filter((s) => s.status === 'valid'),
                    timeout(5000),
                ),
            );
            // Raw protobuf: fixed32 key 42, state true; missing_state omitted.
            firstSocket.write(encodeFrame(MessageTypes.SwitchStateResponse, Uint8Array.from([13, 42, 0, 0, 0, 16, 1])));
            expect(await initial).toEqual({ status: 'valid', value: true });
            const stale = firstValueFrom(
                sw.freshState$.pipe(
                    filter((s) => s.status === 'stale'),
                    timeout(5000),
                ),
            );
            const second = firstValueFrom(subscriptions.pipe(timeout(5000)));
            const rediscovered = firstValueFrom(device.discovery$.pipe(skip(1), filter(Boolean), timeout(5000)));
            firstSocket.destroy();
            await stale;
            const secondSocket = await second;
            await rediscovered;
            expect(secondSocket).not.toBe(firstSocket);
            expect(device.components.switch).toBe(sw);
            expect(sw.freshState).toEqual({ status: 'stale' });
            expect(sw.freshStatus).toBeUndefined();
            expect(sw.currentStatus).toBe(true);
            const recovered = firstValueFrom(
                sw.freshState$.pipe(
                    filter((s) => s.status === 'valid'),
                    timeout(5000),
                ),
            );
            secondSocket.write(
                encodeFrame(MessageTypes.SwitchStateResponse, Uint8Array.from([13, 42, 0, 0, 0, 16, 1])),
            );
            expect(await recovered).toEqual({ status: 'valid', value: true });
            expect(sw.freshStatus).toBe(true);
        } finally {
            device?.terminate();
            for (const socket of sockets) socket.destroy();
            await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
            subscriptions.complete();
        }
    }, 12000);
});
