import { exec, execFile } from 'child_process';
import { injectable } from '@theia/core/shared/inversify';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);
import {
    AirCodeAppInfo,
    AirCodeBackendService,
    AirCodeClient,
    AirCodeProviderType,
    AirCodeSettings,
    BrowserState,
    ChatSessionData,
    ChatSessionItem,
    ChatSessionSummary,
    DEFAULT_AIRCODE_SETTINGS,
    McpServerConfig,
    McpServerStatus,
    MediaAttachment,
    ModelInfo,
    SkillInfo,
} from '../common/aircode-protocol';
import { GeminiProvider } from './ai/gemini-provider';
import { LMStudioProvider } from './ai/lm-studio-provider';
import { LocalGGUFProvider } from './ai/local-gguf-provider';
import { OllamaProvider } from './ai/ollama-provider';
import { buildContextWindow, contextBudgetFor } from './ai/context-manager';
import { chooseRestoredHistory, sanitizeHistoryForStorage } from './ai/history-store';
import { ConversationMessage, IAIProvider } from './ai/provider';
import { BROWSER_TOOLS, BrowserAgent } from './browser/browser-agent';
import { McpManager } from './mcp/mcp-manager';
import { SkillsManager } from './skills/skills-manager';
import { executeIdeTool, IDE_TOOLS } from './tools/ide-tools';
import { killAllManagedProcesses } from './tools/process-manager';

/** Tools with no side effects — safe to run concurrently within one model turn. */
const PARALLEL_SAFE_TOOLS = new Set([
    'list_dir',
    'read_file',
    'read_files',
    'find_files',
    'search_files',
    'update_plan',
    'list_processes',
    'read_process_output',
]);

@injectable()
export class AirCodeBackendServiceImpl implements AirCodeBackendService {
    private readonly configDir = path.join(os.homedir(), '.aircode');
    private readonly settingsFile = path.join(this.configDir, 'settings.json');
    private readonly sessionsDir = path.join(this.configDir, 'sessions');
    /** Full agent history (with tool calls) per session — kept apart so listSessions never sees it. */
    private readonly sessionHistoryDir = path.join(this.configDir, 'session-history');

    private client: AirCodeClient | undefined;
    private history: ConversationMessage[] = [];
    /** Which chat session `history` belongs to (undefined = a new chat not saved yet). */
    private historySessionId: string | undefined;
    private activeRuns = new Map<string, AbortController>();
    private pendingApprovals = new Map<string, (approved: boolean) => void>();
    private readonly skillsManager = new SkillsManager();
    private readonly mcpManager = new McpManager();
    private readonly browserAgent = new BrowserAgent();

    private readonly providers: Record<AirCodeProviderType, IAIProvider> = {
        'gemini': new GeminiProvider(),
        'local-gguf': new LocalGGUFProvider(),
        'ollama': new OllamaProvider(),
        'lm-studio': new LMStudioProvider(),
    };

    setClient(client: AirCodeClient | undefined): void {
        this.client = client;
    }

    dispose(): void {
        for (const controller of this.activeRuns.values()) {
            controller.abort();
        }
        this.activeRuns.clear();
        for (const resolve of this.pendingApprovals.values()) {
            resolve(false);
        }
        this.pendingApprovals.clear();
        void this.mcpManager.disposeAll();
        void this.browserAgent.close();
        void killAllManagedProcesses();
    }

    async getAppInfo(): Promise<AirCodeAppInfo> {
        return {
            name: 'AirCode',
            publisher: 'Blackbox THC',
            version: '12.6.1',
        };
    }

    async getSettings(): Promise<AirCodeSettings> {
        try {
            if (fs.existsSync(this.settingsFile)) {
                const raw = await fs.promises.readFile(this.settingsFile, 'utf-8');
                const parsed = JSON.parse(raw) as Partial<AirCodeSettings>;
                return { ...DEFAULT_AIRCODE_SETTINGS, ...parsed };
            }
        } catch (err) {
            console.error('[AirCode] Failed to read settings:', err);
        }
        return { ...DEFAULT_AIRCODE_SETTINGS };
    }

    async saveSettings(settings: AirCodeSettings): Promise<AirCodeSettings> {
        const existing = await this.getSettings();
        const merged: AirCodeSettings = {
            ...existing,
            ...settings,
            geminiApiKey: settings.geminiApiKey !== undefined ? settings.geminiApiKey : existing.geminiApiKey,
        };
        await fs.promises.mkdir(this.configDir, { recursive: true });
        await fs.promises.writeFile(this.settingsFile, JSON.stringify(merged, null, 2), 'utf-8');
        return merged;
    }

    async getAppIconDataUri(): Promise<string> {
        const appRoot = process.env.THEIA_APP_PROJECT_PATH || '';
        const candidates = [
            appRoot ? path.resolve(appRoot, '../../icons/app_icon.png') : '',
            path.resolve(__dirname, '../../../../icons/app_icon.png'),
            path.resolve(process.cwd(), 'icons/app_icon.png'),
            path.resolve(process.cwd(), '../../icons/app_icon.png'),
        ].filter(Boolean);
        for (const candidate of candidates) {
            try {
                if (fs.existsSync(candidate)) {
                    const buf = await fs.promises.readFile(candidate);
                    return `data:image/png;base64,${buf.toString('base64')}`;
                }
            } catch {
                // try next candidate
            }
        }
        return '';
    }

    async readClipboardImage(): Promise<string> {
        if (process.platform !== 'win32') {
            return '';
        }
        try {
            const ps = [
                'Add-Type -AssemblyName System.Windows.Forms,System.Drawing;',
                '$img = [System.Windows.Forms.Clipboard]::GetImage();',
                'if ($img) {',
                '  $ms = New-Object System.IO.MemoryStream;',
                '  $img.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png);',
                '  [Convert]::ToBase64String($ms.ToArray());',
                '}',
            ].join(' ');
            const { stdout } = await execFileAsync(
                'powershell.exe',
                ['-NoProfile', '-STA', '-Command', ps],
                { timeout: 15000, maxBuffer: 1024 * 1024 * 16 }
            );
            return (stdout || '').trim();
        } catch {
            return '';
        }
    }

    async listModels(provider: AirCodeProviderType): Promise<ModelInfo[]> {
        const settings = await this.getSettings();
        return this.providers[provider].listModels(settings);
    }

    async preloadModel(provider: AirCodeProviderType, modelId: string): Promise<void> {
        if (provider !== 'local-gguf' || !modelId) {
            return;
        }
        const gguf = this.providers['local-gguf'] as LocalGGUFProvider;
        await gguf.ensureLoaded(modelId);
    }

    async getLoadedModel(): Promise<string> {
        const gguf = this.providers['local-gguf'] as LocalGGUFProvider;
        return gguf.getLoadedModelPath();
    }

    async clearHistory(): Promise<void> {
        this.history = [];
        this.historySessionId = undefined;
    }

    private sessionHistoryFile(sessionId: string): string {
        return path.join(this.sessionHistoryDir, `${sessionId.replace(/[^a-zA-Z0-9_-]/g, '')}.json`);
    }

    /**
     * Build a live snapshot of the environment so the agent "sees" where it is
     * working (OS, workspace, git state, top-level files) on every run, instead
     * of relying on a static prompt. Best-effort: never throws.
     */
    private async buildEnvironmentContext(workspaceRoot: string): Promise<string> {
        const parts: string[] = ['<environment>'];
        parts.push(`OS: ${os.platform()} ${os.release()} (${os.arch()})`);
        parts.push(`Date: ${new Date().toISOString().slice(0, 10)}`); // day precision keeps the prompt stable
        if (!workspaceRoot) {
            parts.push('Workspace: (none open)');
            parts.push('</environment>');
            return parts.join('\n');
        }
        parts.push(`Workspace: ${workspaceRoot}`);
        try {
            const entries = await fs.promises.readdir(workspaceRoot, { withFileTypes: true });
            const top = entries
                .filter(e => e.name !== 'node_modules' && e.name !== '.git')
                .slice(0, 40)
                .map(e => (e.isDirectory() ? `${e.name}/` : e.name))
                .join(', ');
            parts.push(`Top-level entries: ${top}`);
        } catch {
            // ignore unreadable workspace
        }
        try {
            const { stdout } = await execAsync('git status --porcelain=v1 --branch', {
                cwd: workspaceRoot,
                timeout: 4000,
                windowsHide: true,
            });
            const lines = stdout.split(/\r?\n/).filter(Boolean);
            if (lines.length > 0) {
                const branch = lines[0].replace(/^##\s*/, '');
                const changes = lines.slice(1, 21);
                parts.push(`Git branch: ${branch}`);
                parts.push(
                    changes.length > 0
                        ? `Git changes (${lines.length - 1}):\n${changes.join('\n')}`
                        : 'Git: working tree clean'
                );
            }
        } catch {
            // not a git repo or git unavailable — fine
        }
        parts.push('</environment>');
        return parts.join('\n');
    }

    async abortRun(runId: string): Promise<void> {
        const controller = this.activeRuns.get(runId);
        if (controller) {
            controller.abort();
            this.activeRuns.delete(runId);
        }
    }

    async resolveApproval(requestId: string, approved: boolean): Promise<void> {
        const resolver = this.pendingApprovals.get(requestId);
        if (resolver) {
            this.pendingApprovals.delete(requestId);
            resolver(approved);
        }
    }

    async listSkills(workspaceRoot: string): Promise<SkillInfo[]> {
        const settings = await this.getSettings();
        return this.skillsManager.listSkills(workspaceRoot, settings.disabledSkills || []);
    }

    async saveSkill(
        workspaceRoot: string,
        name: string,
        description: string,
        instructions: string,
        scope: 'global' | 'project'
    ): Promise<SkillInfo> {
        return this.skillsManager.saveSkill(workspaceRoot, name, description, instructions, scope);
    }

    async toggleSkill(skillId: string, enabled: boolean): Promise<void> {
        const settings = await this.getSettings();
        const set = new Set(settings.disabledSkills || []);
        if (enabled) {
            set.delete(skillId);
        } else {
            set.add(skillId);
        }
        await this.saveSettings({ ...settings, disabledSkills: Array.from(set) });
    }

    async listMcpServers(): Promise<McpServerStatus[]> {
        return this.mcpManager.listServers();
    }

    async addMcpServer(name: string, config: McpServerConfig): Promise<McpServerStatus[]> {
        return this.mcpManager.addServer(name, config);
    }

    async toggleMcpServer(name: string, enabled: boolean): Promise<McpServerStatus[]> {
        return this.mcpManager.toggleServer(name, enabled);
    }

    async reconnectMcpServers(): Promise<McpServerStatus[]> {
        return this.mcpManager.connectAll();
    }

    async getMcpConfigPath(): Promise<string> {
        return this.mcpManager.getConfigPath();
    }

    async getBrowserState(): Promise<BrowserState> {
        return this.browserAgent.getState();
    }

    async setBrowserPaused(paused: boolean): Promise<BrowserState> {
        return this.browserAgent.setPaused(paused);
    }

    async closeBrowser(): Promise<BrowserState> {
        return this.browserAgent.close();
    }

    async listSessions(): Promise<ChatSessionSummary[]> {
        try {
            if (!fs.existsSync(this.sessionsDir)) {
                return [];
            }
            const files = await fs.promises.readdir(this.sessionsDir);
            const summaries: ChatSessionSummary[] = [];
            for (const f of files) {
                if (!f.endsWith('.json')) {
                    continue;
                }
                const raw = await fs.promises.readFile(path.join(this.sessionsDir, f), 'utf-8').catch(() => '');
                if (!raw) {
                    continue;
                }
                try {
                    const data = JSON.parse(raw) as ChatSessionData;
                    summaries.push({
                        id: data.id,
                        title: data.title || 'Untitled Chat',
                        updatedAt: data.updatedAt || 0,
                        messageCount: Array.isArray(data.items) ? data.items.length : 0,
                    });
                } catch {
                    // ignore malformed session file
                }
            }
            return summaries.sort((a, b) => b.updatedAt - a.updatedAt);
        } catch {
            return [];
        }
    }

    async loadSession(sessionId: string): Promise<ChatSessionData | undefined> {
        const file = path.join(this.sessionsDir, `${sessionId.replace(/[^a-zA-Z0-9_-]/g, '')}.json`);
        if (!fs.existsSync(file)) {
            return undefined;
        }
        try {
            const raw = await fs.promises.readFile(file, 'utf-8');
            return JSON.parse(raw) as ChatSessionData;
        } catch {
            return undefined;
        }
    }

    async saveSession(session: ChatSessionData): Promise<void> {
        await fs.promises.mkdir(this.sessionsDir, { recursive: true });
        const safeId = session.id.replace(/[^a-zA-Z0-9_-]/g, '');
        const file = path.join(this.sessionsDir, `${safeId}.json`);
        await fs.promises.writeFile(file, JSON.stringify(session, null, 2), 'utf-8');

        // Also keep the agent's full history (tool calls + results) for this session.
        if (this.historySessionId === undefined) {
            this.historySessionId = session.id; // first save of a new chat claims the live history
        }
        if (this.historySessionId === session.id) {
            try {
                await fs.promises.mkdir(this.sessionHistoryDir, { recursive: true });
                await fs.promises.writeFile(
                    this.sessionHistoryFile(session.id),
                    JSON.stringify(sanitizeHistoryForStorage(this.history)),
                    'utf-8'
                );
            } catch (err) {
                console.error('[AirCode] Failed to save session history:', err);
            }
        }
    }

    async deleteSession(sessionId: string): Promise<void> {
        const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '');
        const file = path.join(this.sessionsDir, `${safeId}.json`);
        if (fs.existsSync(file)) {
            await fs.promises.unlink(file).catch(() => undefined);
        }
        await fs.promises.unlink(this.sessionHistoryFile(sessionId)).catch(() => undefined);
        if (this.historySessionId === sessionId) {
            this.historySessionId = undefined;
        }
    }

    async restoreBackendHistory(items: ChatSessionItem[], sessionId?: string): Promise<void> {
        let saved: unknown;
        if (sessionId) {
            try {
                saved = JSON.parse(await fs.promises.readFile(this.sessionHistoryFile(sessionId), 'utf-8'));
            } catch {
                saved = undefined; // older chats have no saved history — fall back to text
            }
        }
        this.history = chooseRestoredHistory(saved, items).history;
        this.historySessionId = sessionId;
    }

    async sendMessage(
        runId: string,
        prompt: string,
        workspaceRoot: string,
        attachments?: MediaAttachment[]
    ): Promise<void> {
        const controller = new AbortController();
        this.activeRuns.set(runId, controller);

        const runLoop = async (): Promise<void> => {
            try {
                const settings = await this.getSettings();
                const provider = this.providers[settings.activeProvider];
                this.history.push({ role: 'user', content: prompt, attachments });

                const skills = await this.skillsManager.listSkills(workspaceRoot, settings.disabledSkills || []);
                const skillContext = this.skillsManager.buildSkillPromptContext(prompt, skills);
                const environmentContext = await this.buildEnvironmentContext(workspaceRoot);

                // Order matters for speed: unchanging text first, changing text last. Gemini's automatic
                // prompt caching and the KV cache of local models (Ollama / LM Studio / GGUF) can only
                // reuse the part of the prompt that is identical to the previous request.
                const systemPrompt = [
                    'You are AirCode AI (v12.6.1 by Blackbox THC), a full-capability agentic coding and computer assistant inside the AirCode IDE.',
                    'PLAN FIRST for multi-step tasks: call update_plan with the full ordered list of steps before you start, and call it again to mark steps done as you go. Keep exactly one step in progress. Skip the plan only for trivial one-shot requests.',
                    'Gather context before acting: use find_files to locate files, search_files to find code, and read_files to read several files in ONE call (prefer it over repeated read_file). Prefer edit_file (targeted) over rewriting whole files with write_file; for several changes to one file, use a single edit_file call with an edits array.',
                    'After every write_file/edit_file, read the "Syntax check" line in the result; if it reports errors, fix them before doing anything else.',
                    'Verify your work: after editing code, run the relevant build/test/lint command with run_command and fix what you broke. Do not claim success you have not checked.',
                    workspaceRoot
                        ? `Active workspace folder: ${workspaceRoot} (relative paths resolve here, and you also have full PC access via any absolute path like C:\\... or D:\\...).`
                        : 'No workspace folder is currently open, and you have full PC access via any absolute path (e.g. C:\\... or D:\\...).',
                    'Capabilities you DO have: (1) Read, write, edit, move, and delete files anywhere on the PC; (2) Run PowerShell commands via run_command (including installing packages/software with npm, pip, winget, ffmpeg, etc. and starting dev servers); (3) Browse and interact with live websites using browser_open, browser_read_page, browser_click, browser_type, and browser_scroll; (4) Use any connected MCP tools.',
                    'Never claim you cannot install software, access external websites, or modify files outside the workspace—use the provided tools (with user approval when Ask mode is active).',
                    'ACTION FIRST: Never just say "I can do that" or describe what you could do. Immediately invoke the appropriate tool (browser_open, run_command, list_dir, read_file, etc.) to actually perform the task.',
                    'Be concise, accurate, and always verify file contents before editing.',
                    'LANGUAGE RULE: If the user writes in English, reply strictly in English. If the user writes in Bengali script or Romanized Banglish (e.g. "ami", "eita", "koro", "ki", "keno"), reply in natural Bengali.',
                    skillContext,
                    environmentContext, // changes every message (git status etc.) — keep it last
                ]
                    .filter(Boolean)
                    .join('\n\n');

                await this.mcpManager.listServers();
                const mcpTools = this.mcpManager.getToolDefinitions();
                const tools = [
                    ...IDE_TOOLS,
                    ...BROWSER_TOOLS,
                    ...mcpTools,
                ];
                const maxTurns = 50;
                const recentToolSignatures: string[] = [];

                for (let turn = 0; turn < maxTurns; turn++) {
                    if (controller.signal.aborted) {
                        break;
                    }
                    const runSingleTool = async (tc: { id: string; name: string; args: Record<string, unknown> }) => {
                        const argsSummary = Object.entries(tc.args)
                            .map(([k, v]) => `${k}=${typeof v === 'string' ? v.slice(0, 40) : JSON.stringify(v)}`)
                            .join(', ');

                        this.client?.onAgentEvent({
                            runId,
                            type: 'tool_start',
                            toolCallId: tc.id,
                            toolName: tc.name,
                            argsSummary,
                        });

                        let outcome = await this.browserAgent.executeTool(tc.name, tc.args);
                        if (!outcome) {
                            outcome = await this.mcpManager.callMcpTool(tc.name, tc.args);
                        }
                        if (!outcome) {
                            outcome = await executeIdeTool(
                                tc.name,
                                tc.args,
                                workspaceRoot,
                                settings.approvalMode === 'ask',
                                req => {
                                    const requestId = `apr-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
                                    return new Promise<boolean>(resolve => {
                                        this.pendingApprovals.set(requestId, resolve);
                                        this.client?.onAgentEvent({
                                            runId,
                                            type: 'approval_request',
                                            request: { requestId, ...req },
                                        });
                                    });
                                },
                                {
                                    signal: controller.signal,
                                    onProgress: message => this.client?.onAgentEvent({ runId, type: 'status', message }),
                                }
                            );
                        }

                        this.client?.onAgentEvent({
                            runId,
                            type: 'tool_result',
                            toolCallId: tc.id,
                            toolName: tc.name,
                            resultSummary: outcome.summary,
                            ok: outcome.ok,
                        });

                        return outcome;
                    };

                    const contextWindow = buildContextWindow(
                        this.history,
                        contextBudgetFor(settings.activeProvider)
                    );
                    const turnResult = await provider.generateTurn(
                        settings,
                        systemPrompt,
                        contextWindow,
                        tools,
                        {
                            signal: controller.signal,
                            onToken: text => this.client?.onAgentEvent({ runId, type: 'token', text }),
                            onStatus: message => this.client?.onAgentEvent({ runId, type: 'status', message }),
                            executeTool:
                                settings.activeProvider === 'local-gguf'
                                    ? async tc => (await runSingleTool(tc)).output
                                    : undefined,
                        }
                    );

                    this.history.push({
                        role: 'assistant',
                        content: turnResult.text,
                        toolCalls: turnResult.toolCalls,
                        rawParts: turnResult.rawParts,
                    });

                    if (!turnResult.toolCalls || turnResult.toolCalls.length === 0) {
                        if (!turnResult.text) {
                            this.client?.onAgentEvent({
                                runId,
                                type: 'token',
                                text: '(No response text returned by the model. Try switching models or rephrasing.)',
                            });
                        }
                        break;
                    }

                    // 1) Loop guard: decide up front which calls are blocked as repeats.
                    let stuckInLoop = false;
                    const results: string[] = new Array(turnResult.toolCalls.length);
                    const toRun: number[] = [];
                    turnResult.toolCalls.forEach((tc, i) => {
                        const signature = `${tc.name}:${JSON.stringify(tc.args)}`;
                        recentToolSignatures.push(signature);
                        if (recentToolSignatures.length > 8) {
                            recentToolSignatures.shift();
                        }
                        const repeats = recentToolSignatures.filter(s => s === signature).length;
                        if (repeats >= 3) {
                            results[i] =
                                `Loop detected: you have called ${tc.name} with identical arguments ${repeats} times. ` +
                                'Stop repeating this call. Either try a different approach, or give the user your best answer with what you already know.';
                            stuckInLoop = true;
                        } else {
                            toRun.push(i);
                        }
                    });

                    // 2) Execute: consecutive read-only calls run in parallel; anything with
                    //    side effects (writes, commands, browser, MCP) runs alone, in order.
                    let cursor = 0;
                    while (cursor < toRun.length && !controller.signal.aborted) {
                        const first = turnResult.toolCalls[toRun[cursor]];
                        if (!PARALLEL_SAFE_TOOLS.has(first.name)) {
                            results[toRun[cursor]] = (await runSingleTool(first)).output;
                            cursor++;
                            continue;
                        }
                        const batch: number[] = [];
                        while (cursor < toRun.length && PARALLEL_SAFE_TOOLS.has(turnResult.toolCalls[toRun[cursor]].name)) {
                            batch.push(toRun[cursor]);
                            cursor++;
                        }
                        const outcomes = await Promise.all(batch.map(i => runSingleTool(turnResult.toolCalls[i])));
                        batch.forEach((i, k) => {
                            results[i] = outcomes[k].output;
                        });
                    }

                    // 3) Record results in the original call order (providers require pairing).
                    turnResult.toolCalls.forEach((tc, i) => {
                        this.history.push({
                            role: 'tool',
                            toolCallId: tc.id,
                            toolName: tc.name,
                            content: results[i] ?? 'Cancelled before this tool ran.',
                        });
                    });
                    if (stuckInLoop || controller.signal.aborted) {
                        break;
                    }
                }

                this.client?.onAgentEvent({ runId, type: 'done' });
            } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                if (!controller.signal.aborted) {
                    this.client?.onAgentEvent({ runId, type: 'error', message: msg });
                }
            } finally {
                this.activeRuns.delete(runId);
            }
        };

        void runLoop();
    }
}
