import { run } from '@/lib/utils/shell';
import path from 'path';
import fs from 'fs';

const COMMON_WINDOWS_PATHS = [
    'C:\\Program Files\\PostgreSQL\\18\\bin',
    'C:\\Program Files\\PostgreSQL\\17\\bin',
    'C:\\Program Files\\PostgreSQL\\16\\bin',
    'C:\\Program Files\\PostgreSQL\\15\\bin',
];

export type BinaryName = 'psql' | 'pg_dump' | 'pg_dumpall' | 'supabase' | 'mysql' | 'mysqldump' | 'sqlite3';

const versionArgs: Record<BinaryName, string[]> = {
    psql: ['--version'],
    pg_dump: ['--version'],
    pg_dumpall: ['--version'],
    supabase: ['--version'],
    mysql: ['--version'],
    mysqldump: ['--version'],
    sqlite3: ['--version'],
};

/**
 * Resolve a binary by running it with --version (no shell). Returns the bare name when it is on
 * PATH, an absolute path on Windows when found in a known install directory, or throws when it
 * is missing — callers surface that as a real dependency error instead of a cryptic ENOENT.
 */
export async function getBinaryPath(name: BinaryName): Promise<string> {
    const direct = await run(name, versionArgs[name], { timeoutMs: 10_000 });
    if (direct.code === 0) return name;

    if (process.platform === 'win32') {
        const candidates = [...COMMON_WINDOWS_PATHS];
        if (name === 'mysql' || name === 'mysqldump') {
            candidates.push('C:\\Program Files\\MySQL\\MySQL Server 8.4\\bin');
            candidates.push('C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin');
            candidates.push('C:\\xampp\\mysql\\bin');
        }
        for (const base of candidates) {
            const full = path.join(base, `${name}.exe`);
            if (fs.existsSync(full)) return full;
        }
    }

    throw new Error(`Required binary "${name}" was not found on PATH.`);
}

/** True when the binary exists and answers --version. */
export async function binaryAvailable(name: BinaryName): Promise<boolean> {
    try {
        await getBinaryPath(name);
        return true;
    } catch {
        return false;
    }
}

export async function binaryVersion(name: BinaryName): Promise<string | null> {
    try {
        const bin = await getBinaryPath(name);
        const result = await run(bin, versionArgs[name], { timeoutMs: 10_000 });
        return result.code === 0 ? (result.stdout || result.stderr).trim() : null;
    } catch {
        return null;
    }
}
