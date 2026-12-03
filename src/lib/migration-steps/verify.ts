import { IDatabaseDriver, ConnectionConfig } from '@/lib/drivers/interface';
import { SUPABASE_INTERNAL_SCHEMAS } from '@/lib/drivers/postgres';

export interface TableComparison {
    schema: string;
    table: string;
    source: number | null;
    target: number | null;
    match: boolean;
}

export interface SequenceComparison {
    schema: string;
    sequence: string;
    source: string;
    target: string;
    match: boolean;
}

export interface VerifyReport {
    ok: boolean;
    schemas: string[];
    tables: TableComparison[];
    sequences: SequenceComparison[];
    mismatches: string[];
    skippedReason?: string;
}

const SYSTEM_SCHEMAS = ['pg_catalog', 'information_schema', 'pg_toast'];

export function sqlArray(values: string[]): string {
    return `ARRAY[${values.map((v) => `'${v.replace(/'/g, "''")}'`).join(', ')}]::text[]`;
}

/**
 * Compare row counts and sequence positions for every table in the migrated schemas.
 *
 * This is the check the old implementation never had: without it a restore that silently
 * dropped statements (psql exits 0 on SQL errors unless ON_ERROR_STOP is set) still reported
 * "Migration Completed Successfully". A mismatch now fails the migration and names the tables.
 */
export async function verifyMigration(
    source: IDatabaseDriver,
    target: IDatabaseDriver,
    sourceConfig: ConnectionConfig,
    targetConfig: ConnectionConfig,
    options: { signal?: AbortSignal; onProgress?: (p: number, message: string) => void; onLog?: (line: string) => void } = {},
): Promise<VerifyReport> {
    const { signal, onProgress, onLog } = options;

    const schemaRows = await source.query(
        sourceConfig,
        `SELECT nspname FROM pg_namespace
         WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema'
           AND nspname <> ALL (${sqlArray([...SYSTEM_SCHEMAS, ...SUPABASE_INTERNAL_SCHEMAS])})
         ORDER BY 1`,
        { signal },
    );
    const schemas = schemaRows.split('\n').map((s) => s.trim()).filter(Boolean);

    if (schemas.length === 0) {
        return { ok: true, schemas: [], tables: [], sequences: [], mismatches: [], skippedReason: 'no application schemas found' };
    }

    onProgress?.(88, `Verifying row counts across ${schemas.length} schema(s)...`);

    const tableSql = (schemaArray: string) => `
        SELECT n.nspname, c.relname,
               (xpath('/row/cnt/text()',
                      query_to_xml(format('SELECT count(*) AS cnt FROM %I.%I', n.nspname, c.relname), false, true, '')))[1]::text::bigint
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind IN ('r', 'p') AND n.nspname = ANY (${schemaArray})
        ORDER BY 1, 2`;

    const [sourceTablesRaw, targetTablesRaw] = await Promise.all([
        source.query(sourceConfig, tableSql(sqlArray(schemas)), { signal }),
        target.query(targetConfig, tableSql(sqlArray(schemas)), { signal }),
    ]);

    const parseCounts = (raw: string) => {
        const map = new Map<string, number>();
        for (const line of raw.split('\n')) {
            if (!line.trim()) continue;
            const [schema, table, count] = line.split('\t');
            map.set(`${schema}.${table}`, Number.parseInt(count ?? '0', 10));
        }
        return map;
    };

    const sourceCounts = parseCounts(sourceTablesRaw);
    const targetCounts = parseCounts(targetTablesRaw);
    const allTables = Array.from(new Set([...sourceCounts.keys(), ...targetCounts.keys()])).sort();

    const tables: TableComparison[] = allTables.map((key) => {
        const [schema, ...rest] = key.split('.');
        const table = rest.join('.');
        const sourceCount = sourceCounts.has(key) ? (sourceCounts.get(key) as number) : null;
        const targetCount = targetCounts.has(key) ? (targetCounts.get(key) as number) : null;
        return { schema, table, source: sourceCount, target: targetCount, match: sourceCount === targetCount };
    });

    const seqSql = (schemaArray: string) => `
        SELECT schemaname, sequencename, COALESCE(last_value, 0)::text
        FROM pg_sequences WHERE schemaname = ANY (${schemaArray}) ORDER BY 1, 2`;

    const [sourceSeqRaw, targetSeqRaw] = await Promise.all([
        source.query(sourceConfig, seqSql(sqlArray(schemas)), { signal }),
        target.query(targetConfig, seqSql(sqlArray(schemas)), { signal }),
    ]);

    const parseSequences = (raw: string) => {
        const map = new Map<string, string>();
        for (const line of raw.split('\n')) {
            if (!line.trim()) continue;
            const [schema, sequence, value] = line.split('\t');
            map.set(`${schema}.${sequence}`, value ?? '0');
        }
        return map;
    };
    const sourceSeqs = parseSequences(sourceSeqRaw);
    const targetSeqs = parseSequences(targetSeqRaw);
    const allSeqs = Array.from(new Set([...sourceSeqs.keys(), ...targetSeqs.keys()])).sort();

    const sequences: SequenceComparison[] = allSeqs.map((key) => {
        const [schema, ...rest] = key.split('.');
        const sequence = rest.join('.');
        const sourceValue = sourceSeqs.get(key) ?? 'missing';
        const targetValue = targetSeqs.get(key) ?? 'missing';
        return { schema, sequence, source: sourceValue, target: targetValue, match: sourceValue === targetValue };
    });

    const mismatches = [
        ...tables.filter((t) => !t.match).map((t) => `${t.schema}.${t.table}: source=${t.source ?? 'missing'} target=${t.target ?? 'missing'}`),
        ...sequences.filter((s) => !s.match).map((s) => `sequence ${s.schema}.${s.sequence}: source=${s.source} target=${s.target}`),
    ];

    for (const line of mismatches) onLog?.(`[verify] MISMATCH ${line}\n`);
    onProgress?.(92, `Verification: ${tables.length} tables, ${sequences.length} sequences, ${mismatches.length} mismatch(es)`);

    return { ok: mismatches.length === 0, schemas, tables, sequences, mismatches };
}
