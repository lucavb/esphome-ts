import { Subject } from 'rxjs';
import { MessageTypes } from '../../src/api/requestResponseMatching';
import { decodeState } from '../../src/components/componentKinds';
import { SwitchComponent } from '../../src/components/switch';
import { type SwitchStateEvent } from '../../src/components/states';
import { DebugConnection } from '../testHelpers/debugConnection';

describe('switch wire payloads across rebind', () => {
    it('emits missing separately from retained off and adopts only the new stream', () => {
        // Synthetic protobuf payloads, not captures from physical firmware.
        const off = Uint8Array.from([0x0d, 0x85, 0x00, 0x00, 0x00]);
        const on = Uint8Array.from([0x0d, 0x85, 0x00, 0x00, 0x00, 0x10, 0x01]);
        const missing = Uint8Array.from([0x0d, 0x85, 0x00, 0x00, 0x00, 0x20, 0x01]);
        const oldSource = new Subject<SwitchStateEvent>();
        const newSource = new Subject<SwitchStateEvent>();
        const entity = { key: 133, name: 'original', objectId: 'switch', uniqueId: 'switch' };
        const component = new SwitchComponent(entity, oldSource, new DebugConnection());
        const events: SwitchStateEvent[] = [];
        const subscription = component.state$.subscribe((event) => events.push(event));
        const send = (source: Subject<SwitchStateEvent>, payload: Uint8Array): void => {
            const decoded = decodeState({ type: MessageTypes.SwitchStateResponse, payload });
            expect(decoded).toBeDefined();
            source.next(decoded as SwitchStateEvent);
        };

        try {
            send(oldSource, off);
            expect(events).toHaveLength(1);
            component.rebind({ entity: { ...entity, name: 'rebound' }, state$: newSource });
            expect(component.name).toBe('rebound');
            expect(component.ready).toBe(true); // Retained state is not proof of connection freshness.
            send(oldSource, on);
            expect(events).toHaveLength(1);
            expect(component.status).toBe(false);

            send(newSource, missing);
            expect(events).toHaveLength(2);
            expect(component.currentStatus).toBeUndefined();
            expect(component.status).toBe(false); // Legacy getter remains unchanged.
            send(newSource, missing);
            expect(events).toHaveLength(2);
            send(newSource, off);
            expect(component.currentStatus).toBe(false);
            send(newSource, on);
            expect(component.currentStatus).toBe(true);
            send(newSource, missing);
            expect(component.currentStatus).toBeUndefined();
            expect(events).toEqual([
                { key: 133, state: false, missingState: false },
                { key: 133, state: false, missingState: true },
                { key: 133, state: false, missingState: false },
                { key: 133, state: true, missingState: false },
                { key: 133, state: false, missingState: true },
            ]);
        } finally {
            subscription.unsubscribe();
            component.terminate();
        }
    });
});
