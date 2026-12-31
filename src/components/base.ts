import { type ComponentType, type ListEntity } from './entities';
import { type StateEvent } from './states';
import {
    BehaviorSubject,
    debounceTime,
    distinctUntilChanged,
    filter,
    Observable,
    Subject,
    take,
    takeUntil,
    tap,
} from 'rxjs';
import { type CommandInterface } from './commandInterface';
import { isTrue } from '../api/booleans';
import { type MessageTypes } from '../api/requestResponseMatching';

const shallowEqualStates = <S extends StateEvent>(previous: S, current: S): boolean => {
    const previousKeys = Object.keys(previous);
    const currentKeys = Object.keys(current);
    return (
        previousKeys.length === currentKeys.length &&
        previousKeys.every((key) => Object.is(previous[key as keyof S], current[key as keyof S]))
    );
};

/** Retain BehaviorSubject's subclass API while suppressing superseded broadcasts. */
class VersionedState<S> extends BehaviorSubject<S | undefined> {
    private revision = 0;
    private readonly updates = new BehaviorSubject<{ state: S; revision: number } | undefined>(undefined);

    constructor() {
        super(undefined);
    }

    public override next(state: S | undefined): void {
        const revision = ++this.revision;
        super.next(state);
        if (!this.isStopped && revision === this.revision) {
            this.updates.next(state === undefined ? undefined : { state, revision });
        }
    }

    public override complete(): void {
        super.complete();
        this.updates.complete();
    }

    public override error(error: unknown): void {
        super.error(error);
        this.updates.error(error);
    }

    public invalidateDelivery(): void {
        this.revision++;
    }

    public readonly published$ = new Observable<S>((subscriber) => {
        let replay = true;
        return this.updates.subscribe({
            next: (update) => {
                const isReplay = replay;
                replay = false;
                if (isReplay) {
                    // The underlying subject is updated before fresh-state callbacks
                    // run; the published multicast may still hold the prior report.
                    const current = this.getValue();
                    if (current !== undefined) subscriber.next(current);
                } else if (update && update.revision === this.revision) {
                    subscriber.next(update.state);
                }
            },
            error: (error: unknown) => subscriber.error(error),
            complete: () => subscriber.complete(),
        });
    });
}

export abstract class BaseComponent<L extends ListEntity = ListEntity, S extends StateEvent = StateEvent> {
    private readonly versionedState = new VersionedState<S>();
    protected readonly state: BehaviorSubject<S | undefined> = this.versionedState;
    public readonly state$: Observable<S>;
    private readonly terminatePreviousStateSubscription = new Subject<void>();
    private bindingRevision = 0;

    private readonly commandInPipeline: BehaviorSubject<boolean>;
    private commandRevision = 0;
    private handoffDepth = 0;
    private disposed = false;

    protected readonly teardown = new Subject<void>();

    constructor(
        protected listEntity: L,
        state: Observable<S>,
        private readonly commandInterface: CommandInterface,
    ) {
        this.commandInPipeline = new BehaviorSubject<boolean>(false);
        this.state$ = this.versionedState.published$.pipe(
            // ESPHome re-sends identical states (e.g. a sensor polling a stable
            // reading): shallow-compare the flat state events so subscribers only
            // observe actual changes. Object.is is used per field so an identical
            // NaN-valued state also compares equal instead of re-emitting.
            distinctUntilChanged(shallowEqualStates),
        );
        this.attachState(state);
        this.commandInPipeline
            .pipe(
                debounceTime(30 * 1000),
                filter(isTrue),
                tap(() => this.commandInPipeline.next(false)),
                takeUntil(this.teardown),
            )
            .subscribe();
    }

    /**
     * @internal Rebind a retained Component after re-discovery: the Component
     * keeps its identity and command pipeline, and adopts the refreshed
     * list-entity data and state stream. The Component table is the only
     * production caller.
     */
    public rebind(update: Readonly<{ state$: Observable<S>; entity: L }>): void {
        if (this.disposed) return;
        this.listEntity = update.entity;
        this.attachState(update.state$);
    }

    /**
     * @deprecated Compatibility delegate for callers compiled against v5.3.0:
     * attaches a state stream without refreshing the list entity. The
     * constructor and {@link rebind} no longer call it, so a subclass override
     * is not invoked internally. Removed in the next major.
     */
    public provideStateObservable(state$: Observable<S>): void {
        this.attachState(state$);
    }

    /** @internal Discard in-flight broadcasts from an invalidated session. */
    protected invalidateStateDelivery(): void {
        this.versionedState.invalidateDelivery();
    }

    private attachState(state$: Observable<S>): void {
        if (this.disposed) return;
        const revision = ++this.bindingRevision;
        this.terminatePreviousStateSubscription.next();
        if (this.disposed || revision !== this.bindingRevision) return;
        let subscribing = true;
        state$
            .pipe(
                tap((state: S) => {
                    const commandRevision = this.commandRevision;
                    this.state.next(state);
                    // Observers may synchronously send a new command in response
                    // to this report. The report predates that command and must
                    // not release the new command's pipeline slot.
                    // A replacement Observable can replay a cached value while
                    // being subscribed inside send(); that is not a reply.
                    if (commandRevision === this.commandRevision && !(subscribing && this.handoffDepth > 0)) {
                        this.commandInPipeline.next(false);
                    }
                }),
                takeUntil(this.terminatePreviousStateSubscription),
                takeUntil(this.teardown),
            )
            .subscribe();
        subscribing = false;
    }

    public get ready(): boolean {
        return this.state.getValue() !== undefined;
    }

    /** @internal Whether this instance has been permanently terminated. */
    public get isTerminated(): boolean {
        return this.disposed;
    }

    public get name(): string {
        return this.listEntity.name;
    }

    public get key(): number {
        return this.listEntity.key;
    }

    public toString(): string {
        return this.listEntity.name;
    }

    public terminate(): void {
        if (this.disposed) return;
        this.disposed = true;
        this.bindingRevision++;
        this.teardown.next();
    }

    protected queueCommand(
        type: MessageTypes,
        dataFn: () => Uint8Array | undefined,
        disableSerialise: boolean = false,
    ): void {
        if (this.disposed) return;
        this.commandInPipeline
            .pipe(
                filter((x: boolean) => !x || disableSerialise),
                take(1),
                tap(() => {
                    // A deferred command may no longer be valid by the time it
                    // is built (e.g. the light changed mode); returning
                    // undefined drops it instead of sending a stale payload.
                    const data = dataFn();
                    if (data === undefined || this.disposed) {
                        return;
                    }
                    const revision = ++this.commandRevision;
                    // A supported Connection can synchronously deliver a state
                    // from write(). Reserve first so that report can release it.
                    this.commandInPipeline.next(true);
                    this.handoffDepth++;
                    try {
                        this.commandInterface.sendEspMessage(type, data, this.teardown);
                    } catch (error) {
                        if (!this.disposed && this.commandRevision === revision) this.commandInPipeline.next(false);
                        throw error;
                    } finally {
                        this.handoffDepth--;
                    }
                }),
                takeUntil(this.teardown),
            )
            .subscribe();
    }

    public abstract get type(): ComponentType;
}
