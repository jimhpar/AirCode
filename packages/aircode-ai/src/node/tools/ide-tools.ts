import { exec, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { ApprovalRequest } from '../../common/aircode-protocol';
import { ToolDefinition } from '../ai/provider';

const execAsync = promisify(exec);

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
        description: 'Search for a text pattern across files in the workspace.',
        parameters: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Text or substring to search for' },
                dirPath: { type: 'string', description: 'Optional relative subdirectory to search in' },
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
        description: 'Replace an exact target text block inside an existing file with new text.',
        parameters: {
            type: 'object',
            properties: {
                filePath: { type: 'string', description: 'Relative path to the file inside workspace' },
                target: { type: 'string', description: 'Exact existing text to replace' },
                replacement: { type: 'string', description: 'New replacement text' },
            },
            required: ['filePath', 'target', 'replacement'],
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

export async function executeIdeTool(
    toolName: string,
    args: Record<string, unknown>,
    workspaceRoot: string,
    requireApproval: boolean,
    requestApproval: ApprovalCallback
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
                const raw = await fs.promises.readFile(full, 'utf-8');
                const lines = raw.split(/\r?\n/);
                const start = Math.max(1, Number(args.startLine) || 1);
                const end = Math.min(lines.length, Number(args.endLine) || Math.min(lines.length, start + 300));
                const slice = lines.slice(start - 1, end).map((l, i) => `${start + i}: ${l}`).join('\n');
                return {
                    ok: true,
                    output: slice,
                    summary: `Read ${filePath} (lines ${start}-${end})`,
                };
            }

            case 'search_files': {
                const query = String(args.query || '');
                const startDir = resolveSafePath(workspaceRoot, String(args.dirPath || '.'));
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
                                if (fileLines[i].includes(query)) {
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
                await fs.promises.mkdir(path.dirname(full), { recursive: true });
                await fs.promises.writeFile(full, content, 'utf-8');
                return {
                    ok: true,
                    output: `Successfully wrote ${filePath} (${content.length} chars).`,
                    summary: `Wrote ${filePath}`,
                };
            }

            case 'edit_file': {
                const filePath = String(args.filePath || '');
                const target = String(args.target ?? '');
                const replacement = String(args.replacement ?? '');
                const full = resolveSafePath(workspaceRoot, filePath);
                if (!fs.existsSync(full)) {
                    return { ok: false, output: `File not found: ${filePath}`, summary: `File not found: ${filePath}` };
                }
                const before = await fs.promises.readFile(full, 'utf-8');
                if (!target || !before.includes(target)) {
                    return {
                        ok: false,
                        output: `Target text not found in ${filePath}. Read the file first to get exact text.`,
                        summary: `Target not found in ${filePath}`,
                    };
                }
                const after = before.replace(target, replacement);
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
                await fs.promises.writeFile(full, after, 'utf-8');
                return {
                    ok: true,
                    output: `Successfully edited ${filePath}.`,
                    summary: `Edited ${filePath}`,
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

            case 'run_command': {
                let command = String(args.command || '');
                command = command.replace(/(^|[;&|]\s*)curl(?=\s)/gi, '$1curl.exe');
                const cwd = workspaceRoot ? path.resolve(workspaceRoot) : process.cwd();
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
                    const output = await new Promise<string>(resolve => {
                        const child = spawn('powershell.exe', ['-NoProfile', '-Command', command], {
                            cwd,
                            env: cleanEnv,
                            detached: false,
                            stdio: ['ignore', 'pipe', 'pipe'],
                        });
                        let buf = '';
                        let settled = false;
                        const finish = () => {
                            if (!settled) {
                                settled = true;
                                resolve(buf.trim() || `Started background process (PID ${child.pid ?? 'unknown'}).`);
                            }
                        };
                        child.stdout?.on('data', d => {
                            buf += d.toString();
                            if (/https?:\/\/[^\s]+/i.test(buf)) {
                                setTimeout(finish, 800);
                            }
                        });
                        child.stderr?.on('data', d => {
                            buf += d.toString();
                        });
                        child.on('exit', finish);
                        setTimeout(finish, 5000);
                    });
                    return {
                        ok: true,
                        output: `[Background server running]\n${output.slice(0, 6000)}`,
                        summary: `Started server: ${command.slice(0, 50)}`,
                    };
                }

                const { stdout, stderr } = await execAsync(command, {
                    cwd,
                    env: cleanEnv,
                    shell: 'powershell.exe',
                    timeout: 60000,
                    maxBuffer: 1024 * 1024 * 4,
                });
                const combined = [stdout, stderr].filter(Boolean).join('\n').trim() || '(no output)';
                return {
                    ok: true,
                    output: combined.slice(0, 12000),
                    summary: `Ran: ${command.slice(0, 60)}`,
                };
            }

            default:
                return { ok: false, output: `Unknown tool: ${toolName}`, summary: `Unknown tool: ${toolName}` };
        }
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { ok: false, output: `Error: ${msg}`, summary: `Failed: ${msg.slice(0, 80)}` };
    }
}
