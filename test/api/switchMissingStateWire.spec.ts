import { once } from 'node:events';
import { firstValueFrom, filter, skip, timeout } from 'rxjs';
import { EspDevice, MessageTypes, SwitchComponent, type SwitchStateEvent } from '../../src';
import { encodeFrame } from '../../src/api/framer';
import { ListEntitiesSwitchResponse } from '../../src/api/protobuf/api';
import { EspDeviceMock } from '../testHelpers/espDeviceMock';

// Explicit wire bytes, not SwitchStateResponse.encode: fixed32 key=2, bool state=2,
// bool missing_state=4. This makes an incorrect generated field number observable.
const key = [0x0d, 0x02, 0x00, 0x00, 0x00];
const frame = (...fields: number[]): Uint8Array =>
    encodeFrame(MessageTypes.SwitchStateResponse, Uint8Array.from([...key, ...fields]));

describe('switch missing state over TCP', () => {
    it('preserves legacy status while exposing missing, off, on and missing again', async () => {
        const server = new EspDeviceMock(0);
        await once(server.server, 'listening');
        const address = server.server.address();
        if (!address || typeof address === 'string') throw new Error('expected TCP address');
        server.listEntities = [
            {
                type: MessageTypes.ListEntitiesSwitchResponse,
                data: ListEntitiesSwitchResponse.encode({
                    key: 2,
                    name: 'switch',
                    objectId: 'switch',
                    uniqueId: 'switch',
                    icon: '',
                    assumedState: false,
                }).finish(),
            },
        ];
        const device = new EspDevice('127.0.0.1', '', address.port);
        try {
            await firstValueFrom(device.discovery$.pipe(filter(Boolean), timeout(3000)));
            const component = device.components.switch;
            expect(component).toBeInstanceOf(SwitchComponent);
            const sw = component as SwitchComponent;
            const socket = server.latestSocket;
            if (!socket) throw new Error('server socket missing');
            const states: SwitchStateEvent[] = [];
            const subscription = sw.state$.subscribe((state) => states.push(state));
            const send = async (bytes: Uint8Array, state: boolean, missingState: boolean): Promise<void> => {
                const report = firstValueFrom(sw.state$.pipe(skip(sw.ready ? 1 : 0), timeout(3000)));
                socket.write(bytes);
                expect(await report).toEqual({ key: 2, state, missingState });
            };
            expect(sw.ready).toBe(false);
            expect(sw.status).toBe(false);
            expect(sw.currentStatus).toBeUndefined();
            expect(sw.freshState).toEqual({ status: 'unknown' });

            await send(frame(0x10, 0x01, 0x20, 0x01), true, true);
            expect(sw.status).toBe(true);
            expect(sw.currentStatus).toBeUndefined();
            expect(sw.freshState).toEqual({ status: 'missing' });

            // Old firmware omits field 4: a proto3 default false state is valid OFF,
            // even though this cannot distinguish a legacy placeholder from real OFF.
            await send(frame(), false, false);
            expect(sw.status).toBe(false);
            expect(sw.currentStatus).toBe(false);
            expect(sw.freshState).toEqual({ status: 'valid', value: false });

            await send(frame(0x10, 0x01), true, false);
            expect(sw.status).toBe(true);
            expect(sw.currentStatus).toBe(true);
            expect(sw.freshState).toEqual({ status: 'valid', value: true });

            await send(frame(0x20, 0x01), false, true);
            expect(sw.status).toBe(false);
            expect(sw.currentStatus).toBeUndefined();
            expect(sw.freshState).toEqual({ status: 'missing' });

            // Field 3 is not the switch missing-state flag; unknown fields are ignored.
            await send(frame(0x10, 0x01, 0x18, 0x01), true, false);
            expect(sw.currentStatus).toBe(true);
            expect(sw.freshState).toEqual({ status: 'valid', value: true });
            // An explicitly encoded false field 4 is equivalent to an omitted flag.
            await send(frame(0x20, 0x00), false, false);
            expect(sw.currentStatus).toBe(false);
            expect(sw.freshState).toEqual({ status: 'valid', value: false });
            expect(states).toEqual([
                { key: 2, state: true, missingState: true },
                { key: 2, state: false, missingState: false },
                { key: 2, state: true, missingState: false },
                { key: 2, state: false, missingState: true },
                { key: 2, state: true, missingState: false },
                { key: 2, state: false, missingState: false },
            ]);
            subscription.unsubscribe();
        } finally {
            device.terminate();
            await firstValueFrom(server.terminate());
        }
    });
});
