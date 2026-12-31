// Separately compile against the built package export, not source-only imports.
import { type Observable } from 'rxjs';
import { type FreshBooleanState, type SwitchComponent, type SwitchStateEvent } from 'esphome-ts';

export function acceptsExistingConsumers(sw: SwitchComponent): void {
    const legacy: boolean = sw.status;
    const events: Observable<SwitchStateEvent> = sw.state$;
    // A source-compatible manually supplied event may omit both optional fields.
    const oldEvent: SwitchStateEvent = { key: 2 };
    const current: boolean | undefined = sw.currentStatus;
    const fresh: boolean | undefined = sw.freshStatus;
    const detailed: FreshBooleanState = sw.freshState;
    const stream: Observable<FreshBooleanState> = sw.freshState$;
    // Unknown is not representable as a required boolean.
    // @ts-expect-error currentStatus can be undefined
    const unsafe: boolean = sw.currentStatus;
    // @ts-expect-error freshStatus can be undefined
    const unsafeFresh: boolean = sw.freshStatus;
    void [legacy, events, oldEvent, current, fresh, detailed, stream, unsafe, unsafeFresh];
}
