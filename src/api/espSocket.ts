import {
    BehaviorSubject,
    catchError,
    defer,
    EMPTY,
    filter,
    finalize,
    from,
    map,
    merge,
    mergeMap,
    NEVER,
    Observable,
    share,
    Subject,
    Subscription,
    switchMap,
    take,
    takeUntil,
    tap,
    timeout,
} from 'rxjs';
import { type CommandInterface } from '../components/commandInterface';
import { type Connection } from './connection';
import { TcpConnection } from './tcpConnection';
import { type ReadData } from './framer';
import { createPlaintextCodec, type WireCodec } from './frameCodec';
import { parseNoisePsk } from './noise/crypto';
import { EncryptionHandshakeError } from './noise/errors';
import { createNoiseCodec } from './noise/frameCodec';
import { MessageTypes } from './requestResponseMatching';
import { isTrue } from './booleans';

export type { ReadData } from './framer';

// A plaintext send only waits for the TCP connection. A Noise send also waits
// for the handshake, and ESPHome's own handshake timeout is 60 seconds: weak
// ESP8266 links have been measured at 28-30 seconds, so the plaintext budget
// would abandon the initial HelloRequest before the session is ready.
const PLAINTEXT_READY_TIMEOUT = 5000;
const NOISE_READY_TIMEOUT = 60 * 1000;

export interface EspSocketConfiguration {
    /** Ignored when `connection` is set: idle-timeout teardown is owned by the injected adapter. */
    timeout?: number;
    connection?: Connection;
    /** Base64-encoded 32-byte Noise PSK from ESPHome's `api: encryption: key:`. */
    encryptionKey?: string;
}

/**
 * Retryable transport-phase failure: the peer closed before sending any data.
 * This is usually a wrong host/port or a non-ESPHome service, not an encryption
 * problem, so it is deliberately distinct from EncryptionHandshakeError.
 */
export class ConnectionHandshakeError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ConnectionHandshakeError';
    }
}

export class EspSocket implements CommandInterface {
    private readonly connection: Connection;
    private readonly psk?: Buffer;
    private readonly teardown = new Subject<void>();
    private readonly errors = new Subject<unknown>();
    // Emits true once the current connection generation can carry application
    // messages: immediately for plaintext, after the handshake for Noise.
    private readonly ready = new BehaviorSubject<boolean>(false);
    private readonly subscription = new Subscription();
    private activeCodec?: WireCodec;
    private readonly connectionState = new BehaviorSubject({ connected: false, generation: 0 });
    private readonly codecConnectionState = new BehaviorSubject(this.connectionState.getValue());
    private disconnectFailure?: Error;
    private reconciling = false;
    // terminate() is final for an EspSocket: it tears down the codec pipeline
    // and the connection watchers, so a later open() is a no-op.
    private disposed = false;
    private commandsDisabled = false;

    public readonly connected$: Observable<boolean>;
    /** @internal Generation-aware lifecycle for device and codec management. */
    public readonly sessionConnected$: Observable<boolean>;
    public readonly espData$: Observable<ReadData>;
    public readonly error$: Observable<unknown>;

    constructor(host: string, port: number, config?: EspSocketConfiguration) {
        this.connection = config?.connection ?? new TcpConnection(host, port, { timeout: config?.timeout });
        const encryptionKey = config?.encryptionKey?.trim();
        this.psk = encryptionKey === undefined || encryptionKey === '' ? undefined : parseNoisePsk(encryptionKey);
        // Suppress an obsolete outer notification when a subscriber synchronously
        // disconnects/reconnects while a connection change is being delivered.
        this.connected$ = this.connection.connected$;
        this.sessionConnected$ = this.connectionState.pipe(
            filter((event) => event === this.connectionState.getValue()),
            map((event) => event.connected),
        );
        // The merge subscribes to the connection's error$ lazily, per consumer:
        // a late error after terminate() still reaches any NEW error$ subscriber,
        // while a terminated EspSocket with no consumers no longer retains an
        // immortal observer on a shared Connection.
        this.error$ = merge(this.errors, this.connection.error$);

        // One codec per connection generation: switchMap drops the old codec
        // (and its partial frame, handshake, and nonce state) on every reconnect.
        // share() multicasts the same parsed frames to every subscriber.
        this.espData$ = this.codecConnectionState.pipe(
            filter((event) => event === this.connectionState.getValue()),
            switchMap(({ connected, generation }) => {
                if (!connected) return EMPTY;
                // Install switchMap's inner subscriber before starting a codec:
                // startup can synchronously write and reenter connection state.
                return defer(() => this.startCodec()).pipe(map((data) => ({ generation, data })));
            }),
            share(),
            // A preceding multicast observer may disconnect and reconnect while
            // the same frame is still being delivered to later observers.
            filter(
                ({ generation }) =>
                    !this.disposed &&
                    this.connection.isConnected() &&
                    this.connectionState.getValue().generation === generation,
            ),
            map(({ data }) => data),
        );

        // Keep the codec driven even when the caller only sends commands. A
        // Noise handshake must complete before the first send can be sealed, and
        // that handshake is advanced exclusively by incoming chunks.
        this.subscription.add(this.espData$.subscribe());
        this.subscription.add(
            this.connection.connected$.subscribe((connected) => {
                if (!connected && this.connection.isConnected()) {
                    // A prior listener reconnected before this older false was
                    // delivered. Invalidate the old codec, then follow the live
                    // transport without opening it a second time.
                    const previous = this.reconciling;
                    this.reconciling = true;
                    try {
                        this.updateConnection(false);
                        if (this.connection.isConnected()) this.updateConnection(true);
                    } finally {
                        this.reconciling = previous;
                    }
                } else if (connected === this.connection.isConnected()) {
                    this.updateConnection(connected);
                }
            }),
        );
    }

    private updateConnection(connected: boolean): void {
        const previous = this.connectionState.getValue();
        if (previous.connected === connected) return;
        const codec = this.activeCodec;
        this.disconnectFailure = undefined;
        if (!connected) {
            this.ready.next(false);
            if (codec?.receivedData && !codec.ready) {
                this.disconnectFailure = new EncryptionHandshakeError(
                    'The connection ended before the Noise handshake completed; the device may not use API encryption',
                );
            } else if (codec && !codec.receivedData) {
                this.disconnectFailure = new ConnectionHandshakeError(
                    this.psk === undefined
                        ? 'The connection ended before the device sent any data; check the host/port and whether the device requires API encryption'
                        : 'The connection ended before the device sent any data; check the host/port and whether the device uses API encryption',
                );
            }
        }
        const event = { connected, generation: previous.generation + 1 };
        this.connectionState.next(event);
        // Device consumers must process this lifecycle first: starting a codec
        // can flush a queued command and synchronously receive its response.
        // A lifecycle callback may already have superseded this transition.
        if (this.connectionState.getValue() === event) this.codecConnectionState.next(event);
        if (
            !connected &&
            !this.disposed &&
            !this.reconciling &&
            this.disconnectFailure &&
            this.connectionState.getValue() === event
        ) {
            this.errors.next(this.disconnectFailure);
        }
    }

    public open(): void {
        if (this.disposed) {
            return;
        }
        this.connection.open();
    }

    public isConnected(): boolean {
        return this.connection.isConnected();
    }

    /** @internal Available during the disconnect notification, before error$ fires. */
    public hasDisconnectFailure(): boolean {
        return this.reconciling || this.disconnectFailure !== undefined;
    }

    /**
     * Tear down the current connection but keep this socket reusable. Unlike
     * terminate(), a later open() starts a fresh connection generation.
     */
    public disconnect(): void {
        this.teardown.next();
        this.connection.terminate();
    }

    public terminate(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.disableCommands();
        this.connection.terminate();
        this.subscription.unsubscribe();
    }

    /** @internal Disable pending and future sends before component callbacks. */
    public disableCommands(): void {
        if (this.commandsDisabled) return;
        this.commandsDisabled = true;
        this.teardown.next();
    }

    public sendEspMessage(type: MessageTypes, payload: Uint8Array, cancel$?: Observable<unknown>): void {
        if (this.disposed || this.commandsDisabled) {
            return;
        }
        this.ready
            .pipe(
                timeout(this.psk === undefined ? PLAINTEXT_READY_TIMEOUT : NOISE_READY_TIMEOUT),
                filter(isTrue),
                take(1),
                tap(() => {
                    const codec = this.activeCodec;
                    if (codec === undefined) {
                        return;
                    }
                    this.connection.write(codec.seal(type, payload));
                }),
                // terminate() kills a pending send, but open() deliberately does
                // NOT: a command issued during a blip rides the reconnect within
                // its readiness window (5s plaintext, 60s Noise) — the commands
                // are idempotent absolute-state writes, so a stale resend is safe.
                takeUntil(cancel$ ?? NEVER),
                takeUntil(this.teardown),
            )
            // Fire-and-forget by design (CommandInterface): the command is
            // silently dropped when the connection is not established within
            // the timeout, and a payload over the wire limit is rejected while
            // sealing. Both surface on error$ instead of crashing the host.
            .subscribe({
                error: (error: unknown) => {
                    this.errors.next(error instanceof Error ? error : new Error(String(error)));
                },
            });
    }

    private startCodec(): Observable<ReadData> {
        return new Observable<ReadData>((subscriber) => {
            if (this.disposed) {
                subscriber.complete();
                return;
            }
            const codec = this.psk === undefined ? createPlaintextCodec() : createNoiseCodec(this.psk);
            const generation = this.connectionState.getValue().generation;
            this.activeCodec = codec;
            const isCurrent = (): boolean =>
                !subscriber.closed &&
                !this.disposed &&
                this.activeCodec === codec &&
                this.connection.isConnected() &&
                this.connectionState.getValue().generation === generation;

            // Subscribe before writing the handshake: an injected transport may
            // synchronously deliver the peer's response from inside write().
            this.connection.chunks$
                .pipe(
                    mergeMap((chunk: Buffer) => {
                        const frames = codec.push(chunk);
                        if (codec.ready && !this.ready.getValue()) this.ready.next(true);
                        return from(frames).pipe(filter(isCurrent));
                    }),
                    catchError((error: unknown) => {
                        if (!isCurrent()) return EMPTY;
                        this.ready.next(false);
                        if (this.activeCodec === codec) this.activeCodec = undefined;
                        this.errors.next(error);
                        // A callback can replace the connection before error handling returns.
                        if (!this.disposed && this.connectionState.getValue().generation === generation) {
                            this.connection.terminate();
                        }
                        return EMPTY;
                    }),
                    finalize(() => {
                        if (this.activeCodec === codec) {
                            this.activeCodec = undefined;
                            this.ready.next(false);
                        }
                    }),
                )
                .subscribe(subscriber);
            if (!isCurrent()) return;
            for (const chunk of codec.start()) {
                if (!isCurrent()) return;
                this.connection.write(chunk);
            }
            if (isCurrent()) this.ready.next(codec.ready);
        });
    }
}
