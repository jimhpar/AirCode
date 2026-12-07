import { injectable } from '@theia/core/shared/inversify';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    AirCodeAppInfo,
    AirCodeBackendService,
    AirCodeClient,
    AirCodeProviderType,
    AirCodeSettings,
    BrowserState,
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
                    'You are AirCode AI (v12.6.1 by Blackbox THC), an expert agentic coding & computer assistant inside the AirCode IDE.',
                    workspaceRoot
                        ? `Active workspace folder: ${workspaceRoot} (relative paths resolve here, and you can also access any absolute path on the PC like C:\\... or D:\\...).`
                        : 'No workspace folder is currently open, but you can still access any absolute path on the PC (e.g. C:\\... or D:\\...) and run commands.',
                    'Use the provided IDE tools (list_dir, read_file, search_files, write_file, edit_file, run_command), Browser tools, and MCP tools when inspecting or modifying files or automating tasks.',
                    'Be concise, accurate, and always verify file contents before editing.',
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
                    const turnResult = await provider.generateTurn(
                        settings,
                        systemPrompt,
                        this.history.slice(-24),
                        tools,
                        {
                            signal: controller.signal,
                            onToken: text => this.client?.onAgentEvent({ runId, type: 'token', text }),
                            onStatus: message => this.client?.onAgentEvent({ runId, type: 'status', message }),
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
