import { EspDevice, MessageTypes } from '../../src';
import { encodeFrame } from '../../src/api/framer';
import { DeviceInfoResponse } from '../../src/api/protobuf/api';
import { createInMemoryConnection } from '../testHelpers/inMemoryConnection';

describe('device info friendly name', () => {
    it('exposes the independent field 13 wire fixture on EspDevice', () => {
        const { connection, server } = createInMemoryConnection();
        const device = new EspDevice('fixture', '', 6053, { connection });
        try {
            server.connect();
            // Field 2 = node name; field 13 = friendly name. No generated encoder.
            const payload = Buffer.from('12046e6f64656a0b4c6976696e6720526f6f6d', 'hex');
            server.push(Buffer.from(encodeFrame(MessageTypes.DeviceInfoResponse, payload)));
            expect(device.deviceInfo).toMatchObject({ name: 'node', friendlyName: 'Living Room' });
        } finally {
            device.terminate();
        }
    });

    it('retains existing fields from the historical 2022 issue device info payload', () => {
        // Public #357 type-10 payload, from ESPHome 2022.8.0.
        const payload = Buffer.from(
            'EgZzZWViZWUaEUFDOjY3OkIyOjMzOkZGOkVDIggyMDIyLjguMCoVQXVnIDIxIDIwMjIsIDIxOjQyOjM2Mgdsb2xpbjMy',
            'base64',
        );
        expect(DeviceInfoResponse.decode(payload)).toMatchObject({
            name: 'seebee',
            macAddress: 'AC:67:B2:33:FF:EC',
            esphomeVersion: '2022.8.0',
            model: 'lolin32',
            friendlyName: undefined,
        });
    });

    it('replaces the previous name when a later connection sends an old response without it', () => {
        const { connection, server } = createInMemoryConnection();
        const device = new EspDevice('fixture', '', 6053, { connection });
        try {
            server.connect();
            server.push(Buffer.from(encodeFrame(MessageTypes.DeviceInfoResponse, Buffer.from('6a034f6e65', 'hex'))));
            expect(device.deviceInfo?.friendlyName).toBe('One');
            server.disconnect();
            server.connect();
            server.push(Buffer.from(encodeFrame(MessageTypes.DeviceInfoResponse, Buffer.from('12046e6f6465', 'hex'))));
            expect(device.deviceInfo?.name).toBe('node');
            expect(device.deviceInfo?.friendlyName).toBeUndefined();
        } finally {
            device.terminate();
        }
    });

    it('handles absent, explicitly empty, and nonempty field 13 wire values', () => {
        expect(DeviceInfoResponse.decode(Buffer.alloc(0)).friendlyName).toBeUndefined();
        expect(DeviceInfoResponse.decode(Buffer.from('6a00', 'hex')).friendlyName).toBe('');
        const response = DeviceInfoResponse.create({ friendlyName: 'Living Room' });
        expect(Buffer.from(DeviceInfoResponse.encode(response).finish()).toString('hex')).toBe(
            '6a0b4c6976696e6720526f6f6d',
        );
    });
});
