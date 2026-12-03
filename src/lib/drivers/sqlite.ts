import { IDatabaseDriver, ConnectionConfig, MigrationOptions, MigrationArtifacts, ConnectionStatus } from './interface';
import os from 'os';
import path from 'path';
import fs from 'fs/promises';
import { getBinaryPath } from '@/lib/utils/binaries';
import { run, runToFile, runWithFileInput } from '@/lib/utils/shell';

/** SQLite is addressed by file path; reject values that a CLI would read as flags. */
function resolveDbPath(config: ConnectionConfig, fallback: string): string {
    const raw = config.connectionString || config.database || fallback;
    const value = raw.replace(/^sqlite:\/\//, '').replace(/^sqlite:/, '');
    if (!value || value.startsWith('-') || value.includes('\u0000')) {
        throw new Error('Invalid SQLite database path');
    }
    return value;
}

export class SQLiteDriver implements IDatabaseDriver {
    async testConnection(config: ConnectionConfig): Promise<ConnectionStatus> {
        try {
            const dbPath = resolveDbPath(config, 'local.db');
            const bin = await getBinaryPath('sqlite3');
            const result = await run(bin, [dbPath, 'SELECT 1'], { timeoutMs: 10_000 });
            if (result.code !== 0) {
                return { success: false, message: (result.stderr || result.stdout).trim().slice(0, 400) };
            }
            return { success: true, message: `Connected to SQLite file: ${dbPath}` };
        } catch (error) {
            return { success: false, message: error instanceof Error ? error.message : String(error) };
        }
    }

    async dump(config: ConnectionConfig, options: MigrationOptions): Promise<MigrationArtifacts> {
        const { onProgress, onLog, signal } = options;
        const dbPath = resolveDbPath(config, 'local.db');
        const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'udm-sqlite-'));
        await fs.chmod(tempDir, 0o700);
        const dataFile = path.join(tempDir, 'dump.sql');

        const bin = await getBinaryPath('sqlite3');
        onProgress(40, 'Dumping SQLite database...');
        const result = await runToFile(bin, [dbPath, '.dump'], dataFile, { signal, onLog });
        if (result.code !== 0) {
            throw new Error(`sqlite3 .dump failed with code ${result.code}: ${result.stderr.slice(-800)}`);
        }
        return { dataFile, tempDir };
    }

    async restore(config: ConnectionConfig, artifacts: MigrationArtifacts, options: MigrationOptions): Promise<void> {
        const { onProgress, onLog, signal } = options;
        const dbPath = resolveDbPath(config, 'target.db');
        if (!artifacts.dataFile) return;

        const body = await fs.readFile(artifacts.dataFile, 'utf8');
        const staged = path.join(artifacts.tempDir, 'restore.sql');
        await fs.writeFile(staged, `PRAGMA foreign_keys = OFF;\n${body}\nPRAGMA foreign_keys = ON;\n`, { mode: 0o600 });

        const bin = await getBinaryPath('sqlite3');
        onProgress(80, 'Restoring SQLite database (FK checks disabled)...');
        const result = await runWithFileInput(bin, [dbPath], staged, { signal, onLog });
        if (result.code !== 0) {
            throw new Error(`sqlite3 restore failed with code ${result.code}: ${result.stderr.slice(-800)}`);
        }
    }

    async query(config: ConnectionConfig, sql: string, options: { signal?: AbortSignal } = {}): Promise<string> {
        const dbPath = resolveDbPath(config, 'local.db');
        const bin = await getBinaryPath('sqlite3');
        const result = await run(bin, ['-separator', '\t', dbPath, sql], { signal: options.signal });
        if (result.code !== 0) {
            throw new Error(`Query failed: ${(result.stderr || result.stdout).trim().slice(0, 400)}`);
        }
        return result.stdout;
    }

    async cleanup(artifacts: MigrationArtifacts): Promise<void> {
        await fs.rm(artifacts.tempDir, { recursive: true, force: true }).catch(() => {});
    }
}
