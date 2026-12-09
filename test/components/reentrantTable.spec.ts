import { Observable, Subject } from 'rxjs';
import {
    ListEntitiesBinarySensorResponse,
    ListEntitiesSensorResponse,
    ListEntitiesSwitchResponse,
} from '../../src/api/protobuf/api';
import { MessageTypes } from '../../src/api/requestResponseMatching';
import { ComponentTable } from '../../src/components/componentTable';
import { emptyCommandInterface } from '../../src/components/commandInterface';
import { type StateResponses } from '../../src/components/componentKinds';
import { SensorComponent } from '../../src/components/sensor';

describe('reentrant component reconciliation', () => {
    it('recreates a terminated non-boolean sensor and routes its next report', () => {
        const source = new Subject<StateResponses>();
        const table = new ComponentTable({
            stateEvents$: source,
            connection: emptyCommandInterface,
            apiVersion: { major: 1, minor: 8 },
        });
        const frame = {
            type: MessageTypes.ListEntitiesSensorResponse,
            payload: ListEntitiesSensorResponse.encode({
                ...ListEntitiesSensorResponse.decode(new Uint8Array()),
                key: 1,
                objectId: 'sensor',
            }).finish(),
        };
        table.applyListFrame(frame);
        const old = table.byId.sensor;
        old.terminate();
        table.applyListFrame(frame);
        const current = table.byId.sensor as SensorComponent;
        expect(current === old).toBe(false);
        source.next({ key: 1, state: 42, missingState: false });
        expect(current.value).toBe(42);
        table.terminate();
    });
    it('retains exactly one state subscription after rediscovering a terminated component', () => {
        const source = new Subject<StateResponses>();
        let listeners = 0;
        const stateEvents$ = new Observable<StateResponses>((subscriber) => {
            listeners++;
            const subscription = source.subscribe(subscriber);
            return () => {
                listeners--;
                subscription.unsubscribe();
            };
        });
        const table = new ComponentTable({
            stateEvents$,
            connection: emptyCommandInterface,
            apiVersion: { major: 1, minor: 8 },
        });
        const frame = {
            type: MessageTypes.ListEntitiesSwitchResponse,
            payload: ListEntitiesSwitchResponse.encode({
                ...ListEntitiesSwitchResponse.decode(new Uint8Array()),
                key: 1,
                objectId: 'switch',
            }).finish(),
        };
        table.applyListFrame(frame);
        const old = table.byId.switch;
        expect(listeners).toBe(1);
        old.terminate();
        expect(listeners).toBe(0);
        table.applyListFrame(frame);
        expect(table.byId.switch === old).toBe(false);
        expect(listeners).toBe(1);
        table.applyListFrame(frame);
        expect(listeners).toBe(1);
        table.terminate();
        expect(listeners).toBe(0);
    });
    it('does not overwrite an id claimed by a nested different-key discovery', () => {
        let first = true;
        const stateEvents$ = new Observable<StateResponses>(() => {
            if (first) {
                first = false;
                table.applyListFrame({
                    type: MessageTypes.ListEntitiesSwitchResponse,
                    payload: ListEntitiesSwitchResponse.encode({
                        ...ListEntitiesSwitchResponse.decode(new Uint8Array()),
                        key: 2,
                        objectId: 'same',
                    }).finish(),
                });
            }
        });
        const table = new ComponentTable({
            stateEvents$,
            connection: emptyCommandInterface,
            apiVersion: { major: 1, minor: 8 },
        });
        table.applyListFrame({
            type: MessageTypes.ListEntitiesBinarySensorResponse,
            payload: ListEntitiesBinarySensorResponse.encode({
                ...ListEntitiesBinarySensorResponse.decode(new Uint8Array()),
                key: 1,
                objectId: 'same',
            }).finish(),
        });
        expect(
            Object.values(table.byId)
                .map((component) => component.key)
                .sort(),
        ).toEqual([1, 2]);
        table.terminate();
    });
});
