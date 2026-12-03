import { NextResponse } from 'next/server';
import { DriverFactory, DriverType } from '@/lib/drivers/factory';
import { ConnectionConfig } from '@/lib/drivers/interface';
import { assertHost, assertIdentifier, assertPort, assertProjectRef, assertRegion, parseConnectionString, ValidationError } from '@/lib/utils/validate';

function getSuggestionForDriver(driverType: DriverType): string {
    switch (driverType) {
        case 'postgres':
            return '1. Check the host/port are reachable from the UDM container. 2. Verify the database password. 3. For Supabase, use the exact Session pooler host from Dashboard → Connect.';
        case 'mysql':
            return '1. Verify the MySQL server is running. 2. Check host, port, user and password. 3. Ensure the user has remote access. 4. Check firewall rules.';
        case 'sqlite':
            return '1. Verify the database file path exists and is readable. 2. Ensure the file is not locked.';
        default:
            return 'Verify your connection details and try again.';
    }
}

/** Build a ConnectionConfig from the request body, validating every field first. */
function buildConfig(body: Record<string, unknown>): ConnectionConfig {
    if (typeof body.connectionString === 'string' && body.connectionString.length > 0) {
        parseConnectionString(body.connectionString, ['postgres', 'postgresql', 'mysql', 'mysql2']);
        return { connectionString: body.connectionString };
    }
    if (typeof body.projectRef === 'string' && body.projectRef.length > 0) {
        const password = body.password;
        if (typeof password !== 'string' || password.length === 0) {
            throw new ValidationError('Database password is required for a Supabase project');
        }
        return {
            projectRef: assertProjectRef(body.projectRef),
            region: assertRegion(body.region ?? 'us-east-1'),
            password,
            pat: typeof body.pat === 'string' && body.pat.length > 0 ? body.pat : undefined,
        };
    }
    if (typeof body.host === 'string' && typeof body.user === 'string') {
        return {
            host: assertHost(body.host),
            port: assertPort(body.port ?? 5432),
            user: assertIdentifier(body.user, 'user'),
            password: typeof body.password === 'string' ? body.password : '',
            database: assertIdentifier(body.database ?? 'postgres', 'database'),
        };
    }
    throw new ValidationError('Provide a connection string, a Supabase project ref, or host/user/database');
}

export async function POST(req: Request) {
    let body: Record<string, unknown>;
    try {
        body = (await req.json()) as Record<string, unknown>;
    } catch {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    let config: ConnectionConfig;
    try {
        config = buildConfig(body);
    } catch (error) {
        if (error instanceof ValidationError) {
            return NextResponse.json({ error: error.message }, { status: 400 });
        }
        return NextResponse.json({ error: 'Invalid connection parameters' }, { status: 400 });
    }

    const driverType = DriverFactory.detectType(config);
    const driver = DriverFactory.getDriver(driverType);

    try {
        const result = await driver.testConnection(config);
        if (result.success) {
            return NextResponse.json({ success: true, message: result.message, driver: driverType, details: result.details });
        }
        return NextResponse.json(
            { error: result.message, driver: driverType, suggestion: getSuggestionForDriver(driverType) },
            { status: 502 },
        );
    } catch (error) {
        console.error('Test-connection error:', error);
        return NextResponse.json({ error: 'Connection test failed' }, { status: 500 });
    }
}
