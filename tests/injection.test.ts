import { describe, expect, it } from 'vitest';
import { existsSync } from 'fs';
import os from 'os';
import path from 'path';
import { run } from '@/lib/utils/shell';
import { parseConnectionString, assertProjectRef } from '@/lib/utils/validate';

/**
 * Regression test for the RCE: the old code built `psql "<connectionString>"` and
 * `-h ${projectRef}` strings and spawned them with shell:true. These cases prove that a hostile
 * value is now inert: validation rejects it, and the process runner passes it as one argv entry
 * that the OS hands to the child verbatim.
 */
describe('shell injection', () => {
    const marker = path.join(os.tmpdir(), `udm-pwned-${process.pid}`);
    const payloads = [
        `postgres://x@h/db"; touch ${marker}; "`,
        `postgres://x@h/db' ; touch ${marker} ; '`,
        `postgres://x@h/db$(touch ${marker})`,
        `postgres://x@h/db\`touch ${marker}\``,
        `postgres://x@h/db|touch ${marker}`,
    ];

    it.each(payloads)('validation rejects %s', (payload) => {
        expect(() => parseConnectionString(payload, ['postgres', 'postgresql'])).toThrow();
        expect(existsSync(marker)).toBe(false);
    });

    it('rejects a projectRef that carries a command', () => {
        expect(() => assertProjectRef(`abc; touch ${marker}`)).toThrow();
        expect(existsSync(marker)).toBe(false);
    });

    it('passes a hostile argument to a child process as literal data (no shell)', async () => {
        const payload = `x"; touch ${marker}; "`;
        const result = await run(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', payload]);
        expect(result.code).toBe(0);
        expect(result.stdout).toBe(payload);
        expect(existsSync(marker)).toBe(false);
    });

    it('does not interpret globs, pipes or redirects', async () => {
        const payload = 'a | b > /tmp/udm-should-not-exist *';
        const result = await run(process.execPath, ['-e', 'process.stdout.write(process.argv[1])', payload]);
        expect(result.stdout).toBe(payload);
        expect(existsSync('/tmp/udm-should-not-exist')).toBe(false);
    });
});
