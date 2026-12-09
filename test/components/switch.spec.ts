import { SwitchComponent, type SwitchStateEvent } from '../../src';
import { type ListEntity } from '../../src/components/entities';
import { Subject } from 'rxjs';
import { DebugConnection } from '../testHelpers/debugConnection';
import { MessageTypes } from '../../src/api/requestResponseMatching';

describe('SwitchComponent', () => {
    let component: SwitchComponent;
    let listEntity: ListEntity;
    const state: Subject<SwitchStateEvent> = new Subject<SwitchStateEvent>();
    const debugConnection: DebugConnection = new DebugConnection();

    beforeEach(() => {
        listEntity = {
            key: 133,
            name: 'my switch',
            objectId: 'objectId',
            uniqueId: 'uniqueId',
        };
        component = new SwitchComponent(listEntity, state, debugConnection);
    });

    afterEach(() => {
        debugConnection.calls = [];
    });

    it('turnon/turnoff', () => {
        component.turnOn();
        expect(debugConnection.calls.length).toBe(1);
        expect(debugConnection.calls[0][0]).toBe(MessageTypes.SwitchCommandRequest);
        debugConnection.calls = [];
        component.turnOff();
        expect(debugConnection.calls.length).toBe(1);
        expect(debugConnection.calls[0][0]).toBe(MessageTypes.SwitchCommandRequest);
    });

    it('keeps commands available until standalone termination and blocks them thereafter', () => {
        component.turnOn();
        expect(debugConnection.calls).toHaveLength(1);
        component.freshState$.subscribe((fresh) => {
            if (fresh.status === 'stale') component.turnOff();
        });
        component.terminate();
        component.turnOn();
        component.terminate();
        expect(debugConnection.calls).toHaveLength(1);
    });

    it('returns the state', () => {
        state.next({ key: listEntity.key });
        expect(component.status).toBe(false);
        state.next({ key: listEntity.key, state: true });
        expect(component.status).toBe(true);
    });

    it('distinguishes reported on and off from missing state without changing status', () => {
        expect(component.currentStatus).toBeUndefined();
        expect(component.ready).toBe(false);
        expect(component.status).toBe(false);
        state.next({ key: listEntity.key });
        expect(component.currentStatus).toBe(false);
        expect(component.status).toBe(false);

        state.next({ key: listEntity.key, state: true, missingState: true });
        expect(component.ready).toBe(true);
        expect(component.currentStatus).toBeUndefined();
        expect(component.status).toBe(true);

        state.next({ key: listEntity.key, state: false, missingState: false });
        expect(component.currentStatus).toBe(false);
        expect(component.status).toBe(false);
        state.next({ key: listEntity.key, state: true });
        expect(component.currentStatus).toBe(true);
        expect(component.status).toBe(true);
        state.next({ key: listEntity.key, state: false, missingState: true });
        expect(component.currentStatus).toBeUndefined();
        expect(component.status).toBe(false);
    });

    it('deduplicates identical frames but emits missing-state transitions', () => {
        const events: SwitchStateEvent[] = [];
        const subscription = component.state$.subscribe((event) => events.push(event));
        state.next({ key: listEntity.key, state: true, missingState: true });
        state.next({ key: listEntity.key, state: true, missingState: true });
        state.next({ key: listEntity.key, state: true, missingState: false });
        state.next({ key: listEntity.key, state: true, missingState: false });
        state.next({ key: listEntity.key, state: true, missingState: true });
        expect(events).toEqual([
            { key: listEntity.key, state: true, missingState: true },
            { key: listEntity.key, state: true, missingState: false },
            { key: listEntity.key, state: true, missingState: true },
        ]);
        subscription.unsubscribe();
    });

    it('retains its last state across rebind and adopts the new stream', () => {
        const replacement = new Subject<SwitchStateEvent>();
        state.next({ key: listEntity.key, state: true, missingState: false });
        component.rebind({ entity: listEntity, state$: replacement });
        expect(component.ready).toBe(true);
        expect(component.currentStatus).toBe(true);
        state.next({ key: listEntity.key, state: false });
        expect(component.currentStatus).toBe(true);
        replacement.next({ key: listEntity.key, state: true, missingState: true });
        expect(component.currentStatus).toBeUndefined();
        expect(component.status).toBe(true);
        replacement.next({ key: listEntity.key, state: false });
        expect(component.currentStatus).toBe(false);
    });

    it('says that it is a switch', () => {
        expect(component.type).toBe('switch');
    });
});
