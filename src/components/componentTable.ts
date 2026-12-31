import { filter, map, type Observable } from 'rxjs';
import { type ReadData } from '../api/framer';
import { type MessageTypes } from '../api/requestResponseMatching';
import { type ApiVersion } from '../api/protocolVersion';
import { type BaseComponent } from './base';
import { BooleanStateComponent } from './booleanState';
import {
    componentTypeForListType,
    kindForListType,
    type AnyComponentKind,
    type StateResponses,
} from './componentKinds';
import { type CommandInterface } from './commandInterface';
import { type ListEntity } from './entities';
import { type ColorBrightnessRejectedError } from './light';

export interface ComponentTableDeps {
    readonly stateEvents$: Observable<StateResponses>;
    readonly wireStateEvents$?: Observable<Readonly<{ type: MessageTypes; state: StateResponses }>>;
    readonly connection: CommandInterface;
    readonly apiVersion: ApiVersion;
    readonly reportColorBrightnessError?: (error: ColorBrightnessRejectedError) => void;
}

export interface ListFrameOutcome {
    readonly status: 'created' | 'rebound' | 'replaced';
    readonly id: string;
}

/** A stable, namespaced dictionary key for entities without an object_id. */
export const fallbackEntityId = (key: number): string => `__esphome_entity_key_${key}`;

/**
 * The set of Components one Device currently exposes, and the reconciliation
 * Discovery runs against it: every list frame is decoded through the
 * Component-kind registry, resolved to a public id by numeric key first, and
 * either created, rebound onto the retained instance, or replaced when the
 * entity changed kind under the same key.
 *
 * The table is the only writer. Callers read through {@link byId}, which is
 * the record `EspDevice.components` exposes.
 */
export class ComponentTable {
    private readonly components: { [id: string]: BaseComponent } = {};
    private readonly keyById = new Map<string, number>();
    private readonly idByKey = new Map<number, string>();
    private connected = true;
    private generation = 0;
    private stopped = false;
    private readonly transactionByKey = new Map<number, symbol>();
    private readonly retiring = new WeakSet<BaseComponent>();

    constructor(private readonly deps: ComponentTableDeps) {}

    public get byId(): Readonly<Record<string, BaseComponent>> {
        return this.components;
    }

    /**
     * Decode and reconcile one list frame. Returns `undefined` for list types
     * outside the registry. A malformed list frame throws: discovery is
     * critical, so the device reports it instead of dropping the frame.
     */
    public applyListFrame(data: ReadData): ListFrameOutcome | undefined {
        if (this.stopped) return undefined;
        const kind = kindForListType(data.type);
        if (kind === undefined) {
            return undefined;
        }
        const entity = kind.decodeEntity(data.payload);
        const transaction = Symbol();
        const generation = this.generation;
        this.transactionByKey.set(entity.key, transaction);
        const isCurrent = (): boolean =>
            !this.stopped && this.generation === generation && this.transactionByKey.get(entity.key) === transaction;
        const { id, known } = this.resolveEntityIdentity(entity.objectId, entity.key);
        const state$ = this.stateFor(entity.key, kind.stateType);
        const componentType = componentTypeForListType(data.type);

        if (!known) {
            const installed = this.install(id, entity.key, kind, entity, state$, isCurrent);
            return installed === undefined ? undefined : { status: 'created', id: installed };
        }
        const retained = this.components[id];
        if (retained === undefined) {
            const installed = this.install(id, entity.key, kind, entity, state$, isCurrent);
            return installed === undefined ? undefined : { status: 'created', id: installed };
        }
        if (
            (componentType !== undefined && retained.type !== componentType) ||
            this.retiring.has(retained) ||
            retained.isTerminated
        ) {
            if (!this.retiring.has(retained)) {
                this.retiring.add(retained);
                retained.terminate();
            }
            if (!isCurrent() || this.components[id] !== retained) return undefined;
            const installed = this.install(id, entity.key, kind, entity, state$, isCurrent);
            return installed === undefined ? undefined : { status: 'replaced', id: installed };
        }
        retained.rebind({ state$, entity });
        if (!isCurrent() || this.components[id] !== retained) return undefined;
        return { status: 'rebound', id };
    }

    /** Terminate every retained Component, leaving the table otherwise intact. */
    public terminate(): void {
        this.stopped = true;
        this.generation++;
        this.connected = false;
        for (const component of Object.values(this.components)) {
            if (component instanceof BooleanStateComponent) component.setConnected(false, false);
        }
        for (const component of Object.values(this.components)) {
            component.terminate();
        }
    }

    public setConnected(connected: boolean): void {
        if (connected !== this.connected) this.generation++;
        this.connected = connected;
        const components = Object.values(this.components).filter(
            (component) => component instanceof BooleanStateComponent,
        );
        const invalidations = components.map((component) => ({
            component,
            snapshot: component.setConnected(connected, false),
        }));
        if (!connected) {
            for (const { component, snapshot } of invalidations) {
                if (snapshot) component.notifyFreshStatus(snapshot);
            }
        }
    }

    private install(
        id: string,
        key: number,
        kind: AnyComponentKind,
        entity: ListEntity,
        state$: Observable<StateResponses>,
        isCurrent: () => boolean,
    ): string | undefined {
        // Define an own property instead of assigning: an object_id such as
        // "__proto__" would otherwise invoke the prototype setter and hide the
        // Component from byId and terminate(). The record keeps its normal
        // prototype, so the published dictionary shape is unchanged.
        const component = kind.create(entity, state$, {
            connection: this.deps.connection,
            apiVersion: this.deps.apiVersion,
            reportColorBrightnessError: this.deps.reportColorBrightnessError,
        });
        if (!isCurrent()) {
            component.terminate();
            return undefined;
        }
        // A different entity may have claimed this public id while the new
        // component subscribed to its state source. Resolve that collision at
        // commit time rather than overwriting the nested discovery.
        if (this.keyById.has(id) && this.keyById.get(id) !== key) {
            id = this.resolveEntityIdentity(entity.objectId, key).id;
        }
        Object.defineProperty(this.components, id, {
            value: component,
            enumerable: true,
            writable: true,
            configurable: true,
        });
        this.keyById.set(id, key);
        this.idByKey.set(key, id);
        if (component instanceof BooleanStateComponent) component.setConnected(this.connected);
        return isCurrent() && this.components[id] === component ? id : undefined;
    }

    /**
     * The numeric entity key is the protocol identity. Prefer its existing
     * public dictionary id before considering object_id, which may be absent
     * or may change on a later discovery.
     */
    private resolveEntityIdentity(objectId: string, key: number): { id: string; known: boolean } {
        const knownId = this.idByKey.get(key);
        if (knownId !== undefined) {
            return { id: knownId, known: true };
        }
        let id = objectId.length === 0 ? fallbackEntityId(key) : objectId;
        if (this.keyById.has(id) && this.keyById.get(id) !== key) {
            // Never let a fallback alias overwrite an existing object_id. If two
            // entities illegally reuse the same nonempty object_id, keep the first
            // public id and give the later entity a key-based id.
            id = fallbackEntityId(key);
            let suffix = 1;
            const baseId = id;
            while (this.keyById.has(id)) id = `${baseId}_${suffix++}`;
        }
        return { id, known: this.keyById.get(id) === key };
    }

    private stateFor(key: number, type: MessageTypes): Observable<StateResponses> {
        if (this.deps.wireStateEvents$) {
            return this.deps.wireStateEvents$.pipe(
                filter((event) => event.type === type && event.state.key === key),
                map((event) => event.state),
            );
        }
        return this.deps.stateEvents$.pipe(filter((state) => state.key === key));
    }
}
