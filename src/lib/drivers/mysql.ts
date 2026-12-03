import { IDatabaseDriver, ConnectionConfig, MigrationOptions, MigrationArtifacts, ConnectionStatus } from './interface';
import os from 'os';
import path from 'path';
import fs from 'fs/promises';
import { getBinaryPath } from '@/lib/utils/binaries';
import { run, runToFile, runWithFileInput } from '@/lib/utils/shell';
import { assertHost, assertPort, assertIdentifier, parseConnectionString } from '@/lib/utils/validate';

interface MyConnection {
    host: string;
    port: number;
    user: string;
    password: string;
    database: string;
}

export class MySQLDriver implements IDatabaseDriver {
    private resolveConnection(config: ConnectionConfig): MyConnection {
        if (config.connectionString) {
            const parsed = parseConnectionString(config.connectionString, ['mysql', 'mysql2']);
            return { host: parsed.host, port: parsed.port, user: parsed.user, password: parsed.password, database: parsed.database };
        }
        if (!config.host || !config.user || !config.database) {
            throw new Error('MySQLDriver requires either connectionString or host/user/database');
        }
        return {
            host: assertHost(config.host, 'host'),
            port: assertPort(config.port ?? 3306, 'port'),
            user: assertIdentifier(config.user, 'user'),
            password: config.password ?? '',
            database: assertIdentifier(config.database, 'database'),
        };
    }

    private connectArgs(conn: MyConnection): string[] {
        return ['-h', conn.host, '-P', String(conn.port), '-u', conn.user, '--protocol=TCP'];
    }

    private env(conn: MyConnection): NodeJS.ProcessEnv {
        return { ...process.env, MYSQL_PWD: conn.password };
    }

    async testConnection(config: ConnectionConfig): Promise<ConnectionStatus> {
        try {
            const conn = this.resolveConnection(config);
            const bin = await getBinaryPath('mysql');
            const result = await run(bin, [...this.connectArgs(conn), '-N', '-B', '-e', 'SELECT 1', conn.database], {
                env: this.env(conn),
                timeoutMs: 15_000,
            });
            if (result.code !== 0) {
                return { success: false, message: (result.stderr || result.stdout).trim().slice(0, 400) };
            }
            return { success: true, message: `Connected to MySQL database ${conn.database}` };
        } catch (error) {
            return { success: false, message: error instanceof Error ? error.message : String(error) };
        }
    }

    async dump(config: ConnectionConfig, options: MigrationOptions): Promise<MigrationArtifacts> {
        const { onProgress, onLog, signal } = options;
        const conn = this.resolveConnection(config);
        const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'udm-mysql-'));
        await fs.chmod(tempDir, 0o700);
        const dataFile = path.join(tempDir, 'data.sql');

        const bin = await getBinaryPath('mysqldump');
        onProgress(40, 'Dumping MySQL database (single transaction, routines, triggers)...');
        const result = await runToFile(
            bin,
            [...this.connectArgs(conn), '--single-transaction', '--routines', '--triggers', '--set-gtid-purged=OFF', conn.database],
            dataFile,
            { env: this.env(conn), signal, onLog },
        );
        if (result.code !== 0) {
            throw new Error(`mysqldump failed with code ${result.code}: ${result.stderr.slice(-800)}`);
        }
        return { dataFile, tempDir };
    }

    async restore(config: ConnectionConfig, artifacts: MigrationArtifacts, options: MigrationOptions): Promise<void> {
        const { onProgress, onLog, signal } = options;
        const conn = this.resolveConnection(config);
        if (!artifacts.dataFile) return;

        const bin = await getBinaryPath('mysql');
        onProgress(80, 'Restoring MySQL database (FK checks disabled)...');
        const result = await runWithFileInput(
            bin,
            [...this.connectArgs(conn), '--init-command=SET FOREIGN_KEY_CHECKS=0', conn.database],
            artifacts.dataFile,
            { env: this.env(conn), signal, onLog },
        );
        if (result.code !== 0) {
            throw new Error(`mysql restore failed with code ${result.code}: ${result.stderr.slice(-800)}`);
        }
    }

    async query(config: ConnectionConfig, sql: string, options: { signal?: AbortSignal } = {}): Promise<string> {
        const conn = this.resolveConnection(config);
        const bin = await getBinaryPath('mysql');
        const result = await run(bin, [...this.connectArgs(conn), '-N', '-B', '-e', sql, conn.database], {
            env: this.env(conn),
            signal: options.signal,
        });
        if (result.code !== 0) {
            throw new Error(`Query failed: ${(result.stderr || result.stdout).trim().slice(0, 400)}`);
        }
        return result.stdout;
    }

    async cleanup(artifacts: MigrationArtifacts): Promise<void> {
        await fs.rm(artifacts.tempDir, { recursive: true, force: true }).catch(() => {});
    }
}
