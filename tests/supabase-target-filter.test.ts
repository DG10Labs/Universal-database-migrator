import { describe, expect, it } from 'vitest';
import { extensionsToPrepare, filterSupabaseOnlyObjects } from '@/lib/drivers/postgres';

const schema = [
    '-- PostgreSQL database dump',
    'DROP EXTENSION IF EXISTS "uuid-ossp";',
    'DROP EXTENSION IF EXISTS pg_net;',
    'CREATE SCHEMA auth;',
    'CREATE EXTENSION IF NOT EXISTS pg_net WITH SCHEMA extensions;',
    "COMMENT ON EXTENSION pg_net IS 'Async HTTP';",
    'CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;',
    'CREATE EXTENSION IF NOT EXISTS supabase_vault WITH SCHEMA vault;',
    'CREATE TABLE public.notifications (id uuid);',
    'CREATE TRIGGER email_dispatch AFTER INSERT ON public.notifications FOR EACH ROW EXECUTE FUNCTION supabase_functions.http_request(\'https://x\', \'POST\', \'{}\', \'5000\');',
    'CREATE TRIGGER touch_updated_at BEFORE UPDATE ON public.notifications FOR EACH ROW EXECUTE FUNCTION public.handle_update_timestamp();',
    'CREATE TRIGGER storage_bucket_guard BEFORE INSERT ON storage.buckets FOR EACH ROW EXECUTE FUNCTION storage.enforce_bucket_name_length();',
].join('\n');

const targetExtensions = ['pgcrypto', 'pg_stat_statements', 'uuid-ossp', 'plpgsql'];

describe('filterSupabaseOnlyObjects (Supabase dump → plain PostgreSQL)', () => {
    it('removes CREATE/COMMENT/DROP for extensions the target cannot install', () => {
        const { sql, skippedExtensions } = filterSupabaseOnlyObjects(schema, targetExtensions);

        expect(sql).not.toContain('CREATE EXTENSION IF NOT EXISTS pg_net');
        expect(sql).not.toContain('COMMENT ON EXTENSION pg_net');
        expect(sql).not.toContain('DROP EXTENSION IF EXISTS pg_net;');
        expect(sql).not.toContain('supabase_vault');
        expect(skippedExtensions).toEqual(['pg_net', 'supabase_vault']);
    });

    it('keeps extensions the target offers, including quoted names', () => {
        const { sql } = filterSupabaseOnlyObjects(schema, targetExtensions);

        expect(sql).toContain('CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA extensions;');
        expect(sql).toContain('DROP EXTENSION IF EXISTS "uuid-ossp";');
    });

    it('drops only triggers whose function lives in an excluded platform schema', () => {
        const { sql, skippedTriggers } = filterSupabaseOnlyObjects(schema, targetExtensions);

        expect(sql).not.toContain('supabase_functions.http_request');
        expect(skippedTriggers).toHaveLength(1);
        expect(skippedTriggers[0]).toContain('email_dispatch');
        // Application and storage triggers must survive untouched.
        expect(sql).toContain('EXECUTE FUNCTION public.handle_update_timestamp()');
        expect(sql).toContain('EXECUTE FUNCTION storage.enforce_bucket_name_length()');
    });

    it('is a no-op when every extension is available and no trigger is platform-bound', () => {
        const clean = 'CREATE TABLE public.t (id int);\nCREATE EXTENSION IF NOT EXISTS pgcrypto;';
        const result = filterSupabaseOnlyObjects(clean, ['pgcrypto']);

        expect(result.sql).toBe(clean);
        expect(result.skippedExtensions).toEqual([]);
        expect(result.skippedTriggers).toEqual([]);
    });

    it('matches extension names case-insensitively and reports each once', () => {
        const repeated = [
            'CREATE EXTENSION IF NOT EXISTS PG_NET WITH SCHEMA extensions;',
            'COMMENT ON EXTENSION pg_net IS \'x\';',
            'DROP EXTENSION IF EXISTS pg_net;',
        ].join('\n');
        const { sql, skippedExtensions } = filterSupabaseOnlyObjects(repeated, ['pgcrypto']);

        expect(sql.trim()).toBe('');
        expect(skippedExtensions).toEqual(['pg_net']);
    });
});

describe('extensionsToPrepare (prepareTarget must not add extensions the source lacks)', () => {
    it('prepares exactly the source extensions it knows how to prepare', () => {
        expect(extensionsToPrepare(['uuid-ossp', 'pgcrypto', 'pg_stat_statements', 'plpgsql'])).toEqual([
            'uuid-ossp',
            'pgcrypto',
        ]);
    });

    it('never creates pgvector for a source that does not have it', () => {
        // The regression: an extra extension in `extensions` has no DROP in the dump, so
        // pg_dump's `DROP SCHEMA IF EXISTS extensions` fails and the restore aborts.
        expect(extensionsToPrepare(['uuid-ossp', 'pgcrypto'])).not.toContain('vector');
    });

    it('prepares pgvector when the source really has it', () => {
        expect(extensionsToPrepare(['uuid-ossp', 'pgcrypto', 'vector'])).toEqual(['uuid-ossp', 'pgcrypto', 'vector']);
    });

    it('falls back to the historical Supabase pair when the source inventory is unknown', () => {
        expect(extensionsToPrepare(undefined)).toEqual(['uuid-ossp', 'pgcrypto']);
    });

    it('prepares nothing when the source has no preparable extension', () => {
        expect(extensionsToPrepare(['pg_net', 'pg_graphql'])).toEqual([]);
    });
});
