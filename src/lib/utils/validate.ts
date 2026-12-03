/**
 * Input validation for every value that ends up in a process argv or a SQL identifier.
 *
 * Why this file exists: the previous implementation interpolated request fields into shell
 * command strings (`psql "${connectionString}"`, `-h ${host}`) and only trimmed projectRef,
 * which allowed remote command execution on the host running UDM. Every value that reaches a
 * binary now goes through one of these validators first, and the binaries are spawned without a
 * shell (see lib/utils/shell.ts), so a payload can never be re-interpreted by sh.
 */

export class ValidationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'ValidationError';
    }
}

/** Supabase project refs are exactly 20 lowercase alphanumerics. */
const PROJECT_REF_RE = /^[a-z0-9]{20}$/;
/** AWS-style region: ap-south-1, us-east-1, eu-central-2. */
const REGION_RE = /^[a-z]{2}(?:-[a-z]+){1,3}-[0-9]{1,2}$/;
/** Hostname or IPv4 literal. Deliberately excludes spaces, quotes, $, ;, |, &, backticks. */
const HOST_RE = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;
/** Postgres/MySQL identifier or role name. */
const IDENT_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,62}$/;

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

function asString(value: unknown, label: string): string {
    if (typeof value !== 'string' || value.length === 0) {
        throw new ValidationError(`${label} is required`);
    }
    if (CONTROL_CHARS_RE.test(value)) {
        throw new ValidationError(`${label} contains control characters`);
    }
    return value;
}

export function assertProjectRef(value: unknown): string {
    const v = asString(value, 'projectRef').trim().toLowerCase();
    if (!PROJECT_REF_RE.test(v)) {
        throw new ValidationError('projectRef must be exactly 20 lowercase letters/digits');
    }
    return v;
}

export function assertRegion(value: unknown): string {
    const v = asString(value, 'region').trim().toLowerCase();
    if (!REGION_RE.test(v)) {
        throw new ValidationError('region must look like ap-south-1');
    }
    return v;
}

export function assertHost(value: unknown, label = 'host'): string {
    const v = asString(value, label).trim();
    if (!HOST_RE.test(v)) {
        throw new ValidationError(`${label} is not a valid hostname`);
    }
    return v;
}

export function assertPort(value: unknown, label = 'port'): number {
    let n: number;
    if (typeof value === 'number') {
        n = value;
    } else if (typeof value === 'string' && /^\d{1,5}$/.test(value.trim())) {
        // Reject "5432; id": parseInt would happily return 5432 and hide the trailing payload.
        n = Number.parseInt(value.trim(), 10);
    } else {
        throw new ValidationError(`${label} must be an integer between 1 and 65535`);
    }
    if (!Number.isInteger(n) || n < 1 || n > 65535) {
        throw new ValidationError(`${label} must be an integer between 1 and 65535`);
    }
    return n;
}

export function assertIdentifier(value: unknown, label: string): string {
    const v = asString(value, label).trim();
    if (!IDENT_RE.test(v)) {
        throw new ValidationError(`${label} may only contain letters, digits, dot, dash and underscore`);
    }
    return v;
}

export interface ParsedConnection {
    scheme: 'postgres' | 'postgresql' | 'mysql' | 'mysql2';
    host: string;
    port: number;
    user: string;
    password: string;
    database: string;
    sslmode?: string;
    searchParams: URLSearchParams;
}

/**
 * Parse a connection URI with URL() instead of passing the raw string to a shell or to the
 * binary. The raw string is never forwarded as-is: callers rebuild an argv array from the
 * parsed parts, so quotes/semicolons in any component are inert data.
 */
export function parseConnectionString(raw: unknown, allowedSchemes: string[]): ParsedConnection {
    const value = asString(raw, 'connectionString');
    if (/\s/.test(value)) {
        throw new ValidationError('connectionString must not contain whitespace');
    }
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        throw new ValidationError('connectionString is not a valid URI');
    }
    const scheme = url.protocol.replace(/:$/, '').toLowerCase();
    if (!allowedSchemes.includes(scheme)) {
        throw new ValidationError(`connectionString scheme must be one of ${allowedSchemes.join(', ')}`);
    }
    const defaultPort = scheme.startsWith('mysql') ? 3306 : 5432;
    const port = url.port ? assertPort(url.port, 'connectionString port') : defaultPort;
    const database = decodeURIComponent(url.pathname.replace(/^\//, ''));
    return {
        scheme: scheme as ParsedConnection['scheme'],
        host: assertHost(url.hostname, 'connectionString host'),
        port,
        user: assertIdentifier(decodeURIComponent(url.username || 'postgres'), 'connectionString user'),
        password: decodeURIComponent(url.password || ''),
        database: database.length > 0 ? assertIdentifier(database, 'connectionString database') : 'postgres',
        sslmode: url.searchParams.get('sslmode') ?? undefined,
        searchParams: url.searchParams,
    };
}

/** Remove credentials from any string that may be logged or streamed to the browser. */
export function redact(input: string): string {
    return input
        .replace(/(postgres(?:ql)?:\/\/[^:/@\s]+:)[^@\s]+(@)/gi, '$1***$2')
        .replace(/(mysql:\/\/[^:/@\s]+:)[^@\s]+(@)/gi, '$1***$2')
        .replace(/(PGPASSWORD=)[^\s]+/gi, '$1***')
        .replace(/(MYSQL_PWD=)[^\s]+/gi, '$1***')
        .replace(/(SUPABASE_ACCESS_TOKEN=)[^\s]+/gi, '$1***')
        .replace(/(--password[= ])[^\s]+/gi, '$1***')
        .replace(/(Bearer\s+)[A-Za-z0-9._-]{16,}/g, '$1***');
}
