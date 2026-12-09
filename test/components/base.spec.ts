import { BaseComponent, type LightStateEvent } from '../../src';
import { type ComponentType, type LightEntity } from '../../src/components/entities';
import { Observable, Subject } from 'rxjs';
import { MessageTypes } from '../../src/api/requestResponseMatching';
import { DebugConnection } from '../testHelpers/debugConnection';

class DemoComponent extends BaseComponent {
    get type(): ComponentType {
        return 'light';
    }

    sendSomething(): void {
        this.queueCommand(MessageTypes.ConnectRequest, () => new Uint8Array([]));
    }

    publishDirectly(key: number): void {
        this.state.next({ key });
    }

    completeState(): void {
        this.state.complete();
    }
}

describe('BaseComponent', () => {
    const listEntity: LightEntity = {
        key: 28934,
        name: 'my name',
        uniqueId: 'uniqueId',
        objectId: 'objectId',
        effects: [],
        supportsBrightness: false,
        supportsRgb: false,
    };

    let component: DemoComponent;
    const states = new Subject<LightStateEvent>();
    const debugConnection = new DebugConnection();

    beforeEach(() => {
        component = new DemoComponent(listEntity, states, debugConnection);
    });

    it('publishes protected subject updates from subclasses on state$', () => {
        const events: number[] = [];
        component.state$.subscribe((state) => events.push(state.key));
        component.publishDirectly(123);
        expect(events).toEqual([123]);
    });

    it('completes state$ when a subclass completes its protected subject', () => {
        let completed = false;
        component.state$.subscribe({
            complete: () => {
                completed = true;
            },
        });
        component.completeState();
        expect(completed).toBe(true);
    });

    it('responds with the name', () => {
        expect(component.name).toEqual(listEntity.name);
    });

    it('implements ready correctly', () => {
        expect(component.ready).toBe(false);
        states.next({
            key: listEntity.key,
        });
        expect(component.ready).toBe(true);
    });

    it('returns the name with toString', () => {
        expect(component.toString()).toEqual(listEntity.name);
    });

    it('terminates the subscription', () => {
        component.terminate();
        states.next({
            key: listEntity.key,
        });
        expect(component.ready).toBe(false);
    });

    it('rebinds onto a new state stream and tears the previous subscription down', () => {
        const original = new Subject<LightStateEvent>();
        const replacement = new Subject<LightStateEvent>();
        const rebound = new DemoComponent(listEntity, original, debugConnection);
        expect(original.observed).toBe(true);

        rebound.rebind({ state$: replacement, entity: { ...listEntity, name: 'renamed' } });

        expect(rebound.name).toBe('renamed');
        expect(original.observed).toBe(false);
        expect(replacement.observed).toBe(true);
        // A rebind that only swapped the list entity would never see this.
        replacement.next({ key: listEntity.key, brightness: 7 });
        expect(rebound.ready).toBe(true);

        // The rebind path must keep the teardown guard, not just the
        // constructor-attached stream.
        rebound.terminate();
        expect(replacement.observed).toBe(false);
    });

    it('does not attach an obsolete stream after teardown triggers a nested rebind', () => {
        const stale = new Subject<LightStateEvent>();
        const latest = new Subject<LightStateEvent>();
        const old = new Observable<LightStateEvent>(() => () => {
            rebound.rebind({ state$: latest, entity: { ...listEntity, name: 'latest' } });
        });
        const rebound = new DemoComponent(listEntity, old, debugConnection);
        rebound.rebind({ state$: stale, entity: { ...listEntity, name: 'obsolete' } });
        expect(rebound.name).toBe('latest');
        expect(stale.observed).toBe(false);
        expect(latest.observed).toBe(true);
        rebound.terminate();
    });

    it('keeps provideStateObservable as a deprecated delegate', () => {
        const original = new Subject<LightStateEvent>();
        const replacement = new Subject<LightStateEvent>();
        const legacy = new DemoComponent(listEntity, original, debugConnection);

        legacy.provideStateObservable(replacement);

        expect(original.observed).toBe(false);
        replacement.next({ key: listEntity.key, brightness: 12 });
        expect(legacy.ready).toBe(true);
    });

    it('cancels queued commands and ignores new commands after termination', () => {
        const before = debugConnection.calls.length;
        component.sendSomething();
        component.sendSomething();
        expect(debugConnection.calls.length).toBe(before + 1);
        component.terminate();
        states.next({ key: listEntity.key });
        component.sendSomething();
        expect(debugConnection.calls.length).toBe(before + 1);
    });

    it('unblocks the command pipeline after the 30s timeout', async () => {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
        try {
            // debounceTime arms its timer at construction, so the component must be created under the fake clock.
            const callsBefore = debugConnection.calls.length;
            component = new DemoComponent(listEntity, states, debugConnection);
            component.sendSomething();
            component.sendSomething();
            expect(debugConnection.calls.length).toBe(callsBefore + 1);

            await vi.advanceTimersByTimeAsync(30 * 1000 + 100);
            expect(debugConnection.calls.length).toBe(callsBefore + 2);
        } finally {
            vi.useRealTimers();
        }
    });

    describe('state dedup', () => {
        // The subscription is created before any state is pushed, so the
        // BehaviorSubject has nothing to replay and every emission counted
        // below corresponds to exactly one pushed state.
        const subscribeAndCollect = (): { seen: LightStateEvent[]; unsubscribe: () => void } => {
            const seen: LightStateEvent[] = [];
            const subscription = component.state$.subscribe((state) => seen.push(state));
            return { seen, unsubscribe: () => subscription.unsubscribe() };
        };

        it('suppresses the identical re-send but still emits a changed state', () => {
            const { seen, unsubscribe } = subscribeAndCollect();
            try {
                const first = { key: listEntity.key, brightness: 42 };
                states.next(first);
                // A fresh object with identical field values, as ESPHome would re-send.
                states.next({ key: listEntity.key, brightness: 42 });
                const changed = { key: listEntity.key, brightness: 43 };
                states.next(changed);

                // Fails if the comparator always says "equal" (changed state dropped)
                // or always says "unequal" (duplicate re-emitted).
                expect(seen).toEqual([first, changed]);
            } finally {
                unsubscribe();
            }
        });

        it('emits an identical NaN-valued state again only once', () => {
            const { seen, unsubscribe } = subscribeAndCollect();
            try {
                // NaN !== NaN with a plain === comparator, which previously bypassed the dedup.
                states.next({ key: listEntity.key, brightness: Number.NaN });
                states.next({ key: listEntity.key, brightness: Number.NaN });

                expect(seen.length).toBe(1);
                expect(seen[0].brightness).toBeNaN();
            } finally {
                unsubscribe();
            }
        });
    });
});
