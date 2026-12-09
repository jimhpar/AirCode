import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { ApprovalRequest } from '../../common/aircode-protocol';
import { ToolDefinition } from '../ai/provider';
import {
    describeProcess,
    fixRelativeScriptCommand,
    getProcess,
    killManagedProcess,
    listProcesses,
    readProcessOutput,
    runForeground,
    startBackground,
} from './process-manager';

const execFileAsync = promisify(execFile);

/** Path of the ripgrep binary Theia ships via @vscode/ripgrep, or '' if not installed. */
function bundledRipgrepPath(): string {
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const rgPath: unknown = require('@vscode/ripgrep').rgPath;
        if (typeof rgPath === 'string' && fs.existsSync(rgPath)) {
            return rgPath;
        }
    } catch {
        // not installed
    }
    return '';
}

/** Convert a simple glob ("*.ts", "src/**\/*.tsx") into a RegExp over forward-slash paths. */
function globToRegExp(glob: string): RegExp {
    let re = '';
    for (let i = 0; i < glob.length; i++) {
        const c = glob[i];
        if (c === '*') {
            if (glob[i + 1] === '*') {
                re += '.*';
                i++;
                if (glob[i + 1] === '/') {
                    i++;
                }
            } else {
                re += '[^/]*';
            }
        } else if (c === '?') {
            re += '[^/]';
        } else {
            re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
        }
    }
    // A glob without a slash matches the file name anywhere in the tree (like ripgrep -g).
    return glob.includes('/') ? new RegExp(`^${re}$`) : new RegExp(`(^|/)${re}$`);
}

/**
 * Try to run a ripgrep search. Returns null if ripgrep is not available so the
 * caller can fall back to the built-in walk. ripgrep is bundled with VS Code /
 * Theia (@vscode/ripgrep) and is dramatically faster than reading every file.
 */
/**
 * Run ripgrep with the given arguments. Returns its stdout ('' when it found
 * nothing), or null when ripgrep is unavailable or failed, so callers can fall back.
 */
async function execRipgrep(args: string[], cwd: string): Promise<string | null> {
    const candidates = [bundledRipgrepPath(), process.env.VSCODE_RIPGREP_PATH || '', 'rg'].filter(Boolean);
    for (const bin of candidates) {
        try {
            // Run inside the search directory: ripgrep matches -g globs that contain "/" relative to it.
            const { stdout } = await execFileAsync(bin, args, {
                cwd,
                timeout: 15000,
                maxBuffer: 1024 * 1024 * 8,
                windowsHide: true,
            });
            return stdout;
        } catch (err) {
            const e = err as { code?: string | number; stdout?: string };
            // ripgrep exits 1 when there are simply no matches — that's a valid empty result.
            if (e && e.code === 1 && typeof e.stdout === 'string') {
                return e.stdout;
            }
            if (e && (e.code === 'ENOENT' || e.code === 127)) {
                continue; // this binary path isn't it — try the next candidate
            }
            return null; // other errors (e.g. bad regex): let the caller fall back
        }
    }
    return null;
}

async function tryRipgrep(
    query: string,
    startDir: string,
    workspaceRoot: string,
    isRegex: boolean,
    glob?: string
): Promise<string[] | null> {
    const baseArgs = [
        '--line-number',
        '--no-heading',
        '--color', 'never',
        '--max-count', '5',
        '--max-filesize', '512K',
        '-g', '!node_modules',
        '-g', '!.git',
    ];
    if (!isRegex) {
        baseArgs.push('--fixed-strings');
    }
    if (glob) {
        baseArgs.push('-g', glob);
    }
    baseArgs.push('-e', query, '.');
    const stdout = await execRipgrep(baseArgs, startDir);
    return stdout === null ? null : formatRipgrep(stdout, startDir, workspaceRoot);
}

const MAX_FOUND_FILES = 300;

/** List files matching a glob (ripgrep --files, which respects .gitignore; built-in walk as fallback). */
async function findFiles(pattern: string, startDir: string, workspaceRoot: string): Promise<{ files: string[]; truncated: boolean }> {
    const glob = pattern.replace(/\\/g, '/');
    const rel = (full: string) => (workspaceRoot ? path.relative(workspaceRoot, full) : full).replace(/\\/g, '/');

    const stdout = await execRipgrep(['--files', '--color', 'never', '-g', '!node_modules', '-g', '!.git', '-g', glob, '.'], startDir);
    let files: string[];
    if (stdout !== null) {
        files = stdout.split(/\r?\n/).filter(Boolean).map(f => rel(path.resolve(startDir, f)));
    } else {
        const re = globToRegExp(glob);
        files = [];
        const walk = async (dir: string, depth: number): Promise<void> => {
            if (depth > 12 || files.length > MAX_FOUND_FILES) {
                return;
            }
            const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
            for (const entry of entries) {
                if (entry.name === 'node_modules' || entry.name === '.git') {
                    continue;
                }
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    await walk(full, depth + 1);
                } else if (entry.isFile() && re.test(path.relative(startDir, full).replace(/\\/g, '/'))) {
                    files.push(rel(full));
                }
            }
        };
        await walk(startDir, 0);
    }
    files.sort();
    return { files: files.slice(0, MAX_FOUND_FILES), truncated: files.length > MAX_FOUND_FILES };
}

/** Read a line range of a text file with line numbers; says when more lines exist. */
async function readFileSlice(full: string, displayPath: string, startLine?: number, endLine?: number, defaultSpan = 300): Promise<string> {
    const raw = await fs.promises.readFile(full, 'utf-8');
    if (raw.includes('\u0000')) {
        return `(${displayPath} looks like a binary file — not shown)`;
    }
    const lines = raw.split(/\r?\n/);
    const total = lines.length;
    const start = Math.min(Math.max(1, Number(startLine) || 1), Math.max(1, total));
    const end = Math.min(total, Number(endLine) || start + defaultSpan - 1);
    const body = lines.slice(start - 1, end).map((l, i) => `${start + i}: ${l}`).join('\n');
    const more = end < total ? `\n... (showing lines ${start}-${end} of ${total}; pass startLine/endLine to read more)` : '';
    return body + more;
}

interface EditSpec {
    target: string;
    replacement: string;
    replaceAll?: boolean;
}

/** Apply edits in order to in-memory text. All-or-nothing: the first edit that can't apply cleanly aborts. */
function applyEdits(text: string, edits: EditSpec[]): { ok: true; text: string } | { ok: false; error: string } {
    let current = text;
    for (let i = 0; i < edits.length; i++) {
        const { target, replacement, replaceAll } = edits[i];
        const label = edits.length > 1 ? `Edit #${i + 1}: ` : '';
        if (!target) {
            return { ok: false, error: `${label}empty target.` };
        }
        const occurrences = current.split(target).length - 1;
        if (occurrences === 0) {
            return { ok: false, error: `${label}target text not found. Read the file again to get the exact current text (earlier edits in this call have already been applied to what this edit sees).` };
        }
        if (occurrences > 1 && !replaceAll) {
            return {
                ok: false,
                error: `${label}target appears ${occurrences} times; include more surrounding lines to make it unique, or set replaceAll=true.`,
            };
        }
        // split/join (and a function replacer) avoid String.replace's special "$&", "$$" patterns.
        current = replaceAll ? current.split(target).join(replacement) : current.replace(target, () => replacement);
    }
    return { ok: true, text: current };
}

/** Write via a temp file + rename so a crash mid-write never leaves a half-written file. */
async function writeFileAtomic(full: string, content: string): Promise<void> {
    await fs.promises.mkdir(path.dirname(full), { recursive: true });
    const tmp = `${full}.aircode-${process.pid}-${Date.now()}.tmp`;
    await fs.promises.writeFile(tmp, content, 'utf-8');
    try {
        await fs.promises.rename(tmp, full);
    } catch {
        // e.g. the target is locked by another program on Windows: fall back to a direct write.
        await fs.promises.writeFile(full, content, 'utf-8');
        await fs.promises.unlink(tmp).catch(() => undefined);
    }
}

const SCRIPT_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

/**
 * Fast syntax check after a write/edit so the agent sees breakage immediately.
 * Returns '' when the file type isn't checkable. Full type checking is still
 * the build's job (the agent is told to run it).
 */
function syntaxCheck(full: string, content: string): string {
    const ext = path.extname(full).toLowerCase();
    if (ext === '.json') {
        try {
            JSON.parse(content);
            return 'Syntax check: OK (valid JSON).';
        } catch (e) {
            return `Syntax check: INVALID JSON — ${(e as Error).message}. Fix this before moving on.`;
        }
    }
    if (!SCRIPT_EXTENSIONS.has(ext)) {
        return '';
    }
    let ts: typeof import('typescript');
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        ts = require('typescript');
    } catch {
        return ''; // TypeScript isn't installed alongside the app — skip the check.
    }
    const result = ts.transpileModule(content, {
        fileName: path.basename(full),
        reportDiagnostics: true,
        compilerOptions: { jsx: ts.JsxEmit.Preserve, allowJs: true, target: ts.ScriptTarget.ESNext },
    });
    const diagnostics = (result.diagnostics || []).filter(d => d.category === ts.DiagnosticCategory.Error);
    if (diagnostics.length === 0) {
        return 'Syntax check: OK.';
    }
    const shown = diagnostics.slice(0, 8).map(d => {
        const msg = ts.flattenDiagnosticMessageText(d.messageText, ' ');
        if (d.file && d.start !== undefined) {
            const { line, character } = d.file.getLineAndCharacterOfPosition(d.start);
            return `  line ${line + 1}, col ${character + 1}: ${msg}`;
        }
        return `  ${msg}`;
    });
    const more = diagnostics.length > 8 ? `\n  ... and ${diagnostics.length - 8} more` : '';
    return `Syntax check: ${diagnostics.length} ERROR(S) — the file is now broken, fix it next:\n${shown.join('\n')}${more}`;
}

/** Keep the head and tail of long output — errors usually appear at the end. */
function truncateMiddle(text: string, max: number): string {
    if (text.length <= max) {
        return text;
    }
    const head = Math.floor(max * 0.35);
    const tail = max - head;
    const omitted = text.length - head - tail;
    return `${text.slice(0, head)}\n\n... [${omitted} characters omitted] ...\n\n${text.slice(text.length - tail)}`;
}

function formatRipgrep(stdout: string, searchDir: string, workspaceRoot: string): string[] {
    const out: string[] = [];
    for (const line of stdout.split(/\r?\n/)) {
        if (!line) {
            continue;
        }
        // rg output: <file>:<lineno>:<text>
        const m = line.match(/^(.*?):(\d+):(.*)$/);
        if (m) {
            const full = path.resolve(searchDir, m[1]);
            const rel = workspaceRoot ? path.relative(workspaceRoot, full) : full;
            out.push(`${rel}:${m[2]}: ${m[3].trim().slice(0, 140)}`);
        } else {
            out.push(line.slice(0, 160));
        }
        if (out.length >= 80) {
            break;
        }
    }
    return out;
}

export const IDE_TOOLS: ToolDefinition[] = [
    {
        name: 'list_dir',
        description: 'List files and subdirectories inside a directory in the active workspace.',
        parameters: {
            type: 'object',
            properties: {
                dirPath: { type: 'string', description: 'Relative path inside workspace (use "." for root)' },
            },
        },
    },
    {
        name: 'read_file',
        description: 'Read the contents of a text file in the workspace.',
        parameters: {
            type: 'object',
            properties: {
                filePath: { type: 'string', description: 'Relative path to the file inside workspace' },
                startLine: { type: 'number', description: 'Optional 1-based start line' },
                endLine: { type: 'number', description: 'Optional 1-based end line' },
            },
            required: ['filePath'],
        },
    },
    {
        name: 'search_files',
        description: 'Search for a text pattern across files in the workspace (fast, powered by ripgrep when available).',
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Text or regular-expression pattern to search for' },
                dirPath: { type: 'string', description: 'Optional relative subdirectory to search in' },
                isRegex: { type: 'boolean', description: 'Set true to treat query as a regular expression (default false = literal text).' },
                glob: { type: 'string', description: 'Optional file glob filter, e.g. "*.ts" or "src/**/*.tsx".' },
            },
            required: ['query'],
        },
    },
    {
        name: 'write_file',
        description: 'Create a new file or overwrite an existing file with new content.',
        parameters: {
            type: 'object',
            properties: {
                filePath: { type: 'string', description: 'Relative path to the file inside workspace' },
                content: { type: 'string', description: 'Full file content to write' },
            },
            required: ['filePath', 'content'],
        },
    },
    {
        name: 'edit_file',
        description:
            'Edit an existing file by exact text replacement. For one change pass target + replacement; for several changes in the same file pass an edits array (applied in order, all-or-nothing). Each target must appear EXACTLY ONCE (include surrounding lines to make it unique) unless replaceAll is true. A syntax check runs after the edit.',
        parameters: {
            type: 'object',
            properties: {
                filePath: { type: 'string', description: 'Relative path to the file inside workspace' },
                target: { type: 'string', description: 'Exact existing text to replace (single-edit form)' },
                replacement: { type: 'string', description: 'New replacement text (single-edit form)' },
                replaceAll: { type: 'boolean', description: 'Single-edit form: replace every occurrence of target.' },
                edits: {
                    type: 'array',
                    description: 'Multi-edit form: several replacements in this file, applied in order. Use instead of target/replacement.',
                    items: {
                        type: 'object',
                        properties: {
                            target: { type: 'string', description: 'Exact existing text to replace' },
                            replacement: { type: 'string', description: 'New text' },
                            replaceAll: { type: 'boolean', description: 'Replace every occurrence of this target' },
                        },
                        required: ['target', 'replacement'],
                    },
                },
            },
            required: ['filePath'],
        },
    },
    {
        name: 'read_files',
        description:
            'Read several text files in ONE call (much faster than calling read_file repeatedly). Use it whenever you need more than one file.',
        parameters: {
            type: 'object',
            properties: {
                filePaths: {
                    type: 'array',
                    description: 'Paths of the files to read (relative to the workspace or absolute). Up to 20.',
                    items: { type: 'string' },
                },
                maxLinesPerFile: { type: 'number', description: 'Optional cap on lines returned per file (default 250).' },
            },
            required: ['filePaths'],
        },
    },
    {
        name: 'find_files',
        description:
            'Find files by name/path glob, e.g. "*.tsx", "src/**/*.test.ts", "**/package.json". Respects .gitignore and skips node_modules. Use it to locate files before reading them.',
        parameters: {
            type: 'object',
            properties: {
                pattern: { type: 'string', description: 'Glob pattern for file paths' },
                dirPath: { type: 'string', description: 'Optional relative subdirectory to search in' },
            },
            required: ['pattern'],
        },
    },
    {
        name: 'move_file',
        description: 'Move or rename a file or folder from sourcePath to destPath.',
        parameters: {
            type: 'object',
            properties: {
                sourcePath: { type: 'string', description: 'Current file or folder path' },
                destPath: { type: 'string', description: 'New destination file or folder path' },
            },
            required: ['sourcePath', 'destPath'],
        },
    },
    {
        name: 'delete_file',
        description: 'Delete a file from disk.',
        parameters: {
            type: 'object',
            properties: {
                filePath: { type: 'string', description: 'Path to the file to delete' },
            },
            required: ['filePath'],
        },
    },
    {
        name: 'list_processes',
        description: 'List background processes (dev servers etc.) started by run_command with isBackground, with their status.',
        parameters: { type: 'object', properties: {} },
    },
    {
        name: 'read_process_output',
        description: 'Read output from a background process started by run_command (e.g. to check a dev server for compile errors after an edit).',
        parameters: {
            type: 'object',
            properties: {
                processId: { type: 'string', description: 'Process id such as "p1" (from run_command or list_processes)' },
                onlyNew: { type: 'boolean', description: 'Default true: only output produced since you last read it. False = recent full log.' },
            },
            required: ['processId'],
        },
    },
    {
        name: 'kill_process',
        description: 'Stop a background process started by run_command, including all of its child processes.',
        parameters: {
            type: 'object',
            properties: {
                processId: { type: 'string', description: 'Process id such as "p1"' },
            },
            required: ['processId'],
        },
    },
    {
        name: 'update_plan',
        description:
            'Record or update your step-by-step plan for a multi-step task. Call this BEFORE starting work, then again whenever a step is done. Pass the FULL plan each time as a newline-separated checklist where each line is "[ ] todo", "[~] in progress", or "[x] done". Keep exactly one step in progress.',
        parameters: {
            type: 'object',
            properties: {
                plan: {
                    type: 'string',
                    description: 'The whole plan as a newline-separated checklist, e.g. "[x] Read config\\n[~] Add route\\n[ ] Write test".',
                },
            },
            required: ['plan'],
        },
    },
    {
        name: 'run_command',
        description:
            'Run a shell command in PowerShell inside the active workspace directory. Set isBackground=true for dev servers (e.g. npm run dev, vite, next dev).',
        parameters: {
            type: 'object',
            properties: {
                command: { type: 'string', description: 'Command string to execute' },
                isBackground: {
                    type: 'boolean',
                    description: 'Set true for long-running dev servers so it returns the startup output/URL without blocking.',
                },
                timeoutSeconds: {
                    type: 'number',
                    description: 'Max seconds to wait (default 120, max 900). Raise it for long builds or installs.',
                },
            },
            required: ['command'],
        },
    },
];

function resolveSafePath(workspaceRoot: string, relOrAbs: string): string {
    const target = (relOrAbs || '.').trim();
    if (path.isAbsolute(target)) {
        return path.resolve(target);
    }
    const base = workspaceRoot ? path.resolve(workspaceRoot) : process.cwd();
    return path.resolve(base, target);
}

export interface ToolExecutionOutcome {
    ok: boolean;
    output: string;
    summary: string;
}

export type ApprovalCallback = (request: Omit<ApprovalRequest, 'requestId'>) => Promise<boolean>;

export interface ToolRunOptions {
    /** Live progress text (e.g. the latest line a command printed). */
    onProgress?: (message: string) => void;
    /** Aborted when the user presses Stop — running commands are killed. */
    signal?: AbortSignal;
}

export async function executeIdeTool(
    toolName: string,
    args: Record<string, unknown>,
    workspaceRoot: string,
    requireApproval: boolean,
    requestApproval: ApprovalCallback,
    options: ToolRunOptions = {}
): Promise<ToolExecutionOutcome> {
    try {
        switch (toolName) {
            case 'list_dir': {
                const target = resolveSafePath(workspaceRoot, String(args.dirPath || '.'));
                const entries = await fs.promises.readdir(target, { withFileTypes: true });
                const lines = entries
                    .filter(e => e.name !== 'node_modules' && e.name !== '.git')
                    .slice(0, 200)
                    .map(e => `${e.isDirectory() ? '[DIR]' : '[FILE]'} ${e.name}`);
                return {
                    ok: true,
                    output: lines.join('\n') || '(empty directory)',
                    summary: `Listed ${lines.length} items in ${args.dirPath || '.'}`,
                };
            }

            case 'read_file': {
                const filePath = String(args.filePath || '');
                const full = resolveSafePath(workspaceRoot, filePath);
                const output = await readFileSlice(full, filePath, Number(args.startLine) || undefined, Number(args.endLine) || undefined);
                return {
                    ok: true,
                    output,
                    summary: `Read ${filePath}`,
                };
            }

            case 'read_files': {
                const raw = Array.isArray(args.filePaths)
                    ? args.filePaths
                    : String(args.filePaths || '').split(/[\n,]/); // tolerate a string list from weaker models
                const filePaths = raw.map(p => String(p).trim()).filter(Boolean).slice(0, 20);
                if (filePaths.length === 0) {
                    return { ok: false, output: 'filePaths is empty.', summary: 'No files given' };
                }
                const perFile = Math.min(2000, Math.max(20, Number(args.maxLinesPerFile) || 250));
                const sections = await Promise.all(
                    filePaths.map(async p => {
                        try {
                            const body = await readFileSlice(resolveSafePath(workspaceRoot, p), p, 1, undefined, perFile);
                            return { ok: true, text: `===== ${p} =====\n${body}` };
                        } catch (e) {
                            return { ok: false, text: `===== ${p} =====\n(error: ${(e as Error).message})` };
                        }
                    })
                );
                const readCount = sections.filter(s => s.ok).length;
                return {
                    ok: readCount > 0,
                    output: truncateMiddle(sections.map(s => s.text).join('\n\n'), 80000),
                    summary: `Read ${readCount}/${filePaths.length} files`,
                };
            }

            case 'find_files': {
                const pattern = String(args.pattern || '').trim();
                if (!pattern) {
                    return { ok: false, output: 'pattern is empty.', summary: 'No pattern' };
                }
                const startDir = resolveSafePath(workspaceRoot, String(args.dirPath || '.'));
                const { files, truncated } = await findFiles(pattern, startDir, workspaceRoot);
                const note = truncated ? `\n... (more than ${MAX_FOUND_FILES} files; narrow the pattern)` : '';
                return {
                    ok: true,
                    output: files.length > 0 ? files.join('\n') + note : `No files match "${pattern}".`,
                    summary: `Found ${files.length}${truncated ? '+' : ''} file(s) for "${pattern}"`,
                };
            }

            case 'search_files': {
                const query = String(args.query || '');
                const startDir = resolveSafePath(workspaceRoot, String(args.dirPath || '.'));
                const isRegex = Boolean(args.isRegex);
                const glob = args.glob ? String(args.glob) : undefined;

                const rgMatches = await tryRipgrep(query, startDir, workspaceRoot, isRegex, glob);
                if (rgMatches !== null) {
                    return {
                        ok: true,
                        output: rgMatches.join('\n') || 'No matches found.',
                        summary: `Found ${rgMatches.length} match(es) for "${query}"`,
                    };
                }

                // Fallback: built-in walk (used when ripgrep is unavailable). Honors isRegex and glob too.
                let lineMatches: (line: string) => boolean;
                if (isRegex) {
                    let re: RegExp;
                    try {
                        re = new RegExp(query);
                    } catch (e) {
                        return {
                            ok: false,
                            output: `Invalid regular expression: ${(e as Error).message}`,
                            summary: 'Invalid regex',
                        };
                    }
                    lineMatches = line => re.test(line);
                } else {
                    lineMatches = line => line.includes(query);
                }
                const globRe = glob ? globToRegExp(glob.replace(/\\/g, '/')) : undefined;
                const matches: string[] = [];
                const walk = async (dir: string, depth: number): Promise<void> => {
                    if (depth > 5 || matches.length >= 60) {
                        return;
                    }
                    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
                    for (const entry of entries) {
                        if (matches.length >= 60) {
                            break;
                        }
                        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist' || entry.name === 'lib') {
                            continue;
                        }
                        const full = path.join(dir, entry.name);
                        if (entry.isDirectory()) {
                            await walk(full, depth + 1);
                        } else if (entry.isFile()) {
                            if (globRe && !globRe.test(path.relative(startDir, full).replace(/\\/g, '/'))) {
                                continue;
                            }
                            const stat = await fs.promises.stat(full);
                            if (stat.size > 512 * 1024) {
                                continue;
                            }
                            const text = await fs.promises.readFile(full, 'utf-8').catch(() => '');
                            if (!text || text.includes('\u0000')) {
                                continue;
                            }
                            const fileLines = text.split(/\r?\n/);
                            for (let i = 0; i < fileLines.length; i++) {
                                if (lineMatches(fileLines[i])) {
                                    const rel = path.relative(workspaceRoot, full);
                                    matches.push(`${rel}:${i + 1}: ${fileLines[i].trim().slice(0, 140)}`);
                                    if (matches.length >= 60) {
                                        break;
                                    }
                                }
                            }
                        }
                    }
                };
                await walk(startDir, 0);
                return {
                    ok: true,
                    output: matches.join('\n') || 'No matches found.',
                    summary: `Found ${matches.length} match(es) for "${query}"`,
                };
            }

            case 'write_file': {
                const filePath = String(args.filePath || '');
                const content = String(args.content ?? '');
                const full = resolveSafePath(workspaceRoot, filePath);
                const before = fs.existsSync(full) ? await fs.promises.readFile(full, 'utf-8') : '';
                if (requireApproval) {
                    const approved = await requestApproval({
                        toolName: 'write_file',
                        summary: `Write file: ${filePath}`,
                        diff: { filePath, before, after: content },
                    });
                    if (!approved) {
                        return { ok: false, output: 'User rejected write_file.', summary: `Rejected write to ${filePath}` };
                    }
                }
                await writeFileAtomic(full, content);
                const check = syntaxCheck(full, content);
                return {
                    ok: true,
                    output: `Successfully wrote ${filePath} (${content.length} chars).${check ? `\n${check}` : ''}`,
                    summary: check.includes('ERROR') || check.includes('INVALID') ? `Wrote ${filePath} (syntax errors)` : `Wrote ${filePath}`,
                };
            }

            case 'edit_file': {
                const filePath = String(args.filePath || '');
                const full = resolveSafePath(workspaceRoot, filePath);
                if (!fs.existsSync(full)) {
                    return { ok: false, output: `File not found: ${filePath}`, summary: `File not found: ${filePath}` };
                }
                let edits: EditSpec[];
                if (Array.isArray(args.edits) && args.edits.length > 0) {
                    edits = (args.edits as Array<Record<string, unknown>>).map(e => ({
                        target: String(e?.target ?? ''),
                        replacement: String(e?.replacement ?? ''),
                        replaceAll: Boolean(e?.replaceAll),
                    }));
                } else {
                    edits = [{
                        target: String(args.target ?? ''),
                        replacement: String(args.replacement ?? ''),
                        replaceAll: Boolean(args.replaceAll),
                    }];
                }
                const before = await fs.promises.readFile(full, 'utf-8');
                const applied = applyEdits(before, edits);
                if (!applied.ok) {
                    return {
                        ok: false,
                        output: `${applied.error} No changes were written to ${filePath}.`,
                        summary: `Edit failed in ${filePath}`,
                    };
                }
                const after = applied.text;
                if (requireApproval) {
                    const approved = await requestApproval({
                        toolName: 'edit_file',
                        summary: `Edit file: ${filePath}`,
                        diff: { filePath, before, after },
                    });
                    if (!approved) {
                        return { ok: false, output: 'User rejected edit_file.', summary: `Rejected edit to ${filePath}` };
                    }
                }
                await writeFileAtomic(full, after);
                const check = syntaxCheck(full, after);
                const countNote = edits.length > 1 ? ` (${edits.length} edits applied)` : '';
                return {
                    ok: true,
                    output: `Successfully edited ${filePath}${countNote}.${check ? `\n${check}` : ''}`,
                    summary: check.includes('ERROR') || check.includes('INVALID')
                        ? `Edited ${filePath}${countNote} (syntax errors)`
                        : `Edited ${filePath}${countNote}`,
                };
            }

            case 'move_file': {
                const sourcePath = String(args.sourcePath || '');
                const destPath = String(args.destPath || '');
                const srcFull = resolveSafePath(workspaceRoot, sourcePath);
                const destFull = resolveSafePath(workspaceRoot, destPath);
                if (!fs.existsSync(srcFull)) {
                    return { ok: false, output: `Source not found: ${sourcePath}`, summary: `Not found: ${sourcePath}` };
                }
                if (requireApproval) {
                    const approved = await requestApproval({
                        toolName: 'move_file',
                        summary: `Move ${sourcePath} -> ${destPath}`,
                    });
                    if (!approved) {
                        return { ok: false, output: 'User rejected move_file.', summary: `Rejected move` };
                    }
                }
                await fs.promises.mkdir(path.dirname(destFull), { recursive: true });
                await fs.promises.rename(srcFull, destFull);
                return {
                    ok: true,
                    output: `Moved ${sourcePath} to ${destPath}.`,
                    summary: `Moved ${sourcePath} -> ${destPath}`,
                };
            }

            case 'delete_file': {
                const filePath = String(args.filePath || '');
                const full = resolveSafePath(workspaceRoot, filePath);
                if (!fs.existsSync(full)) {
                    return { ok: false, output: `File not found: ${filePath}`, summary: `Not found: ${filePath}` };
                }
                if (requireApproval) {
                    const approved = await requestApproval({
                        toolName: 'delete_file',
                        summary: `Delete file: ${filePath}`,
                    });
                    if (!approved) {
                        return { ok: false, output: 'User rejected delete_file.', summary: `Rejected delete` };
                    }
                }
                await fs.promises.unlink(full);
                return {
                    ok: true,
                    output: `Deleted ${filePath}.`,
                    summary: `Deleted ${filePath}`,
                };
            }

            case 'update_plan': {
                const plan = String(args.plan || '').trim();
                if (!plan) {
                    return { ok: false, output: 'Empty plan.', summary: 'Empty plan' };
                }
                const steps = plan.split(/\r?\n/).filter(l => l.trim());
                const done = steps.filter(l => /^\s*\[x\]/i.test(l)).length;
                return {
                    ok: true,
                    output: `Plan recorded (${done}/${steps.length} done):\n${plan}`,
                    summary: `Plan: ${done}/${steps.length} steps done`,
                };
            }

            case 'run_command': {
                let command = String(args.command || '');
                command = command.replace(/(^|[;&|]\s*)curl(?=\s)/gi, '$1curl.exe');
                const cwd = workspaceRoot ? path.resolve(workspaceRoot) : process.cwd();
                command = fixRelativeScriptCommand(command, cwd);
                const looksLikeServer =
                    Boolean(args.isBackground) ||
                    /\b(npm\s+run\s+(dev|start|preview)|yarn\s+(dev|start)|pnpm\s+(dev|start)|npx\s+vite|next\s+dev|http\.server)\b/i.test(
                        command
                    );
                if (requireApproval) {
                    const approved = await requestApproval({
                        toolName: 'run_command',
                        summary: `Run command: ${command}`,
                        command,
                    });
                    if (!approved) {
                        return { ok: false, output: 'User rejected command execution.', summary: `Rejected command` };
                    }
                }
                const cleanEnv = { ...process.env };
                delete cleanEnv.npm_config_argv;
                delete cleanEnv.ELECTRON_RUN_AS_NODE;

                if (looksLikeServer) {
                    const { proc, initialOutput } = await startBackground(command, cwd, cleanEnv);
                    const state = proc.exited
                        ? `[process ${proc.id} already exited with code ${proc.exitCode}]`
                        : `[background process ${proc.id} running (pid ${proc.pid ?? '?'})]`;
                    return {
                        ok: !proc.exited || proc.exitCode === 0,
                        output:
                            `${state}\n${truncateMiddle(initialOutput.trim() || '(no output yet)', 8000)}\n\n` +
                            `Use read_process_output with processId "${proc.id}" to see later output, and kill_process to stop it.`,
                        summary: proc.exited ? `Exited (${proc.exitCode}): ${command.slice(0, 40)}` : `Started ${proc.id}: ${command.slice(0, 50)}`,
                    };
                }

                const timeoutSec = Math.min(900, Math.max(5, Number(args.timeoutSeconds) || 120));
                const shortCmd = command.length > 40 ? `${command.slice(0, 40)}…` : command;
                const res = await runForeground(command, {
                    cwd,
                    env: cleanEnv,
                    timeoutMs: timeoutSec * 1000,
                    signal: options.signal,
                    onProgress: line => options.onProgress?.(`$ ${shortCmd} │ ${line.slice(0, 90)}`),
                });
                const { stdout, stderr, exitCode, timedOut } = res;
                if (res.aborted) {
                    return { ok: false, output: '[stopped by user — process tree killed]', summary: `Stopped: ${shortCmd}` };
                }
                const sections: string[] = [];
                if (stdout.trim()) {
                    sections.push(`[stdout]\n${stdout.trim()}`);
                }
                if (stderr.trim()) {
                    sections.push(`[stderr]\n${stderr.trim()}`);
                }
                const status = timedOut
                    ? `[timed out after ${timeoutSec}s — process tree killed; pass a larger timeoutSeconds or use isBackground=true]`
                    : `[exit code ${exitCode}]`;
                const body = truncateMiddle(sections.join('\n') || '(no output)', 16000);
                const ok = !timedOut && exitCode === 0;
                return {
                    ok,
                    output: `${status}\n${body}`,
                    summary: ok
                        ? `Ran: ${command.slice(0, 60)}`
                        : `${timedOut ? 'Timed out' : `Exit ${exitCode}`}: ${command.slice(0, 50)}`,
                };
            }

            case 'list_processes': {
                const all = listProcesses();
                return {
                    ok: true,
                    output: all.length > 0 ? all.map(describeProcess).join('\n') : 'No background processes started in this session.',
                    summary: `${all.filter(p => !p.exited).length} running process(es)`,
                };
            }

            case 'read_process_output': {
                const proc = getProcess(String(args.processId || ''));
                if (!proc) {
                    return { ok: false, output: `No process "${args.processId}". Use list_processes.`, summary: 'Unknown process' };
                }
                const onlyNew = args.onlyNew !== false;
                const text = readProcessOutput(proc, onlyNew);
                return {
                    ok: true,
                    output: `${describeProcess(proc)}\n${truncateMiddle(text.trim() || (onlyNew ? '(no new output)' : '(no output)'), 12000)}`,
                    summary: `Read output of ${proc.id}`,
                };
            }

            case 'kill_process': {
                const proc = getProcess(String(args.processId || ''));
                if (!proc) {
                    return { ok: false, output: `No process "${args.processId}". Use list_processes.`, summary: 'Unknown process' };
                }
                if (proc.exited) {
                    return { ok: true, output: `${proc.id} had already exited (code ${proc.exitCode}).`, summary: `${proc.id} already exited` };
                }
                await killManagedProcess(proc);
                return { ok: true, output: `Stopped ${proc.id} and its child processes.`, summary: `Killed ${proc.id}` };
            }

            default:
                return { ok: false, output: `Unknown tool: ${toolName}`, summary: `Unknown tool: ${toolName}` };
        }
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, output: `Error: ${msg}`, summary: `Failed: ${msg.slice(0, 80)}` };
    }
}
