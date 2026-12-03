/**
 * Shell-free process execution.
 *
 * Every external binary UDM runs (psql, pg_dump, pg_dumpall, mysql, mysqldump, sqlite3,
 * supabase) is started with spawn(bin, argv, { shell: false }). No request-derived value is
 * ever concatenated into a command string, so shell metacharacters in a connection string,
 * project ref or hostname are inert. Tests in tests/injection.test.ts assert this.
 */
import { spawn } from 'child_process';
import fs from 'fs';

export interface RunOptions {
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    signal?: AbortSignal;
    /** Called for each stdout/stderr chunk as it arrives. */
    onLog?: (chunk: string) => void;
    /** Text piped to stdin (used instead of shell redirection). */
    input?: string;
    /** Keep at most this many characters of combined output (tail). Default 2 MiB. */
    maxBuffer?: number;
    timeoutMs?: number;
}

export interface RunResult {
    code: number;
    stdout: string;
    stderr: string;
    signal?: NodeJS.Signals;
}

export class CommandError extends Error {
    constructor(
        message: string,
        readonly result: RunResult,
        readonly bin: string,
    ) {
        super(message);
        this.name = 'CommandError';
    }
}

/**
 * Run a binary with an argv array. Resolves for any exit code; use runOrThrow when a non-zero
 * exit must abort the caller. The child is killed when the AbortSignal fires.
 */
export function run(bin: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
    const { env, cwd, signal, onLog, input, maxBuffer = 2 * 1024 * 1024, timeoutMs } = options;

    return new Promise<RunResult>((resolve, reject) => {
        if (signal?.aborted) {
            reject(new CommandError('Command aborted before start', { code: -1, stdout: '', stderr: '' }, bin));
            return;
        }

        const child = spawn(bin, args, {
            shell: false,
            env: env ?? process.env,
            cwd,
            stdio: ['pipe', 'pipe', 'pipe'],
        });

        let stdout = '';
        let stderr = '';
        let settled = false;
        let timer: NodeJS.Timeout | undefined;

        const append = (current: string, chunk: string): string => {
            const next = current + chunk;
            return next.length > maxBuffer ? next.slice(next.length - maxBuffer) : next;
        };

        const finish = (result: RunResult) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            resolve(result);
        };

        const fail = (error: Error) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            reject(error);
        };

        const onAbort = () => {
            child.kill('SIGTERM');
            setTimeout(() => child.kill('SIGKILL'), 2000).unref?.();
        };
        signal?.addEventListener('abort', onAbort, { once: true });

        if (timeoutMs && timeoutMs > 0) {
            timer = setTimeout(() => {
                child.kill('SIGTERM');
                setTimeout(() => child.kill('SIGKILL'), 2000).unref?.();
            }, timeoutMs);
        }

        child.stdout?.on('data', (buf: Buffer) => {
            const text = buf.toString();
            stdout = append(stdout, text);
            onLog?.(text);
        });
        child.stderr?.on('data', (buf: Buffer) => {
            const text = buf.toString();
            stderr = append(stderr, text);
            onLog?.(text);
        });
        child.on('error', (err) => fail(err));
        child.on('close', (code, sig) => finish({ code: code ?? -1, stdout, stderr, signal: sig ?? undefined }));

        if (input !== undefined) {
            child.stdin?.end(input);
        } else {
            child.stdin?.end();
        }
    });
}

export async function runOrThrow(bin: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
    const result = await run(bin, args, options);
    if (result.code !== 0) {
        const detail = (result.stderr || result.stdout || '').trim().slice(-2000);
        throw new CommandError(`${bin} exited with code ${result.code}${detail ? `: ${detail}` : ''}`, result, bin);
    }
    return result;
}

/**
 * Run a binary and stream stdout straight into a file. Used for dump tools that write to stdout
 * (mysqldump, sqlite3 .dump) so a multi-hundred-MB dump never has to sit in Node's heap.
 */
export function runToFile(bin: string, args: string[], file: string, options: RunOptions = {}): Promise<RunResult> {
    const { env, cwd, signal, onLog, timeoutMs } = options;
    return new Promise<RunResult>((resolve, reject) => {
        const out = fs.createWriteStream(file, { mode: 0o600 });
        const child = spawn(bin, args, { shell: false, env: env ?? process.env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
        let stderr = '';
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        const finish = (result: RunResult) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            out.end(() => resolve(result));
        };
        const fail = (err: Error) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            out.destroy();
            reject(err);
        };
        const onAbort = () => child.kill('SIGTERM');
        signal?.addEventListener('abort', onAbort, { once: true });
        if (timeoutMs) timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
        child.stdout?.pipe(out);
        child.stderr?.on('data', (buf: Buffer) => {
            const text = buf.toString();
            stderr = (stderr + text).slice(-2 * 1024 * 1024);
            onLog?.(text);
        });
        child.on('error', fail);
        out.on('error', fail);
        child.on('close', (code, sig) => finish({ code: code ?? -1, stdout: '', stderr, signal: sig ?? undefined }));
    });
}

/** Run a binary with a file on stdin (restore path). No shell, no `cat |`. */
export function runWithFileInput(bin: string, args: string[], file: string, options: RunOptions = {}): Promise<RunResult> {
    const { env, cwd, signal, onLog, maxBuffer = 2 * 1024 * 1024, timeoutMs } = options;
    return new Promise<RunResult>((resolve, reject) => {
        const child = spawn(bin, args, { shell: false, env: env ?? process.env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
        const input = fs.createReadStream(file);
        let stdout = '';
        let stderr = '';
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        const append = (cur: string, chunk: string) => (cur + chunk).slice(-maxBuffer);
        const finish = (result: RunResult) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            resolve(result);
        };
        const fail = (err: Error) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            signal?.removeEventListener('abort', onAbort);
            reject(err);
        };
        const onAbort = () => child.kill('SIGTERM');
        signal?.addEventListener('abort', onAbort, { once: true });
        if (timeoutMs) timer = setTimeout(() => child.kill('SIGTERM'), timeoutMs);
        input.on('error', fail);
        input.pipe(child.stdin!);
        child.stdout?.on('data', (b: Buffer) => { const t = b.toString(); stdout = append(stdout, t); onLog?.(t); });
        child.stderr?.on('data', (b: Buffer) => { const t = b.toString(); stderr = append(stderr, t); onLog?.(t); });
        child.on('error', fail);
        child.on('close', (code, sig) => finish({ code: code ?? -1, stdout, stderr, signal: sig ?? undefined }));
    });
}
