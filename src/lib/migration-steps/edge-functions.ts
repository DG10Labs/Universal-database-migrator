import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { getBinaryPath } from '@/lib/utils/binaries';
import { run } from '@/lib/utils/shell';
import { assertProjectRef } from '@/lib/utils/validate';

const FUNCTION_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export async function migrateEdgeFunctions(
    sourcePat: string,
    targetPat: string,
    sourceProjectRef: string,
    targetProjectRef: string,
    onProgress: (progress: number, message: string) => void,
    onLog: (data: string) => void,
    signal?: AbortSignal,
): Promise<void> {
    const sourceRef = assertProjectRef(sourceProjectRef);
    const targetRef = assertProjectRef(targetProjectRef);
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'udm-functions-'));
    await fs.chmod(tempDir, 0o700);

    try {
        const supabasePath = await getBinaryPath('supabase');

        const version = await run(supabasePath, ['--version'], { timeoutMs: 30_000 });
        if (version.code !== 0) {
            throw new Error('Supabase CLI not available — install it to migrate edge functions.');
        }

        const sourceEnv = { ...process.env, SUPABASE_ACCESS_TOKEN: sourcePat };
        const targetEnv = { ...process.env, SUPABASE_ACCESS_TOKEN: targetPat };

        if (signal?.aborted) throw new Error('Edge functions migration aborted');
        onProgress(92, 'Fetching edge function list from source...');
        const response = await fetch(`https://api.supabase.com/v1/projects/${sourceRef}/functions`, {
            headers: { Authorization: `Bearer ${sourcePat}` },
            signal: signal ?? undefined,
        });
        if (!response.ok) {
            throw new Error(`Failed to fetch edge functions: ${response.status} ${await response.text()}`);
        }
        const functions = (await response.json()) as Array<{ slug?: string; name?: string }>;
        if (!Array.isArray(functions) || functions.length === 0) {
            onProgress(98, 'No edge functions found — skipping.');
            return;
        }

        onProgress(93, `Found ${functions.length} function(s). Initializing local workspace...`);
        const init = await run(supabasePath, ['init'], { cwd: tempDir, env: sourceEnv, signal, onLog });
        if (init.code !== 0) {
            throw new Error(`supabase init failed: ${init.stderr.slice(-500)}`);
        }

        let downloaded = 0;
        for (const fn of functions) {
            const slug = fn.slug ?? fn.name ?? '';
            if (!FUNCTION_SLUG_RE.test(slug)) {
                onLog(`[edge] skipping invalid function slug: ${slug}\n`);
                continue;
            }
            if (signal?.aborted) throw new Error('Edge functions migration aborted');
            onProgress(94 + Math.floor((downloaded / functions.length) * 3), `Downloading function: ${slug}...`);
            const result = await run(supabasePath, ['functions', 'download', slug, '--project-ref', sourceRef], {
                cwd: tempDir,
                env: sourceEnv,
                signal,
                onLog,
            });
            if (result.code === 0) downloaded += 1;
            else console.warn(`Failed to download function ${slug}: ${result.stderr.slice(-300)}`);
        }

        if (downloaded === 0) {
            onProgress(98, 'No functions could be downloaded — skipping deploy.');
            return;
        }

        if (signal?.aborted) throw new Error('Edge functions migration aborted');
        onProgress(97, 'Deploying edge functions to target...');
        const deploy = await run(supabasePath, ['functions', 'deploy', '--project-ref', targetRef], {
            cwd: tempDir,
            env: targetEnv,
            signal,
            onLog,
        });
        if (deploy.code !== 0) {
            throw new Error(`supabase functions deploy failed: ${deploy.stderr.slice(-800)}`);
        }
        onProgress(99, 'Edge functions deployed.');
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Edge function migration failed: ${message}`);
    } finally {
        await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
}
