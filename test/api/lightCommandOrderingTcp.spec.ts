import { type AddressInfo } from 'net';
import { filter, firstValueFrom, take, timeout } from 'rxjs';
import { EspDevice, LightComponent, MessageTypes } from '../../src';
import { createFrameParser, encodeFrame } from '../../src/api/framer';
import { LightCommandRequest, LightStateResponse, ListEntitiesLightResponse } from '../../src/api/protobuf/api';
import { EspDeviceMock } from '../testHelpers/espDeviceMock';

/** A synthetic ESPHome peer on real loopback TCP, with no automatic light state replies. */
describe('light command ordering over TCP', () => {
    let server: EspDeviceMock;
    let device: EspDevice | undefined;
    let light: LightComponent;
    let commands: LightCommandRequest[];

    beforeEach(async () => {
        server = new EspDeviceMock(0);
        await new Promise<void>((resolve) => server.server.once('listening', resolve));
        const port = (server.server.address() as AddressInfo).port;
        const entity = {
            ...ListEntitiesLightResponse.decode(new Uint8Array()),
            key: 42,
            objectId: 'light',
            name: 'light',
        };
        server.listEntities = [
            { type: MessageTypes.ListEntitiesLightResponse, data: ListEntitiesLightResponse.encode(entity).finish() },
        ];
        device = new EspDevice('localhost', '', port);
        await firstValueFrom(device.discovery$.pipe(filter(Boolean), take(1), timeout(5000)));
        light = device.components.light as LightComponent;
        expect(light).toBeInstanceOf(LightComponent);
        const parser = createFrameParser();
        commands = [];
        server.latestSocket!.on('data', (chunk: Buffer) => {
            for (const frame of parser.push(chunk)) {
                if (frame.type === MessageTypes.LightCommandRequest) {
                    commands.push(LightCommandRequest.decode(frame.payload));
                }
            }
        });
    });

    afterEach(async () => {
        device?.terminate();
        await firstValueFrom(server.terminate());
        device = undefined;
    });

    const sendState = (state: boolean): void => {
        const payload = LightStateResponse.encode({
            ...LightStateResponse.decode(new Uint8Array()),
            key: 42,
            state,
        }).finish();
        server.latestSocket!.write(encodeFrame(MessageTypes.LightStateResponse, payload));
    };

    // A response to a later ping is a stream-order barrier: the mock's separate
    // parser has already seen any commands that the client wrote before it.
    const barrier = async (): Promise<void> => {
        const pong = firstValueFrom(
            server.types$.pipe(
                filter((type) => type === MessageTypes.PingResponse),
                take(1),
                timeout(5000),
            ),
        );
        server.ping();
        await pong;
    };

    const observed = (): [number, boolean, boolean][] => commands.map((c) => [c.key, c.hasState, c.state]);

    it('does not release a command using the state that caused the commands to be issued', async () => {
        let triggered = false;
        const sub = light.state$.subscribe(() => {
            if (triggered) return;
            triggered = true;
            light.turnOn();
            light.turnOff();
        });
        sendState(false);
        await barrier();
        expect(triggered).toBe(true);
        // No further light state was sent by the peer.
        expect(observed()).toEqual([[42, true, true]]);
        sendState(true);
        await barrier();
        expect(observed()).toEqual([
            [42, true, true],
            [42, true, false],
        ]);
        sub.unsubscribe();
    });

    it('releases a command queued by an observer behind an earlier command', async () => {
        light.turnOn();
        await barrier();
        expect(observed()).toEqual([[42, true, true]]);
        const sub = light.state$.subscribe(() => light.turnOff());
        sendState(true);
        await barrier();
        expect(observed()).toEqual([
            [42, true, true],
            [42, true, false],
        ]);
        sub.unsubscribe();
    });

    it('holds the second command when both are sent after state delivery returns', async () => {
        const state = firstValueFrom(light.state$.pipe(take(1), timeout(5000)));
        sendState(false);
        await state;
        light.turnOn();
        light.turnOff();
        await barrier();
        expect(observed()).toEqual([[42, true, true]]);
        sendState(true);
        await barrier();
        expect(observed()).toEqual([
            [42, true, true],
            [42, true, false],
        ]);
    });
});
