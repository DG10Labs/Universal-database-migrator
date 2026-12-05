export type DriverType = 'postgres' | 'mysql' | 'sqlite';

export type MigrationMode = 'same-engine' | 'supabase-to-postgres';

export interface MigrationOptions {
    onProgress: (progress: number, message: string) => void;
    onLog: (data: string) => void;
    signal?: AbortSignal;
    /** 'supabase-to-postgres' enables role/extension preparation and pg17→pg15 sanitising. */
    mode?: MigrationMode;
}

export interface ConnectionConfig {
    host?: string;
    port?: number;
    user?: string;
    password?: string;
    database?: string;
    connectionString?: string; // Universal URI support
    region?: string; // Supabase specific
    projectRef?: string; // Supabase specific
    pat?: string; // Supabase specific
}

export interface MigrationArtifacts {
    rolesFile?: string;
    schemaFile?: string;
    dataFile?: string;
    tempDir: string;
    /** Major version of the source server (17 for a pg_dump 17 client). */
    sourceMajorVersion?: number;
    /** Major version of the pg_dump client that produced the files. */
    dumpMajorVersion?: number;
    /** Major version of the target server, filled in by prepareTarget/restore. */
    targetMajorVersion?: number;
    /** Extensions installed on the source, so prepareTarget prepares exactly those. */
    sourceExtensions?: string[];
}

export interface ConnectionStatus {
    success: boolean;
    message: string;
    details?: Record<string, unknown>;
}

export interface IDatabaseDriver {
    /** Verifies connectivity to the database. */
    testConnection(config: ConnectionConfig): Promise<ConnectionStatus>;

    /** Dumps the database content (Roles, Schema, Data). */
    dump(config: ConnectionConfig, options: MigrationOptions): Promise<MigrationArtifacts>;

    /**
     * Prepares an empty target before restore (roles the dump's policies depend on, extensions,
     * schemas). Only meaningful for supabase-to-postgres; optional for same-engine copies.
     */
    prepareTarget?(config: ConnectionConfig, artifacts: MigrationArtifacts, options: MigrationOptions): Promise<void>;

    /** Restores the database content from artifacts. Must fail on the first SQL error. */
    restore(config: ConnectionConfig, artifacts: MigrationArtifacts, options: MigrationOptions): Promise<void>;

    /** Runs a read-only query and returns tab-separated rows without a header. */
    query(config: ConnectionConfig, sql: string, options?: { signal?: AbortSignal }): Promise<string>;

    /** Performs cleanup of temporary artifacts. */
    cleanup(artifacts: MigrationArtifacts): Promise<void>;
}
