import { Observable } from 'rxjs';
import { EspSocket } from '../../src/api/espSocket';
import { type Connection } from '../../src/api/connection';
import { encodeFrame } from '../../src/api/framer';
import { MessageTypes } from '../../src/api/requestResponseMatching';
import { createInMemoryConnection } from '../testHelpers/inMemoryConnection';
import { NoiseServer } from './noise/noiseServer';

describe('reentrant codec lifecycle', () => {
    it('does not start a codec for a connect superseded by a lifecycle callback', () => {
        const { connection: original, server } = createInMemoryConnection();
        let listeners = 0;
        const connection: Connection = {
            ...original,
            chunks$: new Observable((subscriber) => {
                listeners++;
                const inner = original.chunks$.subscribe(subscriber);
                return () => {
                    listeners--;
                    inner.unsubscribe();
                };
            }),
        };
        const socket = new EspSocket('test', 6053, { connection });
        socket.sessionConnected$.subscribe((connected) => {
            if (connected) server.disconnect();
        });
        socket.sendEspMessage(MessageTypes.PingRequest, new Uint8Array());
        server.connect();
        expect(original.isConnected()).toBe(false);
        expect(server.written).toHaveLength(0);
        expect(listeners).toBe(0);
        socket.terminate();
    });

    it('does not disconnect a new generation created by an old codec error callback', () => {
        const { connection, server } = createInMemoryConnection();
        const socket = new EspSocket('test', 6053, { connection });
        const received: number[] = [];
        socket.espData$.subscribe((frame) => received.push(frame.type));
        let errors = 0;
        socket.error$.subscribe(() => {
            errors++;
            if (errors === 1) {
                server.disconnect();
                server.connect();
            }
        });
        server.connect();
        server.push(Buffer.from([0x01])); // Noise indicator on plaintext session
        expect(errors).toBe(1);
        expect(connection.isConnected()).toBe(true);
        server.push(Buffer.from(encodeFrame(MessageTypes.PingResponse, new Uint8Array())));
        expect(received).toEqual([MessageTypes.PingResponse]);
        socket.terminate();
    });
    it('accepts synchronous Noise replies emitted inside connection writes', () => {
        const { connection: original, server } = createInMemoryConnection();
        const psk = Buffer.alloc(32, 7);
        const responder = new NoiseServer({ psk });
        const received: number[] = [];
        const connection: Connection = {
            ...original,
            write(data): void {
                original.write(data);
                const reply = responder.receive(Buffer.from(data));
                received.push(...reply.frames.map((frame) => frame.type));
                for (const chunk of reply.writes) server.push(Buffer.from(chunk));
            },
        };
        const socket = new EspSocket('test', 6053, { connection, encryptionKey: psk.toString('base64') });
        socket.sendEspMessage(MessageTypes.PingRequest, new Uint8Array());
        server.connect();
        expect(received).toEqual([MessageTypes.PingRequest]);
        socket.terminate();
    });

    it('keeps a new Noise generation alive when an error observer reconnects', () => {
        const { connection, server } = createInMemoryConnection();
        const psk = Buffer.alloc(32, 7);
        const socket = new EspSocket('test', 6053, { connection, encryptionKey: psk.toString('base64') });
        let errors = 0;
        socket.error$.subscribe(() => {
            errors++;
            if (errors === 1) {
                server.disconnect();
                server.connect();
            }
        });
        socket.sendEspMessage(MessageTypes.PingRequest, new Uint8Array());
        server.connect();
        server.written.length = 0;
        server.push(Buffer.from([0x00, 0x00, 0x00])); // plaintext response on Noise session
        expect(errors).toBe(1);
        expect(connection.isConnected()).toBe(true);
        expect(server.written).toHaveLength(2);
        const responder = new NoiseServer({ psk });
        const replies = responder.receive(Buffer.concat(server.written.map((chunk) => Buffer.from(chunk))));
        server.written.length = 0;
        for (const reply of replies.writes) server.push(Buffer.from(reply));
        const frames = responder.receive(Buffer.concat(server.written.map((chunk) => Buffer.from(chunk)))).frames;
        expect(frames.map((frame) => frame.type)).toEqual([MessageTypes.PingRequest]);
        socket.terminate();
    });

    it('does not send the old Noise handshake into a synchronously reconnected session', () => {
        const { connection: original, server } = createInMemoryConnection();
        let listeners = 0;
        let fired = false;
        const connection: Connection = {
            ...original,
            chunks$: new Observable((subscriber) => {
                listeners++;
                const inner = original.chunks$.subscribe(subscriber);
                return () => {
                    listeners--;
                    inner.unsubscribe();
                };
            }),
            write(data): void {
                original.write(data);
                if (!fired) {
                    fired = true;
                    server.disconnect();
                    server.connect();
                }
            },
        };
        const psk = Buffer.alloc(32, 7);
        const socket = new EspSocket('test', 6053, { connection, encryptionKey: psk.toString('base64') });
        socket.sendEspMessage(MessageTypes.PingRequest, new Uint8Array());
        server.connect();
        expect(server.written).toHaveLength(3); // old hello, then new hello + msg1
        expect(listeners).toBe(1);
        const responder = new NoiseServer({ psk });
        const replies = responder.receive(Buffer.concat(server.written.slice(1).map((chunk) => Buffer.from(chunk))));
        server.written.length = 0;
        for (const reply of replies.writes) server.push(Buffer.from(reply));
        const frames = responder.receive(Buffer.concat(server.written.map((chunk) => Buffer.from(chunk)))).frames;
        expect(frames.map((frame) => frame.type)).toEqual([MessageTypes.PingRequest]);
        socket.terminate();
        expect(listeners).toBe(0);
    });
    it('removes every codec listener after a queued send reconnects during startup', () => {
        const { connection: original, server } = createInMemoryConnection();
        let listeners = 0;
        let fired = false;
        const connection: Connection = {
            ...original,
            chunks$: new Observable((subscriber) => {
                listeners++;
                const inner = original.chunks$.subscribe(subscriber);
                return () => {
                    listeners--;
                    inner.unsubscribe();
                };
            }),
            write(data): void {
                original.write(data);
                if (!fired) {
                    fired = true;
                    server.disconnect();
                    server.connect();
                }
            },
        };
        const socket = new EspSocket('test', 6053, { connection });
        const subscriber = socket.espData$.subscribe();
        socket.sendEspMessage(MessageTypes.PingRequest, new Uint8Array());
        server.connect();
        expect(listeners).toBe(1);
        socket.terminate();
        expect(listeners).toBe(0);
        server.connect();
        server.push(Buffer.from([0x01]));
        expect(original.isConnected()).toBe(true);
        subscriber.unsubscribe();
        original.terminate();
    });
});
