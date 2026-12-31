import { Subject } from 'rxjs';
import { LightComponent } from '../../src/components/light';
import { ColorMode } from '../../src/api/protobuf/api';

const states = new Subject<{ key: number; colorMode: ColorMode }>();
let reports = 0;
const light = new LightComponent(
    {
        key: 42,
        objectId: 'light',
        name: 'light',
        uniqueId: '',
        effects: [],
        supportsBrightness: false,
        supportsRgb: false,
        supportedColorModes: [ColorMode.COLOR_MODE_RGB],
    },
    states,
    { sendEspMessage: () => undefined },
    () => {
        reports++;
        light.colorBrightness = 20;
    },
);
light.colorBrightness = 10;
console.log(JSON.stringify({ reports }));
light.terminate();
