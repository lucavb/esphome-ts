import { map, Observable, Subject, takeUntil } from 'rxjs';
import { BaseComponent } from './base';
import { type ListEntity } from './entities';
import { type CommandInterface } from './commandInterface';
import { type BinarySensorStateEvent } from './states';

export type FreshBooleanState =
    Readonly<{ status: 'unknown' | 'stale' | 'missing' }> | Readonly<{ status: 'valid'; value: boolean }>;

/** Shared validity-aware reported state for boolean entities. */
export abstract class BooleanStateComponent<
    L extends ListEntity,
    S extends BinarySensorStateEvent,
> extends BaseComponent<L, S> {
    private snapshot: FreshBooleanState = Object.freeze({ status: 'unknown' });
    private readonly changes = new Subject<FreshBooleanState>();
    private connected = true;
    private terminated = false;
    public readonly freshState$ = new Observable<FreshBooleanState>((subscriber) => {
        if (this.terminated) {
            subscriber.complete();
            return;
        }
        const subscription = this.changes.subscribe({
            next: (snapshot) => {
                if (snapshot === this.snapshot) subscriber.next(snapshot);
            },
            complete: () => subscriber.complete(),
        });
        subscriber.next(this.snapshot);
        return subscription;
    });
    public readonly freshStatus$ = this.freshState$.pipe(
        map((snapshot) => (snapshot.status === 'valid' ? snapshot.value : undefined)),
    );

    constructor(entity: L, state: Observable<S>, commands: CommandInterface) {
        super(entity, state, commands);
        this.state.pipe(takeUntil(this.teardown)).subscribe((report) => {
            if (this.connected && report) {
                this.snapshot = Object.freeze(
                    report.missingState
                        ? { status: 'missing' }
                        : typeof report.state === 'boolean'
                          ? { status: 'valid', value: report.state }
                          : { status: 'unknown' },
                );
                this.changes.next(this.snapshot);
            }
        });
    }

    /** @internal Device-managed connection state. */
    public setConnected(connected: boolean, notify = true): FreshBooleanState | undefined {
        if (this.terminated) return undefined;
        this.connected = connected;
        if (!connected) {
            this.invalidateStateDelivery();
            this.snapshot = Object.freeze({ status: 'stale' });
            const invalidation = this.snapshot;
            if (notify) this.notifyFreshStatus(invalidation);
            return invalidation;
        }
        return undefined;
    }

    /** @internal Notify after all components have been invalidated. */
    public notifyFreshStatus(invalidation: FreshBooleanState): void {
        if (!this.terminated && this.snapshot === invalidation) this.changes.next(invalidation);
    }

    public override terminate(): void {
        if (this.terminated) return;
        this.terminated = true;
        this.connected = false;
        this.invalidateStateDelivery();
        this.snapshot = Object.freeze({ status: 'stale' });
        super.terminate();
        this.changes.next(this.snapshot);
        this.changes.complete();
    }

    public get freshStatus(): boolean | undefined {
        return this.snapshot.status === 'valid' ? this.snapshot.value : undefined;
    }

    public get freshState(): FreshBooleanState {
        return this.snapshot;
    }
}
