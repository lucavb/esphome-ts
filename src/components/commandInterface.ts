import { type MessageTypes } from '../api/requestResponseMatching';
import { type Observable } from 'rxjs';

export interface CommandInterface {
    /** Optional cancellation for a send still queued by the implementation. */
    sendEspMessage(type: MessageTypes, data: Uint8Array, cancel$?: Observable<unknown>): void;
}

/** Command sink for read-only components (sensor, binary sensor). */
export const emptyCommandInterface: CommandInterface = {
    sendEspMessage: () => undefined,
};
