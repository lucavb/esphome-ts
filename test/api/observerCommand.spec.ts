import { EspDevice } from '../../src/api/espDevice';
import { createFrameParser, encodeFrame } from '../../src/api/framer';
import { LightCommandRequest, LightStateResponse, ListEntitiesLightResponse } from '../../src/api/protobuf/api';
import { MessageTypes } from '../../src/api/requestResponseMatching';
import { LightComponent } from '../../src/components/light';
import { createInMemoryConnection } from '../testHelpers/inMemoryConnection';

describe('commands issued from a state observer', () => {
    it('does not use the report that caused the command to release its successor', () => {
        const { connection, server } = createInMemoryConnection();
        const device = new EspDevice('test', '', 6053, { connection });
        try {
            server.connect();
            server.push(
                Buffer.from(
                    encodeFrame(
                        MessageTypes.ListEntitiesLightResponse,
                        ListEntitiesLightResponse.encode({
                            ...ListEntitiesLightResponse.decode(new Uint8Array()),
                            key: 42,
                            objectId: 'light',
                        }).finish(),
                    ),
                ),
            );
            const light = device.components.light as LightComponent;
            expect(light).toBeInstanceOf(LightComponent);
            light.state$.subscribe((state) => {
                if (!state.state) {
                    light.turnOn();
                    light.turnOff();
                }
            });
            const report = (state: boolean): void => {
                server.push(
                    Buffer.from(
                        encodeFrame(
                            MessageTypes.LightStateResponse,
                            LightStateResponse.encode({
                                ...LightStateResponse.decode(new Uint8Array()),
                                key: 42,
                                state,
                            }).finish(),
                        ),
                    ),
                );
            };
            const commands = (): LightCommandRequest[] => {
                const parser = createFrameParser();
                return server.written
                    .flatMap((bytes) => parser.push(Buffer.from(bytes)))
                    .filter((frame) => frame.type === MessageTypes.LightCommandRequest)
                    .map((frame) => LightCommandRequest.decode(frame.payload));
            };
            report(false);
            expect(commands().map((command) => command.state)).toEqual([true]);
            report(true);
            expect(commands().map((command) => command.state)).toEqual([true, false]);
        } finally {
            device.terminate();
        }
    });
});
