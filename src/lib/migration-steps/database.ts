import { DriverFactory, DriverType } from '@/lib/drivers/factory';
import { ConnectionConfig, MigrationOptions } from '@/lib/drivers/interface';
import { verifyMigration, VerifyReport } from './verify';

export interface DatabaseMigrationResult {
    verification: VerifyReport;
}

export async function migrateDatabase(
    sourceConfig: ConnectionConfig,
    targetConfig: ConnectionConfig,
    options: MigrationOptions,
): Promise<DatabaseMigrationResult> {
    const { onProgress, onLog, signal, mode = 'same-engine' } = options;

    onProgress(5, 'Initializing migration engine...');

    const sourceDriverType = DriverFactory.detectType(sourceConfig);
    const targetDriverType = DriverFactory.detectType(targetConfig);

    const sourceDriver = DriverFactory.getDriver(sourceDriverType);
    const targetDriver = DriverFactory.getDriver(targetDriverType);

    onProgress(10, `Connecting to source (${sourceDriverType})...`);
    const sourceStatus = await sourceDriver.testConnection(sourceConfig);
    if (!sourceStatus.success) throw new Error(`Source connection failed: ${sourceStatus.message}`);

    onProgress(15, `Connecting to target (${targetDriverType})...`);
    const targetStatus = await targetDriver.testConnection(targetConfig);
    if (!targetStatus.success) throw new Error(`Target connection failed: ${targetStatus.message}`);

    if (sourceDriverType !== targetDriverType) {
        throw new Error(`Cross-dialect migrations (${sourceDriverType} to ${targetDriverType}) are not supported.`);
    }

    let artifacts;
    try {
        onProgress(20, 'Extracting data from source...');
        artifacts = await sourceDriver.dump(sourceConfig, options);

        if (mode === 'supabase-to-postgres' && targetDriver.prepareTarget) {
            await targetDriver.prepareTarget(targetConfig, artifacts, options);
        }

        onProgress(80, 'Restoring data to target...');
        await targetDriver.restore(targetConfig, artifacts, options);

        onProgress(86, 'Verifying target against source...');
        const verification = await verifyMigration(sourceDriver, targetDriver, sourceConfig, targetConfig, {
            signal,
            onProgress,
            onLog,
        });

        if (!verification.ok) {
            throw new Error(
                `Migration verification FAILED — ${verification.mismatches.length} mismatch(es):\n` +
                    verification.mismatches.slice(0, 20).join('\n'),
            );
        }

        onProgress(100, 'Database migration successful (row counts and sequences verified)');
        return { verification };
    } catch (error) {
        console.error('Migration engine error:', error);
        throw error;
    } finally {
        if (artifacts) {
            await sourceDriver.cleanup(artifacts);
        }
    }
}

export type { DriverType };
