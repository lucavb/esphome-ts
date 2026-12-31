import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';

describe('device error retry cascade', () => {
    it('bounds a custom light reporter that retries synchronously', () => {
        const child = spawnSync(
            process.execPath,
            ['--import', 'tsx', resolve('test/testHelpers/lightCustomReporterRetryChild.mts')],
            {
                encoding: 'utf8',
                timeout: 15000,
                maxBuffer: 10_000_000,
            },
        );
        expect(child.error).toBeUndefined();
        expect(child.status).toBe(0);
        expect(JSON.parse(child.stdout.trim())).toEqual({ reports: 1 });
        expect(child.stderr.match(/ColorBrightnessRejectedError:/g)).toHaveLength(2);
    });

    it.each([
        { limit: 0, scenario: 'setter', errors: 1, retries: 0, logs: 1 },
        { limit: 3, scenario: 'setter', errors: 1, retries: 1, logs: 2 },
        { limit: -1, scenario: 'setter', errors: 1, retries: 1, logs: 2 },
        { limit: -1, scenario: 'malformed', errors: 2, retries: 2, logs: 2 },
        { limit: -1, scenario: 'light-retry', errors: 3, retries: 2, logs: 3 },
    ])(
        'bounds $scenario retry limit $limit under default RxJS handling',
        ({ limit, scenario, errors, retries, logs }) => {
            const child = spawnSync(
                process.execPath,
                ['--import', 'tsx', resolve('test/testHelpers/lightRejectionRetryChild.mts'), String(limit), scenario],
                {
                    encoding: 'utf8',
                    timeout: 15000,
                    maxBuffer: 10_000_000,
                },
            );
            expect(child.error).toBeUndefined();
            expect(child.status).toBe(0);
            expect(JSON.parse(child.stdout.trim())).toEqual({
                errors,
                retries,
                rejections: scenario === 'light-retry' ? 2 : 0,
                defaultUnhandled: true,
            });
            expect(child.stderr.match(/ColorBrightnessRejectedError:/g)).toHaveLength(logs);
        },
    );
});
