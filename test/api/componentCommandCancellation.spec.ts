import { EspDevice } from '../../src/api/espDevice';
import { EspSocket } from '../../src/api/espSocket';
import { Subject } from 'rxjs';
import { createFrameParser, encodeFrame } from '../../src/api/framer';
import {
    ListEntitiesBinarySensorResponse,
    ListEntitiesSwitchResponse,
    SwitchCommandRequest,
} from '../../src/api/protobuf/api';
import { MessageTypes } from '../../src/api/requestResponseMatching';
import { SwitchComponent } from '../../src/components/switch';
import { ComponentTable } from '../../src/components/componentTable';
import { type StateResponses } from '../../src/components/componentKinds';
import { createInMemoryConnection } from '../testHelpers/inMemoryConnection';

describe('component-owned socket commands', () => {
    it('cancels replacement-owner sends but preserves other owners and direct socket sends', () => {
        const { connection, server } = createInMemoryConnection();
        const socket = new EspSocket('test', 6053, { connection });
        const table = new ComponentTable({
            stateEvents$: new Subject<StateResponses>(),
            connection: socket,
            apiVersion: { major: 1, minor: 8 },
        });
        table.setConnected(false);
        for (const key of [1, 2]) {
            table.applyListFrame({
                type: MessageTypes.ListEntitiesSwitchResponse,
                payload: ListEntitiesSwitchResponse.encode({
                    ...ListEntitiesSwitchResponse.decode(new Uint8Array()),
                    key,
                    objectId: `s${key}`,
                }).finish(),
            });
        }
        (table.byId.s1 as SwitchComponent).turnOn();
        (table.byId.s2 as SwitchComponent).turnOff();
        socket.sendEspMessage(MessageTypes.PingRequest, new Uint8Array());
        table.applyListFrame({
            type: MessageTypes.ListEntitiesBinarySensorResponse,
            payload: ListEntitiesBinarySensorResponse.encode({
                ...ListEntitiesBinarySensorResponse.decode(new Uint8Array()),
                key: 1,
                objectId: 's1',
            }).finish(),
        });
        server.connect();
        const parser = createFrameParser();
        const frames = server.written.flatMap((bytes) => parser.push(Buffer.from(bytes)));
        expect(
            frames
                .filter((frame) => frame.type === MessageTypes.SwitchCommandRequest)
                .map((frame) => SwitchCommandRequest.decode(frame.payload).key),
        ).toEqual([2]);
        expect(frames.filter((frame) => frame.type === MessageTypes.PingRequest)).toHaveLength(1);
        table.terminate();
        socket.terminate();
    });
    it('cancels only a terminated component’s disconnected socket sends', () => {
        const { connection, server } = createInMemoryConnection();
        const device = new EspDevice('test', '', 6053, { connection });
        server.connect();
        for (const key of [1, 2]) {
            server.push(
                Buffer.from(
                    encodeFrame(
                        MessageTypes.ListEntitiesSwitchResponse,
                        ListEntitiesSwitchResponse.encode({
                            ...ListEntitiesSwitchResponse.decode(new Uint8Array()),
                            key,
                            objectId: `s${key}`,
                        }).finish(),
                    ),
                ),
            );
        }
        const retired = device.components.s1 as SwitchComponent;
        const retained = device.components.s2 as SwitchComponent;
        server.disconnect();
        retired.turnOn();
        retained.turnOn();
        retired.turnOff();
        retired.terminate();
        server.written.length = 0;
        server.connect();
        const parser = createFrameParser();
        const commands = server.written
            .flatMap((bytes) => parser.push(Buffer.from(bytes)))
            .filter((frame) => frame.type === MessageTypes.SwitchCommandRequest)
            .map((frame) => SwitchCommandRequest.decode(frame.payload).key);
        expect(commands).toEqual([2]);
        device.terminate();
    });
});
