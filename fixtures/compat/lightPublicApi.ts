// Separately compile both existing setter usage and the new result channel against the built package.
import { type Observable } from 'rxjs';
import { ColorBrightnessRejectedError, type ColorBrightnessRejection, type LightComponent } from 'esphome-ts';

export function acceptsLightConsumers(light: LightComponent): void {
    light.colorBrightness = 50;
    const current: number | undefined = light.colorBrightness;
    const result: ColorBrightnessRejection = light.setColorBrightness(50);
    const status: 'rejected' = result.status;
    const reasons: Observable<ColorBrightnessRejection> = light.colorBrightnessRejections$;
    const error = new ColorBrightnessRejectedError(light.key, result);
    void [current, result, status, reasons, error];
}
