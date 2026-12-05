import { IDatabaseDriver, ConnectionConfig, MigrationOptions, MigrationArtifacts, ConnectionStatus } from './interface';
import os from 'os';
import path from 'path';
import fs from 'fs/promises';
import { getBinaryPath } from '@/lib/utils/binaries';
import { run, runOrThrow, CommandError } from '@/lib/utils/shell';
import { assertHost, assertPort, assertIdentifier, assertProjectRef, assertRegion, parseConnectionString } from '@/lib/utils/validate';

/** Schemas that belong to the Supabase platform, not to the application, and must not be copied. */
export const SUPABASE_INTERNAL_SCHEMAS = [
    'supabase_migrations',
    'supabase_functions',
    'pgbouncer',
    'graphql',
    'graphql_public',
    'graphql_public',
    'realtime',
    'vault',
    'net',
    'cron',
    '_analytics',
    '_realtime',
    '_supavisor',
    'pgsodium',
    'pgsodium_masks',
];

interface PgConnection {
    host: string;
    port: number;
    user: string;
    password: string;
    database: string;
    sslmode: string;
}

/** Result of removing objects that a plain-PostgreSQL target can never create. */
export interface SupabaseTargetFilterResult {
    sql: string;
    skippedExtensions: string[];
    skippedTriggers: string[];
}

const EXTENSION_STATEMENT = /^\s*(?:CREATE|DROP)\s+EXTENSION\s+(?:IF\s+(?:NOT\s+)?EXISTS\s+)?"?([A-Za-z0-9_.-]+)"?/i;
const EXTENSION_COMMENT = /^\s*COMMENT\s+ON\s+EXTENSION\s+"?([A-Za-z0-9_.-]+)"?/i;
const TRIGGER_ON_EXCLUDED_SCHEMA = /^\s*CREATE\s+TRIGGER\s+\S+.*?\bEXECUTE\s+(?:FUNCTION|PROCEDURE)\s+"?([A-Za-z0-9_]+)"?\./i;

/**
 * Supabase installs extensions that exist only on its platform (pg_net, pg_graphql,
 * supabase_vault, pg_cron, …). A plain PostgreSQL target cannot create them, and because the
 * schema restore runs in a single transaction with ON_ERROR_STOP=1, one `CREATE EXTENSION`
 * failure aborts the whole migration. The same applies to dashboard-created triggers that call
 * functions in platform-only schemas (e.g. supabase_functions.http_request): the dump excludes
 * those schemas, so their functions can never exist on the target.
 *
 * Strip exactly those statements and report what was dropped — a migration must never silently
 * pretend the target has an object it does not.
 */
export function filterSupabaseOnlyObjects(
    sql: string,
    availableExtensions: Iterable<string>,
): SupabaseTargetFilterResult {
    const available = new Set(Array.from(availableExtensions, (name) => name.toLowerCase()));
    const skippedExtensions = new Set<string>();
    const skippedTriggers: string[] = [];
    const kept: string[] = [];

    for (const line of sql.split('\n')) {
        const extension = EXTENSION_STATEMENT.exec(line) ?? EXTENSION_COMMENT.exec(line);
        if (extension) {
            const name = extension[1].toLowerCase();
            if (!available.has(name)) {
                skippedExtensions.add(name);
                continue;
            }
        }
        const trigger = TRIGGER_ON_EXCLUDED_SCHEMA.exec(line);
        if (trigger && SUPABASE_INTERNAL_SCHEMAS.includes(trigger[1].toLowerCase())) {
            skippedTriggers.push(line.trim());
            continue;
        }
        kept.push(line);
    }

    return {
        sql: kept.join('\n'),
        skippedExtensions: Array.from(skippedExtensions).sort(),
        skippedTriggers,
    };
}

const PREPARED_EXTENSIONS = ['uuid-ossp', 'pgcrypto', 'vector'] as const;

/**
 * Extensions prepareTarget is allowed to create on the target before the restore.
 *
 * Only extensions the source actually has may be created: an extension the source lacks would
 * sit in the `extensions` schema with no matching `DROP EXTENSION` in the dump, so pg_dump's
 * `DROP SCHEMA IF EXISTS extensions` fails ("other objects depend on it") and aborts the
 * single-transaction schema restore. Callers that cannot report the source inventory get the
 * historical Supabase pair — never pgvector, which the source may not have.
 */
export function extensionsToPrepare(sourceExtensions?: Iterable<string>): string[] {
    const requested = new Set(
        Array.from(sourceExtensions ?? ['uuid-ossp', 'pgcrypto'], (name) => name.toLowerCase()),
    );
    return PREPARED_EXTENSIONS.filter((name) => requested.has(name));
}

export class PostgresDriver implements IDatabaseDriver {
    /** Build a validated connection object from either a URI or discrete fields. */
    private resolveConnection(config: ConnectionConfig): PgConnection {
        if (config.connectionString) {
            const parsed = parseConnectionString(config.connectionString, ['postgres', 'postgresql']);
            return {
                host: parsed.host,
                port: parsed.port,
                user: parsed.user,
                password: parsed.password,
                database: parsed.database,
                sslmode: parsed.sslmode ?? 'prefer',
            };
        }
        if (!config.host || !config.user) {
            throw new Error('PostgresDriver requires either connectionString or host/user/database');
        }
        return {
            host: assertHost(config.host, 'host'),
            port: assertPort(config.port ?? 5432, 'port'),
            user: assertIdentifier(config.user, 'user'),
            password: config.password ?? '',
            database: assertIdentifier(config.database ?? 'postgres', 'database'),
            sslmode: 'prefer',
        };
    }

    private connectArgs(conn: PgConnection): string[] {
        return ['-h', conn.host, '-p', String(conn.port), '-U', conn.user, '-d', conn.database];
    }

    private env(conn: PgConnection): NodeJS.ProcessEnv {
        return {
            ...process.env,
            PGPASSWORD: conn.password,
            PGCONNECT_TIMEOUT: '10',
            PGSSLMODE: conn.sslmode,
        };
    }

    /** psql argv prefix: no .psqlrc, quiet, fail on first SQL error. */
    private psqlPrefix(conn: PgConnection): string[] {
        return ['-X', '-q', '-v', 'ON_ERROR_STOP=1', ...this.connectArgs(conn)];
    }

    private async psql(conn: PgConnection, args: string[], options: { signal?: AbortSignal; onLog?: (s: string) => void } = {}) {
        const bin = await getBinaryPath('psql');
        return run(bin, [...this.psqlPrefix(conn), ...args], { env: this.env(conn), signal: options.signal, onLog: options.onLog });
    }

    private async serverMajorVersion(conn: PgConnection, signal?: AbortSignal): Promise<number> {
        const result = await this.psql(conn, ['-t', '-A', '-c', 'SHOW server_version_num'], { signal });
        if (result.code !== 0) {
            throw new Error(`Could not read server version: ${(result.stderr || result.stdout).trim().slice(0, 300)}`);
        }
        const num = Number.parseInt(result.stdout.trim(), 10);
        return Number.isFinite(num) ? Math.floor(num / 10000) : 0;
    }

    /**
     * Resolve a Supabase project to a reachable host. Every candidate host/port is validated
     * before use; the project ref is validated as exactly 20 lowercase alphanumerics.
     */
    private async resolveSupabase(config: ConnectionConfig): Promise<PgConnection> {
        const ref = assertProjectRef(config.projectRef);
        const region = config.region ? assertRegion(config.region) : '';
        const candidates: Array<{ host: string; port: number; user: string; note: string }> = [];

        if (config.pat) {
            try {
                const response = await fetch(`https://api.supabase.com/v1/projects/${ref}/config/database/pooler`, {
                    headers: { Authorization: `Bearer ${config.pat}` },
                    signal: AbortSignal.timeout(10_000),
                });
                if (response.ok) {
                    const raw = await response.json();
                    const cfg = Array.isArray(raw) ? raw[0] : raw;
                    if (cfg?.db_host) {
                        candidates.push({
                            host: assertHost(cfg.db_host, 'pooler host'),
                            port: assertPort(cfg.db_port ?? 6543, 'pooler port'),
                            user: `postgres.${ref}`,
                            note: 'API discovery',
                        });
                    }
                }
            } catch {
                // Fall through to the deterministic candidates below.
            }
        }

        candidates.push({ host: `${ref}.pooler.supabase.com`, port: 6543, user: `postgres.${ref}`, note: 'Universal pooler' });
        if (region) {
            candidates.push({ host: `aws-1-${region}.pooler.supabase.com`, port: 6543, user: `postgres.${ref}`, note: 'Regional pooler (aws-1)' });
            candidates.push({ host: `aws-0-${region}.pooler.supabase.com`, port: 6543, user: `postgres.${ref}`, note: 'Regional pooler (aws-0)' });
        }
        candidates.push({ host: `db.${ref}.supabase.co`, port: 5432, user: 'postgres', note: 'Direct host' });

        const failures: string[] = [];
        for (const candidate of candidates) {
            const conn: PgConnection = {
                host: candidate.host,
                port: candidate.port,
                user: candidate.user,
                password: config.password ?? '',
                database: 'postgres',
                sslmode: 'require',
            };
            const probe = await this.psql(conn, ['-t', '-A', '-c', 'SELECT 1']);
            if (probe.code === 0) {
                return conn;
            }
            const message = (probe.stderr || probe.stdout).trim().split('\n')[0] ?? '';
            failures.push(`${candidate.note} (${candidate.host}:${candidate.port}): ${message}`);
            if (/password authentication failed/i.test(message)) {
                throw new Error(`Authentication failed for ${ref} at ${candidate.host}. Check the database password.`);
            }
        }
        throw new Error(`Could not reach ${ref}. Tried ${candidates.length} endpoints:\n${failures.join('\n')}`);
    }

    async testConnection(config: ConnectionConfig): Promise<ConnectionStatus> {
        try {
            const conn = config.connectionString || config.host ? this.resolveConnection(config) : await this.resolveSupabase(config);
            const result = await this.psql(conn, ['-t', '-A', '-c', 'SELECT current_user || \'@\' || current_database()']);
            if (result.code !== 0) {
                return { success: false, message: (result.stderr || result.stdout).trim().slice(0, 500) };
            }
            const version = await this.serverMajorVersion(conn);
            return {
                success: true,
                message: `Connected to PostgreSQL ${version} as ${result.stdout.trim()}`,
                details: { host: conn.host, port: conn.port, database: conn.database, serverMajorVersion: version },
            };
        } catch (error) {
            return { success: false, message: error instanceof Error ? error.message : String(error) };
        }
    }

    async dump(config: ConnectionConfig, options: MigrationOptions): Promise<MigrationArtifacts> {
        const { onProgress, onLog, signal } = options;
        const conn = config.connectionString || config.host ? this.resolveConnection(config) : await this.resolveSupabase(config);

        const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'udm-'));
        await fs.chmod(tempDir, 0o700);

        const rolesFile = path.join(tempDir, 'roles.sql');
        const schemaFile = path.join(tempDir, 'schema.sql');
        const dataFile = path.join(tempDir, 'data.sql');

        const pgDump = await getBinaryPath('pg_dump');
        const pgDumpAll = await getBinaryPath('pg_dumpall');
        const env = this.env(conn);
        const excludeArgs = SUPABASE_INTERNAL_SCHEMAS.flatMap((schema) => ['--exclude-schema', schema]);

        onProgress(30, 'Reading source server version...');
        const sourceMajorVersion = await this.serverMajorVersion(conn, signal);
        const sourceExtensions = await this.listSourceExtensions(conn, signal);
        const dumpVersion = await run(pgDump, ['--version']);
        const dumpMajorVersion = parseToolMajor(dumpVersion.stdout || dumpVersion.stderr);

        onProgress(35, 'Dumping roles...');
        // In supabase-to-postgres mode the platform roles are created by prepareTarget; the
        // source dump is also frequently run by a non-superuser, for whom pg_dumpall --roles-only
        // fails outright. Skip it rather than aborting a migration that does not need it.
        if (options.mode !== 'supabase-to-postgres') {
            const rolesResult = await run(pgDumpAll, ['--roles-only', '--no-role-passwords', ...this.connectArgs(conn), '-f', rolesFile], { env, signal, onLog });
            if (rolesResult.code !== 0) {
                throw new CommandError(`pg_dumpall --roles-only failed: ${rolesResult.stderr.slice(-800)}`, rolesResult, pgDumpAll);
            }
            await this.filterProtectedRoles(rolesFile);
        } else {
            await fs.rm(rolesFile, { force: true }).catch(() => {});
            onLog('[dump] roles skipped: supabase-to-postgres creates platform roles on the target\n');
        }

        onProgress(50, 'Dumping schema...');
        const schemaResult = await run(
            pgDump,
            ['--schema-only', '--no-owner', '--no-privileges', '--clean', '--if-exists', ...excludeArgs, ...this.connectArgs(conn), '-f', schemaFile],
            { env, signal, onLog },
        );
        if (schemaResult.code !== 0) {
            throw new CommandError(`pg_dump --schema-only failed: ${schemaResult.stderr.slice(-800)}`, schemaResult, pgDump);
        }

        onProgress(65, 'Dumping data...');
        const dataResult = await run(
            pgDump,
            ['--data-only', '--no-owner', '--no-privileges', ...excludeArgs, ...this.connectArgs(conn), '-f', dataFile],
            { env, signal, onLog },
        );
        if (dataResult.code !== 0) {
            throw new CommandError(`pg_dump --data-only failed: ${dataResult.stderr.slice(-800)}`, dataResult, pgDump);
        }

        return { rolesFile, schemaFile, dataFile, tempDir, sourceMajorVersion, dumpMajorVersion, sourceExtensions };
    }

    /**
     * Extensions installed on the source. prepareTarget must prepare exactly these: creating an
     * extension the source does not have leaves an object inside the `extensions` schema that no
     * `DROP EXTENSION` in the dump removes, so pg_dump's `DROP SCHEMA IF EXISTS extensions` fails
     * with "other objects depend on it" and aborts the schema restore.
     */
    private async listSourceExtensions(conn: PgConnection, signal?: AbortSignal): Promise<string[]> {
        const result = await this.psql(conn, ['-t', '-A', '-c', 'SELECT extname FROM pg_extension ORDER BY 1'], { signal });
        if (result.code !== 0) return [];
        return result.stdout
            .split('\n')
            .map((name) => name.trim().toLowerCase())
            .filter(Boolean);
    }

    /**
     * Supabase's platform roles are recreated on the target by prepareTarget; replaying the
     * source definitions would either fail (already exists) or move a superuser role.
     */
    private async filterProtectedRoles(file: string): Promise<void> {
        const protectedRoles = ['anon', 'authenticator', 'authenticated', 'service_role', 'postgres', 'supabase_admin', 'supabase_auth_admin', 'supabase_storage_admin', 'dashboard_user'];
        let sql = await fs.readFile(file, 'utf8');
        for (const role of protectedRoles) {
            const re = new RegExp(`^(CREATE|ALTER|DROP)\\s+(ROLE|USER)\\s+"?${role}"?[^;]*;`, 'gim');
            sql = sql.replace(re, `-- skipped platform role: ${role}`);
        }
        await fs.writeFile(file, sql, { mode: 0o600 });
    }

    /**
     * Prepare a plain PostgreSQL target for a Supabase dump: the platform roles every RLS policy
     * references, and the extensions the auth/storage schemas expect.
     */
    async prepareTarget(config: ConnectionConfig, artifacts: MigrationArtifacts, options: MigrationOptions): Promise<void> {
        const { onProgress, onLog, signal } = options;
        const conn = this.resolveConnection(config);

        onProgress(38, 'Preparing target: platform roles and extensions...');
        const prepared = extensionsToPrepare(artifacts.sourceExtensions);
        const required = prepared.filter((name) => name !== 'vector');
        const optional = prepared.filter((name) => name === 'vector');
        const statements = [
            `DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOLOGIN NOINHERIT; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated NOLOGIN NOINHERIT; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role NOLOGIN NOINHERIT BYPASSRLS; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticator') THEN CREATE ROLE authenticator NOLOGIN NOINHERIT; END IF;
END
$$;`,
        ];
        if (required.length > 0) {
            statements.push('CREATE SCHEMA IF NOT EXISTS extensions;');
            for (const name of required) {
                statements.push(`CREATE EXTENSION IF NOT EXISTS "${name}" WITH SCHEMA extensions;`);
            }
        }
        const result = await this.psql(conn, ['-v', 'ON_ERROR_STOP=1', '-c', statements.join('\n')], { signal, onLog });
        if (result.code !== 0) {
            throw new Error(`Failed to prepare target roles/extensions: ${(result.stderr || result.stdout).trim().slice(0, 800)}`);
        }
        onLog(`[prepare] extensions prepared: ${prepared.length > 0 ? prepared.join(', ') : 'none (source has none to prepare)'}\n`);

        // pgvector is optional and only prepared when the source has it; the target image may
        // have the extension, a stock PostgreSQL does not.
        for (const name of optional) {
            const created = await this.psql(conn, ['-c', `CREATE SCHEMA IF NOT EXISTS extensions; CREATE EXTENSION IF NOT EXISTS "${name}" WITH SCHEMA extensions`], { signal });
            if (created.code !== 0) {
                onLog(`[prepare] ${name} extension not available on target — continuing without it\n`);
            }
        }

        artifacts.targetMajorVersion = await this.serverMajorVersion(conn, signal);
        onProgress(40, `Target prepared (PostgreSQL ${artifacts.targetMajorVersion})`);

        if (artifacts.schemaFile) {
            onProgress(41, 'Removing objects a plain PostgreSQL target cannot create...');
            await this.adaptSchemaToPlainTarget(artifacts.schemaFile, conn, onLog);
        }
    }

    /**
     * Rewrite the dumped schema so a plain-PostgreSQL target only receives objects it can
     * actually create. Anything dropped is logged: the operator must know the target lacks a
     * Supabase-platform object instead of discovering it later at runtime.
     */
    private async adaptSchemaToPlainTarget(
        file: string,
        conn: PgConnection,
        onLog: (s: string) => void,
    ): Promise<void> {
        const available = await this.psql(conn, ['-t', '-A', '-c', 'SELECT name FROM pg_available_extensions']);
        if (available.code !== 0) {
            throw new Error(`Could not list the target's available extensions: ${(available.stderr || available.stdout).trim().slice(0, 300)}`);
        }
        const names = available.stdout.split('\n').map((name) => name.trim()).filter(Boolean);
        const original = await fs.readFile(file, 'utf8');
        const { sql, skippedExtensions, skippedTriggers } = filterSupabaseOnlyObjects(original, names);

        if (skippedExtensions.length === 0 && skippedTriggers.length === 0) return;
        await fs.writeFile(file, sql, { mode: 0o600 });

        if (skippedExtensions.length > 0) {
            onLog(
                `[adapt] target cannot create extension(s) ${skippedExtensions.join(', ')} — Supabase-platform only; their CREATE/COMMENT/DROP statements were skipped\n`,
            );
        }
        for (const trigger of skippedTriggers) {
            onLog(`[adapt] skipped a trigger whose function lives in an excluded platform schema: ${trigger}\n`);
        }
    }

    async restore(config: ConnectionConfig, artifacts: MigrationArtifacts, options: MigrationOptions): Promise<void> {
        const { onProgress, onLog, signal, mode } = options;
        const conn = this.resolveConnection(config);
        const env = this.env(conn);

        if (!artifacts.targetMajorVersion) {
            artifacts.targetMajorVersion = await this.serverMajorVersion(conn, signal);
        }
        // The incompatible SET comes from the pg_dump CLIENT, not the source server: a 17 client
        // emits `SET transaction_timeout` even when dumping a 15 server.
        const producerMajor = artifacts.dumpMajorVersion ?? artifacts.sourceMajorVersion ?? artifacts.targetMajorVersion;

        for (const file of [artifacts.schemaFile, artifacts.dataFile]) {
            if (file) await sanitizeDumpForTarget(file, producerMajor, artifacts.targetMajorVersion, onLog);
        }

        // Roles are only replayed for same-engine copies; prepareTarget already created the
        // Supabase platform roles, and replaying CREATE ROLE would abort on "already exists".
        if (artifacts.rolesFile && mode !== 'supabase-to-postgres') {
            onProgress(45, 'Restoring roles...');
            const result = await this.psql(conn, ['-f', artifacts.rolesFile], { signal, onLog });
            if (result.code !== 0) {
                throw new Error(`Role restore failed: ${(result.stderr || result.stdout).trim().slice(0, 800)}`);
            }
        }

        if (artifacts.schemaFile) {
            onProgress(55, 'Restoring schema (ON_ERROR_STOP=1)...');
            const result = await this.psql(conn, ['--single-transaction', '-f', artifacts.schemaFile], { signal, onLog });
            if (result.code !== 0) {
                throw new Error(`Schema restore failed: ${(result.stderr || result.stdout).trim().slice(0, 1200)}`);
            }
        }

        if (artifacts.dataFile) {
            onProgress(75, 'Restoring data (single transaction, ON_ERROR_STOP=1)...');
            const dataEnv = { ...env, PGOPTIONS: '-c session_replication_role=replica' };
            const bin = await getBinaryPath('psql');
            const args = [...this.psqlPrefix(conn), '--single-transaction', '-f', artifacts.dataFile];
            let result = await run(bin, args, { env: dataEnv, signal, onLog });

            // session_replication_role is superuser-only. A self-hosted target is often owned by a
            // non-superuser; retry without it (COPY then honours FK order, which pg_dump emits).
            if (result.code !== 0 && /permission denied to set parameter "session_replication_role"/i.test(result.stderr)) {
                onLog('[restore] target role cannot set session_replication_role (not superuser) — retrying without trigger bypass\n');
                result = await run(bin, args, { env, signal, onLog });
            }

            if (result.code !== 0) {
                throw new Error(`Data restore failed: ${(result.stderr || result.stdout).trim().slice(0, 1200)}`);
            }
        }
    }

    async query(config: ConnectionConfig, sql: string, options: { signal?: AbortSignal } = {}): Promise<string> {
        const conn = config.connectionString || config.host ? this.resolveConnection(config) : await this.resolveSupabase(config);
        const result = await this.psql(conn, ['-t', '-A', '-F', '\t', '-c', sql], { signal: options.signal });
        if (result.code !== 0) {
            throw new Error(`Query failed: ${(result.stderr || result.stdout).trim().slice(0, 500)}`);
        }
        return result.stdout;
    }

    async cleanup(artifacts: MigrationArtifacts): Promise<void> {
        await fs.rm(artifacts.tempDir, { recursive: true, force: true }).catch(() => {});
    }
}

/** Shared helper for the verification step: a SQL literal list of the schemas we migrated. */
export function schemaListSql(schemas: string[]): string {
    return schemas.map((s) => `'${s.replace(/'/g, "''")}'`).join(', ');
}

/**
 * pg_dump 17 emits settings that PostgreSQL 15/16 reject (transaction_timeout) and psql
 * meta-commands older clients may not know. Strip them when the target is older than the dump.
 * Returns the number of removed statements so the UI can show it.
 */
export async function sanitizeDumpForTarget(
    file: string,
    sourceMajor: number,
    targetMajor: number,
    onLog: (s: string) => void,
): Promise<number> {
    if (!targetMajor || sourceMajor <= targetMajor) return 0;
    const original = await fs.readFile(file, 'utf8');
    const kept: string[] = [];
    let removed = 0;
    for (const line of original.split('\n')) {
        const isUnsupported =
            /^\s*SET\s+transaction_timeout\b/i.test(line) ||
            /^\s*SELECT\s+pg_catalog\.set_config\(\s*'transaction_timeout'/i.test(line) ||
            /^\s*\\restrict\b/i.test(line) ||
            /^\s*\\unrestrict\b/i.test(line);
        if (isUnsupported) {
            removed += 1;
            continue;
        }
        kept.push(line);
    }
    if (removed > 0) {
        await fs.writeFile(file, kept.join('\n'), { mode: 0o600 });
        onLog(`[sanitize] removed ${removed} statement(s) unsupported on PostgreSQL ${targetMajor} (dump came from ${sourceMajor})\n`);
    }
    return removed;
}

export { runOrThrow };

/** "pg_dump (PostgreSQL) 17.6 (Debian 17.6-1)" → 17. Returns 0 when unparseable. */
export function parseToolMajor(versionOutput: string): number {
    const match = /(\d+)\.\d+/.exec(versionOutput || '');
    return match ? Number.parseInt(match[1], 10) : 0;
}
