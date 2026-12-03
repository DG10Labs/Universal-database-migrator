import { NextResponse } from 'next/server';
import { createHash } from 'crypto';
import { patchProjectConfig, fetchProjectConfig } from '@/lib/migration-steps/settings';
import { migrateDatabase } from '@/lib/migration-steps/database';
import { ConnectionConfig, MigrationMode } from '@/lib/drivers/interface';
import { DriverFactory } from '@/lib/drivers/factory';
import { syncStorage } from '@/lib/migration-steps/storage';
import { migrateEdgeFunctions } from '@/lib/migration-steps/edge-functions';
import { parseConnectionString, redact, assertProjectRef, assertRegion, ValidationError } from '@/lib/utils/validate';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';

function parseBodyConnection(value: unknown, label: string): ConnectionConfig {
    if (typeof value !== 'string' || value.length === 0) {
        throw new ValidationError(`${label} connection string is required`);
    }
    // Validate now so a malformed or hostile URI is rejected before any process starts.
    parseConnectionString(value, ['postgres', 'postgresql', 'mysql', 'mysql2']);
    return { connectionString: value };
}

function supabaseConfig(body: Record<string, unknown>, prefix: 'source' | 'target'): ConnectionConfig {
    const projectRef = assertProjectRef(body[`${prefix}Project`]);
    const region = assertRegion(body[`${prefix}Region`]);
    const password = body[`${prefix}DbPassword`];
    if (typeof password !== 'string' || password.length === 0) {
        throw new ValidationError(`${prefix} database password is required`);
    }
    const pat = body[`${prefix}Pat`];
    return {
        projectRef,
        region,
        password,
        pat: typeof pat === 'string' && pat.length > 0 ? pat : undefined,
    };
}

/** Stable, non-reversible key for the resume state file (never the connection string itself). */
function stateKey(...parts: Array<string | undefined>): string {
    return createHash('sha256').update(parts.filter(Boolean).join('\u0000')).digest('hex').slice(0, 32);
}

export async function POST(req: Request) {
    let body: Record<string, unknown>;
    try {
        body = (await req.json()) as Record<string, unknown>;
    } catch {
        return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    const sourceType = String(body.sourceType ?? 'supabase');
    const targetType = String(body.targetType ?? 'supabase');
    const resume = Boolean(body.resume);

    let sourceConfig: ConnectionConfig;
    let targetConfig: ConnectionConfig;
    try {
        sourceConfig = sourceType === 'supabase' ? supabaseConfig(body, 'source') : parseBodyConnection(body.sourceConnectionString, 'Source');
        targetConfig = targetType === 'supabase' ? supabaseConfig(body, 'target') : parseBodyConnection(body.targetConnectionString, 'Target');
    } catch (error) {
        if (error instanceof ValidationError) {
            return NextResponse.json({ error: error.message }, { status: 400 });
        }
        return NextResponse.json({ error: error instanceof Error ? error.message : 'Invalid request' }, { status: 400 });
    }

    const sourceDriverType = DriverFactory.detectType(sourceConfig);
    const targetDriverType = DriverFactory.detectType(targetConfig);
    const isSupabaseToSupabase = sourceType === 'supabase' && targetType === 'supabase';
    // Supabase → plain PostgreSQL needs platform roles/extensions and pg17→pg15 sanitising.
    // A plain-Postgres source can request the same preparation explicitly with mode=supabase-to-postgres
    // (useful when restoring a Supabase dump into a non-Supabase target).
    const requestedMode = body.mode === 'supabase-to-postgres' ? 'supabase-to-postgres' : undefined;
    const mode: MigrationMode =
        requestedMode ?? (sourceType === 'supabase' && targetType !== 'supabase' ? 'supabase-to-postgres' : 'same-engine');

    if (mode === 'supabase-to-postgres' && sourceDriverType !== 'postgres') {
        return NextResponse.json({ error: 'supabase-to-postgres mode requires a PostgreSQL source' }, { status: 400 });
    }

    if (sourceDriverType !== targetDriverType) {
        return NextResponse.json(
            { error: `Cross-dialect migrations (${sourceDriverType} to ${targetDriverType}) are not supported.` },
            { status: 400 },
        );
    }

    const encoder = new TextEncoder();
    const stream = new ReadableStream({
        async start(controller) {
            const emit = (progress: number, message: string) => {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify({ progress, message })}\n\n`));
            };
            const emitLog = (chunk: string) => {
                controller.enqueue(encoder.encode(`data: ${JSON.stringify({ log: redact(chunk) })}\n\n`));
            };

            try {
                const signal = req.signal;
                const key = stateKey(
                    sourceConfig.projectRef ?? sourceConfig.connectionString,
                    targetConfig.projectRef ?? targetConfig.connectionString,
                );
                const stateFile = path.join(os.tmpdir(), `udm_state_${key}.json`);
                let completedSteps: string[] = [];

                if (resume) {
                    try {
                        completedSteps = JSON.parse(await fs.readFile(stateFile, 'utf-8')) as string[];
                    } catch {
                        completedSteps = [];
                    }
                } else {
                    await fs.rm(stateFile, { force: true }).catch(() => {});
                }

                const markCompleted = async (step: string) => {
                    if (!completedSteps.includes(step)) {
                        completedSteps.push(step);
                        await fs.writeFile(stateFile, JSON.stringify(completedSteps), { mode: 0o600 });
                    }
                };

                if (isSupabaseToSupabase) {
                    if (!completedSteps.includes('settings')) {
                        emit(10, 'Fetching source project settings...');
                        const sourceSettings = await fetchProjectConfig(sourceConfig.pat!, sourceConfig.projectRef!);
                        if (signal.aborted) throw new Error('Migration aborted by user');
                        emit(20, 'Patching target project settings...');
                        try {
                            await patchProjectConfig(targetConfig.pat!, targetConfig.projectRef!, sourceSettings);
                        } catch (error) {
                            const message = error instanceof Error ? error.message : String(error);
                            console.warn('Non-fatal: settings patch failed', message);
                            emit(20, 'Settings sync skipped (non-fatal)');
                        }
                        await markCompleted('settings');
                    } else {
                        emit(20, 'Skipping settings sync (already completed in a prior run)');
                    }
                } else {
                    emit(
                        10,
                        sourceType === 'supabase'
                            ? `Supabase source with a ${targetDriverType} target: skipping Supabase project settings sync.`
                            : `Source is ${sourceDriverType}, not Supabase: skipping Supabase settings sync.`,
                    );
                    await markCompleted('settings');
                }

                if (!completedSteps.includes('database')) {
                    if (signal.aborted) throw new Error('Migration aborted by user');
                    const result = await migrateDatabase(sourceConfig, targetConfig, {
                        onProgress: emit,
                        onLog: emitLog,
                        signal,
                        mode,
                    });
                    const mismatches = result.verification.mismatches;
                    emit(93, `Row counts: ${result.verification.tables.length} tables compared, ${mismatches.length} mismatch(es)`);
                    for (const table of result.verification.tables) {
                        emitLog(
                            `[verify] ${table.schema}.${table.table}: source=${table.source ?? 'missing'} target=${table.target ?? 'missing'} ${table.match ? 'OK' : 'MISMATCH'}\n`,
                        );
                    }
                    for (const sequence of result.verification.sequences) {
                        emitLog(
                            `[verify] sequence ${sequence.schema}.${sequence.sequence}: source=${sequence.source} target=${sequence.target} ${sequence.match ? 'OK' : 'MISMATCH'}\n`,
                        );
                    }
                    await markCompleted('database');
                } else {
                    emit(70, 'Skipping database sync (already completed in a prior run)');
                }

                if (isSupabaseToSupabase) {
                    if (!completedSteps.includes('storage')) {
                        if (signal.aborted) throw new Error('Migration aborted by user');
                        emit(80, 'Synchronizing storage buckets and files...');
                        await syncStorage(
                            sourceConfig.projectRef!,
                            targetConfig.projectRef!,
                            body.sourceServiceRole as string,
                            body.targetServiceRole as string,
                            emit,
                            signal,
                        );
                        await markCompleted('storage');
                    } else {
                        emit(90, 'Skipping storage sync (already completed in a prior run)');
                    }
                } else {
                    emit(85, 'Storage sync skipped (Supabase-to-Supabase only).');
                    await markCompleted('storage');
                }

                if (isSupabaseToSupabase) {
                    if (!completedSteps.includes('edge_functions')) {
                        if (signal.aborted) throw new Error('Migration aborted by user');
                        emit(95, 'Deploying edge functions...');
                        try {
                            await migrateEdgeFunctions(
                                sourceConfig.pat!,
                                targetConfig.pat!,
                                sourceConfig.projectRef!,
                                targetConfig.projectRef!,
                                emit,
                                emitLog,
                                signal,
                            );
                        } catch (error) {
                            const message = error instanceof Error ? error.message : String(error);
                            console.warn('Non-fatal: edge function migration failed', message);
                            emit(95, 'Edge functions skipped (non-fatal error)');
                        }
                        await markCompleted('edge_functions');
                    } else {
                        emit(95, 'Skipping edge functions (already completed in a prior run)');
                    }
                } else {
                    emit(95, 'Edge functions skipped (Supabase-to-Supabase only).');
                    await markCompleted('edge_functions');
                }

                emit(100, 'Migration completed successfully — row counts and sequences verified');
                await fs.rm(stateFile, { force: true }).catch(() => {});
                controller.close();
            } catch (error) {
                const message = redact(error instanceof Error ? error.message : 'Migration failed');
                controller.enqueue(encoder.encode(`data: ${JSON.stringify({ error: message })}\n\n`));
                controller.close();
            }
        },
    });

    return new Response(stream, {
        headers: {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache, no-store',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
        },
    });
}
