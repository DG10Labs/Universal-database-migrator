import { NextResponse } from 'next/server';
import { binaryVersion, BinaryName } from '@/lib/utils/binaries';

const BINARIES: BinaryName[] = ['psql', 'pg_dump', 'pg_dumpall', 'mysql', 'mysqldump', 'sqlite3', 'supabase'];

export async function GET() {
    try {
        const entries = await Promise.all(
            BINARIES.map(async (name) => {
                const version = await binaryVersion(name);
                return [name, version] as const;
            }),
        );

        // `dependencies` keeps the boolean shape the UI already consumes; `versions` is additive.
        const dependencies: Record<string, boolean> = {};
        const versions: Record<string, string | null> = {};
        for (const [name, version] of entries) {
            dependencies[name] = version !== null;
            versions[name] = version;
        }

        return NextResponse.json({ ready: true, dependencies, versions });
    } catch (error) {
        console.error('[deps-check] error:', error);
        return NextResponse.json({ ready: false, error: 'Failed to verify system dependencies' }, { status: 500 });
    }
}
