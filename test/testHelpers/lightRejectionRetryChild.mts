import { EspDevice, LightComponent, MessageTypes } from '../../src';
import { encodeFrame } from '../../src/api/framer';
import { ColorMode, LightStateResponse, ListEntitiesLightResponse } from '../../src/api/protobuf/api';
import { createInMemoryConnection } from './inMemoryConnection';
import { config } from 'rxjs';

const limit = Number(process.argv[2]);
const scenario = process.argv[3] ?? 'setter';
const { connection, server } = createInMemoryConnection();
const device = new EspDevice('test', '', 6053, { connection });
server.connect();
server.push(
    Buffer.from(
        encodeFrame(
            MessageTypes.ListEntitiesLightResponse,
            ListEntitiesLightResponse.encode({
                ...ListEntitiesLightResponse.decode(new Uint8Array()),
                key: 42,
                objectId: 'light',
                supportedColorModes: [ColorMode.COLOR_MODE_RGB],
            }).finish(),
        ),
    ),
);
const light = device.components.light as LightComponent;
server.push(
    Buffer.from(
        encodeFrame(
            MessageTypes.LightStateResponse,
            LightStateResponse.encode({
                ...LightStateResponse.decode(new Uint8Array()),
                key: 42,
                colorMode: ColorMode.COLOR_MODE_RGB,
            }).finish(),
        ),
    ),
);
let errors = 0;
let retries = 0;
let rejections = 0;
device.error$.subscribe(() => {
    errors++;
    if (scenario !== 'light-retry' && (limit < 0 || retries < limit)) {
        retries++;
        light.colorBrightness = 50;
    }
});
if (scenario === 'light-retry') {
    light.colorBrightnessRejections$.subscribe(() => {
        rejections++;
        if (limit < 0 || retries < limit) {
            retries++;
            light.colorBrightness = 50;
        }
    });
}
if (scenario === 'malformed') {
    server.push(Buffer.from(encodeFrame(MessageTypes.DeviceInfoResponse, Uint8Array.from([10, 255]))));
} else {
    light.colorBrightness = 50;
}
await new Promise((resolve) => setTimeout(resolve, 50));
console.log(JSON.stringify({ errors, retries, rejections, defaultUnhandled: config.onUnhandledError === null }));
device.terminate();
