import { type AddressInfo } from 'net';
import { filter, firstValueFrom, take, timeout } from 'rxjs';
import { EspDevice, LightComponent, MessageTypes } from '../../src';
import { createFrameParser, encodeFrame } from '../../src/api/framer';
import {
    ColorMode,
    LightCommandRequest,
    LightStateResponse,
    ListEntitiesLightResponse,
} from '../../src/api/protobuf/api';
import { EspDeviceMock } from '../testHelpers/espDeviceMock';

const RGB = ColorMode.COLOR_MODE_RGB;
const WHITE = ColorMode.COLOR_MODE_COLD_WARM_WHITE;

async function scenario(applyMode: boolean): Promise<{ trace: string[]; before: ColorMode; after: ColorMode }> {
    const server = new EspDeviceMock(0);
    let device: EspDevice | undefined;
    const trace: string[] = [];
    let physicalMode: ColorMode = WHITE;
    try {
        await new Promise<void>((resolve) => server.server.once('listening', resolve));
        const port = (server.server.address() as AddressInfo).port;
        const entity = {
            ...ListEntitiesLightResponse.decode(new Uint8Array()),
            key: 42,
            objectId: 'light',
            name: 'light',
            supportedColorModes: [RGB, WHITE],
        };
        server.listEntities = [
            { type: MessageTypes.ListEntitiesLightResponse, data: ListEntitiesLightResponse.encode(entity).finish() },
        ];
        device = new EspDevice('localhost', '', port);
        await firstValueFrom(device.discovery$.pipe(filter(Boolean), take(1), timeout(5000)));
        const light = device.components.light as LightComponent;
        const parser = createFrameParser();
        server.latestSocket!.on('data', (bytes: Buffer) => {
            for (const frame of parser.push(bytes)) {
                if (frame.type !== MessageTypes.LightCommandRequest) continue;
                trace.push(`write:${Buffer.from(frame.payload).toString('hex')}`);
                const command = LightCommandRequest.decode(frame.payload);
                if (command.hasColorMode && applyMode) physicalMode = command.colorMode;
                if (command.hasColorBrightness && !command.hasColorMode) physicalMode = RGB;
            }
        });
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
        const report = async (mode: ColorMode): Promise<void> => {
            const state = firstValueFrom(
                light.state$.pipe(
                    filter((value) => value.colorMode === mode),
                    take(1),
                    timeout(5000),
                ),
            );
            const payload = LightStateResponse.encode({
                ...LightStateResponse.decode(new Uint8Array()),
                key: 42,
                colorMode: mode,
            }).finish();
            trace.push(`report:${Buffer.from(payload).toString('hex')}`);
            server.latestSocket!.write(encodeFrame(MessageTypes.LightStateResponse, payload));
            await state;
        };
        await report(WHITE);
        light.hsv = { hue: 120, saturation: 100, value: 100 };
        await barrier();
        await report(RGB);
        const before = physicalMode;
        light.colorBrightness = 50;
        await barrier();
        return { trace, before, after: physicalMode };
    } finally {
        device?.terminate();
        await firstValueFrom(server.terminate());
    }
}

describe('color brightness safety over actual loopback TCP', () => {
    it('rejects after identical applied and lost RGB histories', async () => {
        const dropped = await scenario(false);
        const applied = await scenario(true);
        expect(dropped.before).toBe(WHITE);
        expect(applied.before).toBe(RGB);
        expect(dropped.trace).toEqual(applied.trace);
        expect(dropped.after).toBe(WHITE);
        expect(applied.after).toBe(RGB);
    });
});
