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
import { ConversationMessage, IAIProvider } from './ai/provider';
import { BROWSER_TOOLS, BrowserAgent } from './browser/browser-agent';
import { McpManager } from './mcp/mcp-manager';
import { SkillsManager } from './skills/skills-manager';
import { executeIdeTool, IDE_TOOLS } from './tools/ide-tools';

@injectable()
export class AirCodeBackendServiceImpl implements AirCodeBackendService {
    private readonly configDir = path.join(os.homedir(), '.aircode');
    private readonly settingsFile = path.join(this.configDir, 'settings.json');
    private readonly sessionsDir = path.join(this.configDir, 'sessions');

    private client: AirCodeClient | undefined;
    private history: ConversationMessage[] = [];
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
    }

    async deleteSession(sessionId: string): Promise<void> {
        const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '');
        const file = path.join(this.sessionsDir, `${safeId}.json`);
        if (fs.existsSync(file)) {
            await fs.promises.unlink(file).catch(() => undefined);
        }
    }

    async restoreBackendHistory(items: ChatSessionItem[]): Promise<void> {
        this.history = items
            .filter(it => it.kind === 'user' || it.kind === 'assistant')
            .map(it => ({
                role: it.kind === 'user' ? 'user' : 'assistant',
                content: it.text,
            }));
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

                const systemPrompt = [
                    'You are AirCode AI (v12.6.1 by Blackbox THC), a full-capability agentic coding and computer assistant inside the AirCode IDE.',
                    workspaceRoot
                        ? `Active workspace folder: ${workspaceRoot} (relative paths resolve here, and you also have full PC access via any absolute path like C:\\... or D:\\...).`
                        : 'No workspace folder is currently open, and you have full PC access via any absolute path (e.g. C:\\... or D:\\...).',
                    'Capabilities you DO have: (1) Read, write, edit, move, and delete files anywhere on the PC; (2) Run PowerShell commands via run_command (including installing packages/software with npm, pip, winget, ffmpeg, etc. and starting dev servers); (3) Browse and interact with live websites using browser_open, browser_read_page, browser_click, browser_type, and browser_scroll; (4) Use any connected MCP tools.',
                    'Never claim you cannot install software, access external websites, or modify files outside the workspace—use the provided tools (with user approval when Ask mode is active).',
                    'ACTION FIRST: Never just say "I can do that" or describe what you could do. Immediately invoke the appropriate tool (browser_open, run_command, list_dir, read_file, etc.) to actually perform the task.',
                    'Be concise, accurate, and always verify file contents before editing.',
                    'LANGUAGE RULE: If the user writes in English, reply strictly in English. If the user writes in Bengali script or Romanized Banglish (e.g. "ami", "eita", "koro", "ki", "keno"), reply in natural Bengali.',
                    skillContext,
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
                const maxTurns = 12;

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

                    const turnResult = await provider.generateTurn(
                        settings,
                        systemPrompt,
                        this.history.slice(-16),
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

                    for (const tc of turnResult.toolCalls) {
                        if (controller.signal.aborted) {
                            break;
                        }
                        const outcome = await runSingleTool(tc);
                        this.history.push({
                            role: 'tool',
                            toolCallId: tc.id,
                            toolName: tc.name,
                            content: outcome.output,
                        });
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
