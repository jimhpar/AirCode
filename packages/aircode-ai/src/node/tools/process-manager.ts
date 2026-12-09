import { ChildProcess, execFile, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Runs shell commands for the agent.
 *
 *  - Foreground commands stream their latest output line to a progress callback
 *    (shown live in the chat UI) and, on timeout or Stop, kill the WHOLE process
 *    tree — killing only powershell.exe would leave e.g. `npm`'s node running.
 *  - Background commands (dev servers) are tracked in a registry with a bounded
 *    output buffer, so the agent can read their later output or stop them.
 */

/**
 * PowerShell does not run a bare script name from the current folder (`run_server.bat`
 * fails with "The term ... is not recognized"). On Windows, prefix a bare relative script
 * that exists in cwd with `.\` so it runs. Other commands are returned unchanged.
 */
export function fixRelativeScriptCommand(command: string, cwd: string): string {
    if (process.platform !== 'win32') {
        return command;
    }
    const m = /^(\s*)([^\s"'&|;\\/:]+\.(?:bat|cmd|ps1|exe))(?=\s|$)/i.exec(command);
    if (!m) {
        return command;
    }
    const name = m[2];
    if (!fs.existsSync(path.join(cwd, name))) {
        return command;
    }
    return `${m[1]}.\\${name}${command.slice(m[0].length)}`;
}

/** Make PowerShell emit UTF-8 so non-English (e.g. Bengali) output isn't garbled. */
const UTF8_PREFIX =
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; ';

function spawnShell(command: string, cwd: string, env: NodeJS.ProcessEnv): ChildProcess {
    const child =
        process.platform === 'win32'
            ? spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', UTF8_PREFIX + command], {
                  cwd,
                  env,
                  windowsHide: true,
                  stdio: ['ignore', 'pipe', 'pipe'],
              })
            : spawn('/bin/sh', ['-c', command], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    // Decode as UTF-8 at the stream level so multi-byte characters split across chunks stay intact.
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    return child;
}

/** Kill a process and everything it started. Best-effort; never throws. */
export function killProcessTree(child: ChildProcess): Promise<void> {
    return new Promise(resolve => {
        const pid = child.pid;
        if (!pid || child.exitCode !== null) {
            resolve();
            return;
        }
        if (process.platform === 'win32') {
            execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve());
        } else {
            try {
                process.kill(-pid, 'SIGKILL'); // negative pid = the whole process group
            } catch {
                child.kill('SIGKILL');
            }
            resolve();
        }
    });
}

/** Keeps the first `headMax` and the last `tailMax` characters of a stream. */
export class HeadTailBuffer {
    private head = '';
    private tail = '';
    private dropped = 0;

    constructor(private readonly headMax: number, private readonly tailMax: number) {}

    append(text: string): void {
        if (this.head.length < this.headMax) {
            const room = this.headMax - this.head.length;
            this.head += text.slice(0, room);
            text = text.slice(room);
        }
        if (!text) {
            return;
        }
        this.tail += text;
        if (this.tail.length > this.tailMax) {
            const cut = this.tail.length - this.tailMax;
            this.dropped += cut;
            this.tail = this.tail.slice(cut);
        }
    }

    toString(): string {
        return this.dropped > 0 ? `${this.head}\n\n... [${this.dropped} characters omitted] ...\n\n${this.tail}` : this.head + this.tail;
    }
}

export interface ForegroundResult {
    stdout: string;
    stderr: string;
    exitCode: number;
    timedOut: boolean;
    aborted: boolean;
}

export interface ForegroundOptions {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
    /** Called (throttled) with the latest non-empty output line while the command runs. */
    onProgress?: (line: string) => void;
    signal?: AbortSignal;
}

export function runForeground(command: string, opts: ForegroundOptions): Promise<ForegroundResult> {
    return new Promise(resolve => {
        const child = spawnShell(command, opts.cwd, opts.env);
        const out = new HeadTailBuffer(6000, 60000);
        const err = new HeadTailBuffer(4000, 30000);
        let timedOut = false;
        let aborted = false;
        let lastLine = '';
        let lastSent = 0;
        let pendingTimer: NodeJS.Timeout | undefined;

        const sendProgress = () => {
            pendingTimer = undefined;
            lastSent = Date.now();
            if (lastLine && opts.onProgress) {
                opts.onProgress(lastLine);
            }
        };
        const onData = (buf: HeadTailBuffer) => (chunk: string | Buffer) => {
            const text = String(chunk);
            buf.append(text);
            const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
            if (lines.length > 0) {
                lastLine = lines[lines.length - 1];
                const wait = 400 - (Date.now() - lastSent);
                if (wait <= 0) {
                    sendProgress();
                } else if (!pendingTimer) {
                    pendingTimer = setTimeout(sendProgress, wait);
                }
            }
        };
        child.stdout?.on('data', onData(out));
        child.stderr?.on('data', onData(err));

        const timer = setTimeout(() => {
            timedOut = true;
            void killProcessTree(child);
        }, opts.timeoutMs);
        const onAbort = () => {
            aborted = true;
            void killProcessTree(child);
        };
        opts.signal?.addEventListener('abort', onAbort, { once: true });

        let finished = false;
        const finish = (code: number | null, spawnError?: Error) => {
            if (finished) {
                return;
            }
            finished = true;
            clearTimeout(timer);
            if (pendingTimer) {
                clearTimeout(pendingTimer);
            }
            opts.signal?.removeEventListener('abort', onAbort);
            if (spawnError) {
                err.append(spawnError.message);
            }
            resolve({
                stdout: out.toString(),
                stderr: err.toString(),
                exitCode: code ?? (spawnError ? 127 : 1),
                timedOut,
                aborted,
            });
        };
        child.on('error', e => finish(null, e));
        child.on('close', code => finish(code));
    });
}

// ---------------------------------------------------------------- background

export interface ManagedProcess {
    id: string;
    command: string;
    cwd: string;
    pid?: number;
    startedAt: number;
    exitCode: number | null;
    exited: boolean;
    child: ChildProcess;
    /** Full recent output (bounded). */
    log: HeadTailBuffer;
    /** Output received since the agent last read it (bounded). */
    unread: HeadTailBuffer;
}

const processes = new Map<string, ManagedProcess>();
let nextId = 1;

/** Start a long-running command and return once it looks ready (URL printed), exits, or 6s pass. */
export function startBackground(
    command: string,
    cwd: string,
    env: NodeJS.ProcessEnv
): Promise<{ proc: ManagedProcess; initialOutput: string }> {
    const child = spawnShell(command, cwd, env);
    const proc: ManagedProcess = {
        id: `p${nextId++}`,
        command,
        cwd,
        pid: child.pid,
        startedAt: Date.now(),
        exitCode: null,
        exited: false,
        child,
        log: new HeadTailBuffer(4000, 200_000),
        unread: new HeadTailBuffer(2000, 60_000),
    };
    processes.set(proc.id, proc);

    let initial = '';
    return new Promise(resolve => {
        let settled = false;
        const settle = () => {
            if (!settled) {
                settled = true;
                // what the agent sees now counts as read
                proc.unread = new HeadTailBuffer(2000, 60_000);
                resolve({ proc, initialOutput: initial });
            }
        };
        const onData = (chunk: string | Buffer) => {
            const text = String(chunk);
            proc.log.append(text);
            proc.unread.append(text);
            if (!settled) {
                initial += text;
                if (/https?:\/\/[^\s]+/i.test(initial)) {
                    setTimeout(settle, 800);
                }
            }
        };
        child.stdout?.on('data', onData);
        child.stderr?.on('data', onData);
        child.on('error', e => {
            initial += `\n${e.message}`;
            proc.exited = true;
            proc.exitCode = 127;
            settle();
        });
        child.on('close', code => {
            proc.exited = true;
            proc.exitCode = code ?? 1;
            settle();
        });
        setTimeout(settle, 6000);
    });
}

export function getProcess(id: string): ManagedProcess | undefined {
    return processes.get(id);
}

export function listProcesses(): ManagedProcess[] {
    return Array.from(processes.values());
}

export function describeProcess(p: ManagedProcess): string {
    const state = p.exited ? `exited (code ${p.exitCode})` : 'running';
    const age = Math.round((Date.now() - p.startedAt) / 1000);
    return `${p.id}  [${state}]  pid ${p.pid ?? '?'}  ${age}s  ${p.command.slice(0, 80)}`;
}

/** Return output since the last read (or the recent log), marking it as read. */
export function readProcessOutput(p: ManagedProcess, onlyNew: boolean): string {
    const text = onlyNew ? p.unread.toString() : p.log.toString();
    p.unread = new HeadTailBuffer(2000, 60_000);
    return text;
}

export async function killManagedProcess(p: ManagedProcess): Promise<void> {
    await killProcessTree(p.child);
}

/** Kill every background process (called when the backend shuts down). */
export async function killAllManagedProcesses(): Promise<void> {
    await Promise.all(listProcesses().map(p => (p.exited ? Promise.resolve() : killProcessTree(p.child))));
}
