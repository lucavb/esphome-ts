import { BooleanStateComponent } from './booleanState';
import { type ComponentType, type ListEntity } from './entities';
import { type SwitchStateEvent } from './states';
import { MessageTypes } from '../api/requestResponseMatching';
import { SwitchCommandRequest } from '../api/protobuf/api';

export class SwitchComponent extends BooleanStateComponent<ListEntity, SwitchStateEvent> {
    get status(): boolean {
        const state = this.state.getValue();
        return !!state?.state;
    }

    /** The reported state, or undefined before a frame or while it is missing. */
    get currentStatus(): boolean | undefined {
        const state = this.state.getValue();
        return !state || state.missingState ? undefined : !!state.state;
    }

    public turnOn(): void {
        this.queueCommand(
            MessageTypes.SwitchCommandRequest,
            () =>
                SwitchCommandRequest.encode({
                    state: true,
                    key: this.key,
                }).finish(),
            true,
        );
    }

    public turnOff(): void {
        this.queueCommand(
            MessageTypes.SwitchCommandRequest,
            () =>
                SwitchCommandRequest.encode({
                    state: false,
                    key: this.key,
                }).finish(),
            true,
        );
    }

    public get type(): ComponentType {
        return 'switch';
    }
}
