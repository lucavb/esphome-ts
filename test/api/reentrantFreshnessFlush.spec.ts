import { EspDevice } from '../../src/api/espDevice';
import { type Connection } from '../../src/api/connection';
import { createFrameParser, encodeFrame } from '../../src/api/framer';
import {
    DeviceInfoResponse,
    HelloResponse,
    ListEntitiesSwitchResponse,
    SwitchCommandRequest,
    SwitchStateResponse,
} from '../../src/api/protobuf/api';
import { MessageTypes } from '../../src/api/requestResponseMatching';
import { SwitchComponent } from '../../src/components/switch';
import { createInMemoryConnection } from '../testHelpers/inMemoryConnection';

describe('reentrant reconnect state reports', () => {
    it.each([
        { previous: false, missing: false },
        { previous: true, missing: false },
        { previous: false, missing: true },
    ])('handles a synchronous reconnect report: $previous / missing=$missing', ({ previous, missing }) => {
        const { connection: original, server } = createInMemoryConnection();
        const parser = createFrameParser();
        const sent: MessageTypes[] = [];
        const connection: Connection = {
            ...original,
            write(data): void {
                original.write(data);
                for (const frame of parser.push(Buffer.from(data))) {
                    sent.push(frame.type);
                    if (frame.type === MessageTypes.SwitchCommandRequest) {
                        const request = SwitchCommandRequest.decode(frame.payload);
                        server.push(
                            Buffer.from(
                                encodeFrame(
                                    MessageTypes.SwitchStateResponse,
                                    SwitchStateResponse.encode({
                                        key: request.key,
                                        state: request.state,
                                        missingState: missing,
                                    }).finish(),
                                ),
                            ),
                        );
                    }
                }
            },
        };
        const send = (type: MessageTypes, payload = new Uint8Array()): void =>
            server.push(Buffer.from(encodeFrame(type, payload)));
        const device = new EspDevice('test', '', 6053, { connection });
        server.connect();
        send(
            MessageTypes.HelloResponse,
            HelloResponse.encode({ serverInfo: 'test', apiVersionMajor: 1, apiVersionMinor: 14 }).finish(),
        );
        send(
            MessageTypes.DeviceInfoResponse,
            DeviceInfoResponse.encode(DeviceInfoResponse.decode(new Uint8Array())).finish(),
        );
        send(
            MessageTypes.ListEntitiesSwitchResponse,
            ListEntitiesSwitchResponse.encode({
                ...ListEntitiesSwitchResponse.decode(new Uint8Array()),
                key: 1,
                objectId: 'switch',
            }).finish(),
        );
        send(MessageTypes.ListEntitiesDoneResponse);
        expect(sent).toContain(MessageTypes.SubscribeStatesRequest);
        const toggle = device.components.switch as SwitchComponent;
        send(
            MessageTypes.SwitchStateResponse,
            SwitchStateResponse.encode({ key: 1, state: previous, missingState: false }).finish(),
        );
        const seen: (boolean | undefined)[] = [];
        toggle.freshStatus$.subscribe((value) => seen.push(value));
        server.disconnect();
        toggle.turnOn();
        expect(toggle.freshState.status).toBe('stale');
        server.connect();
        expect(toggle.status).toBe(true);
        if (missing) {
            expect(toggle.freshState.status).toBe('missing');
            expect(toggle.freshStatus).toBeUndefined();
            send(
                MessageTypes.SwitchStateResponse,
                SwitchStateResponse.encode({ key: 1, state: true, missingState: false }).finish(),
            );
        }
        expect(toggle.freshStatus).toBe(true);
        expect(seen).toEqual(missing ? [previous, undefined, undefined, true] : [previous, undefined, true]);
        device.terminate();
    });
});
