import { describe, expect, it } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { sanitizeDumpForTarget, parseToolMajor } from '@/lib/drivers/postgres';

async function withTempFile(content: string, fn: (file: string) => Promise<void>): Promise<void> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'udm-test-'));
    const file = path.join(dir, 'dump.sql');
    await fs.writeFile(file, content, { mode: 0o600 });
    try {
        await fn(file);
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
}

describe('sanitizeDumpForTarget (pg_dump 17 → PostgreSQL 15)', () => {
    const dump = [
        '-- PostgreSQL database dump',
        'SET statement_timeout = 0;',
        'SET transaction_timeout = 0;',
        'SELECT pg_catalog.set_config(\'transaction_timeout\', \'0\', false);',
        '\\restrict abcdef',
        'CREATE TABLE public.t (id int);',
        '\\unrestrict abcdef',
        '',
    ].join('\n');

    it('removes statements PostgreSQL 15 rejects', async () => {
        await withTempFile(dump, async (file) => {
            const logs: string[] = [];
            const removed = await sanitizeDumpForTarget(file, 17, 15, (line) => logs.push(line));
            const result = await fs.readFile(file, 'utf8');
            expect(removed).toBe(4);
            expect(result).not.toContain('transaction_timeout');
            expect(result).not.toContain('\\restrict');
            expect(result).toContain('SET statement_timeout = 0;');
            expect(result).toContain('CREATE TABLE public.t (id int);');
            expect(logs.join('')).toContain('removed 4 statement(s)');
        });
    });

    it('leaves the dump untouched when the target is the same version or newer', async () => {
        await withTempFile(dump, async (file) => {
            const removed = await sanitizeDumpForTarget(file, 17, 17, () => {});
            expect(removed).toBe(0);
            expect(await fs.readFile(file, 'utf8')).toBe(dump);
        });
    });
});

describe('parseToolMajor', () => {
    it('reads the pg_dump client major version', () => {
        expect(parseToolMajor('pg_dump (PostgreSQL) 17.6 (Debian 17.6-1.pgdg120+1)')).toBe(17);
        expect(parseToolMajor('pg_dump (PostgreSQL) 15.19')).toBe(15);
        expect(parseToolMajor('')).toBe(0);
    });

    it('drives the sanitiser from the client version, not the server version', async () => {
        // A pg_dump 17 client dumping a PostgreSQL 15 server still emits transaction_timeout,
        // so the decision must use 17 (client) against the 15 target.
        await withTempFile(dump, async (file) => {
            const clientMajor = parseToolMajor('pg_dump (PostgreSQL) 17.6');
            const serverMajor = 15;
            const targetMajor = 15;
            expect(serverMajor <= targetMajor).toBe(true); // the old (wrong) condition
            const removed = await sanitizeDumpForTarget(file, clientMajor, targetMajor, () => {});
            expect(removed).toBe(4);
        });
    });
});
