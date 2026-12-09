import { Subject } from 'rxjs';
import { BinarySensorComponent } from '../../src/components/binarySensor';
import { emptyCommandInterface } from '../../src/components/commandInterface';
import { type BinarySensorStateEvent } from '../../src/components/states';

describe('fresh boolean state', () => {
    it('does not accept a report from the replaced state stream', () => {
        const oldReports = new Subject<BinarySensorStateEvent>();
        const newReports = new Subject<BinarySensorStateEvent>();
        const entity = { key: 1, name: 'sensor', objectId: 'sensor', uniqueId: 'sensor', deviceClass: '' };
        const sensor = new BinarySensorComponent(entity, oldReports, emptyCommandInterface);
        oldReports.next({ key: 1, state: true });
        sensor.rebind({ entity, state$: newReports });
        newReports.next({ key: 1, state: false });
        oldReports.next({ key: 1, state: true });
        expect(sensor.freshStatus).toBe(false);
        sensor.terminate();
    });

    it('completes the freshness stream and invalidates the value on termination', () => {
        const reports = new Subject<BinarySensorStateEvent>();
        const sensor = new BinarySensorComponent(
            { key: 1, name: 'sensor', objectId: 'sensor', uniqueId: 'sensor', deviceClass: '' },
            reports,
            emptyCommandInterface,
        );
        let completed = false;
        sensor.freshState$.subscribe({
            complete: () => {
                completed = true;
            },
        });
        reports.next({ key: 1, state: true });
        sensor.terminate();
        expect(completed).toBe(true);
        expect(sensor.freshStatus).toBeUndefined();
        reports.next({ key: 1, state: false });
        expect(sensor.freshStatus).toBeUndefined();
    });

    it('distinguishes an explicit missing report from an unreported value', () => {
        const reports = new Subject<BinarySensorStateEvent>();
        const sensor = new BinarySensorComponent(
            { key: 1, name: 'sensor', objectId: 'sensor', uniqueId: 'sensor', deviceClass: '' },
            reports,
            emptyCommandInterface,
        );
        const withState = sensor as BinarySensorComponent & { freshState?: { status: string } };
        expect(withState.freshState?.status).toBe('unknown');
        reports.next({ key: 1, state: false, missingState: true });
        expect(withState.freshState?.status).toBe('missing');
        sensor.terminate();
    });

    it('exposes a valid reported binary sensor value', () => {
        const reports = new Subject<BinarySensorStateEvent>();
        const sensor = new BinarySensorComponent(
            { key: 1, name: 'sensor', objectId: 'sensor', uniqueId: 'sensor', deviceClass: '' },
            reports,
            emptyCommandInterface,
        );
        reports.next({ key: 1, state: true });
        expect((sensor as BinarySensorComponent & { freshStatus?: boolean }).freshStatus).toBe(true);
        sensor.terminate();
    });
});
