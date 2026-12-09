import { JsonRpcServer } from '@theia/core/lib/common/messaging';

export type AirCodeProviderType = 'local-gguf' | 'ollama' | 'lm-studio' | 'gemini';

export type ApprovalMode = 'ask' | 'auto';

export interface AirCodeAppInfo {
    name: string;
    publisher: string;
    version: string;
}

export interface AirCodeSettings {
    activeProvider: AirCodeProviderType;
    activeModel: string;
    approvalMode: ApprovalMode;
    geminiApiKey: string;
    localModelsDir: string;
    ollamaUrl: string;
    lmStudioUrl: string;
    disabledSkills?: string[];
}

export const DEFAULT_AIRCODE_SETTINGS: AirCodeSettings = {
    activeProvider: 'gemini',
    activeModel: 'gemini-2.5-flash',
    approvalMode: 'ask',
    geminiApiKey: '',
    localModelsDir: '',
    ollamaUrl: 'http://localhost:11434',
    lmStudioUrl: 'http://localhost:1234',
    disabledSkills: [],
};

export interface ModelInfo {
    id: string;
    name: string;
    detail?: string;
}

export interface MediaAttachment {
    id: string;
    kind: 'image' | 'audio' | 'video';
    name: string;
    mimeType: string;
    dataBase64: string;
}

export interface SkillInfo {
    id: string;
    name: string;
    description: string;
    content: string;
    scope: 'global' | 'project';
    filePath: string;
    enabled: boolean;
}

export interface McpServerConfig {
    command?: string;
    args?: string[];
    env?: Record<string, string>;
    url?: string;
    disabled?: boolean;
}

export interface McpServerStatus {
    name: string;
    transport: 'stdio' | 'sse';
    target: string;
    status: 'connected' | 'disconnected' | 'error';
    disabled: boolean;
    error?: string;
    tools: Array<{ name: string; description: string }>;
}

export interface BrowserState {
    open: boolean;
    paused: boolean;
    url: string;
    title: string;
}

export interface ChatSessionSummary {
    id: string;
    title: string;
    updatedAt: number;
    messageCount: number;
}

export interface ChatSessionItem {
    id: string;
    kind: 'user' | 'assistant' | 'error';
    text: string;
}

export interface ChatSessionData {
    id: string;
    title: string;
    updatedAt: number;
    items: ChatSessionItem[];
}

export interface DiffPayload {
    filePath: string;
    before: string;
    after: string;
}

export interface ApprovalRequest {
    requestId: string;
    toolName: string;
    summary: string;
    diff?: DiffPayload;
    command?: string;
}

export interface PlanStep {
    text: string;
    status: 'pending' | 'in_progress' | 'done';
}

export type AgentStreamEvent =
    | { runId: string; type: 'token'; text: string }
    | { runId: string; type: 'status'; message: string }
    | { runId: string; type: 'plan'; steps: PlanStep[] }
    | { runId: string; type: 'goal'; state: 'checking' | 'continuing' | 'complete' | 'stopped'; message: string }
    | { runId: string; type: 'tool_start'; toolCallId: string; toolName: string; argsSummary: string }
    | { runId: string; type: 'tool_result'; toolCallId: string; toolName: string; resultSummary: string; ok: boolean }
    | { runId: string; type: 'approval_request'; request: ApprovalRequest }
    | { runId: string; type: 'done' }
    | { runId: string; type: 'error'; message: string };

export const AIRCODE_BACKEND_PATH = '/services/aircode-backend';

export const AirCodeClient = Symbol('AirCodeClient');
export interface AirCodeClient {
    onAgentEvent(event: AgentStreamEvent): void;
}

export const AirCodeBackendService = Symbol('AirCodeBackendService');

export interface AirCodeBackendService extends JsonRpcServer<AirCodeClient> {
    getAppInfo(): Promise<AirCodeAppInfo>;
    getSettings(): Promise<AirCodeSettings>;
    saveSettings(settings: AirCodeSettings): Promise<AirCodeSettings>;
    getAppIconDataUri(): Promise<string>;
    readClipboardImage(): Promise<string>;
    listModels(provider: AirCodeProviderType): Promise<ModelInfo[]>;
    preloadModel(provider: AirCodeProviderType, modelId: string): Promise<void>;
    getLoadedModel(): Promise<string>;
    sendMessage(
        runId: string,
        prompt: string,
        workspaceRoot: string,
        attachments?: MediaAttachment[]
    ): Promise<void>;
    abortRun(runId: string): Promise<void>;
    resolveApproval(requestId: string, approved: boolean): Promise<void>;
    clearHistory(): Promise<void>;
    listSkills(workspaceRoot: string): Promise<SkillInfo[]>;
    saveSkill(
        workspaceRoot: string,
        name: string,
        description: string,
        instructions: string,
        scope: 'global' | 'project'
    ): Promise<SkillInfo>;
    toggleSkill(skillId: string, enabled: boolean): Promise<void>;
    listMcpServers(): Promise<McpServerStatus[]>;
    addMcpServer(name: string, config: McpServerConfig): Promise<McpServerStatus[]>;
    toggleMcpServer(name: string, enabled: boolean): Promise<McpServerStatus[]>;
    reconnectMcpServers(): Promise<McpServerStatus[]>;
    getMcpConfigPath(): Promise<string>;
    getBrowserState(): Promise<BrowserState>;
    setBrowserPaused(paused: boolean): Promise<BrowserState>;
    closeBrowser(): Promise<BrowserState>;
    listSessions(): Promise<ChatSessionSummary[]>;
    loadSession(sessionId: string): Promise<ChatSessionData | undefined>;
    saveSession(session: ChatSessionData): Promise<void>;
    deleteSession(sessionId: string): Promise<void>;
    /** Restore the agent's memory for a session; with sessionId, tool calls/results are restored too when saved. */
    restoreBackendHistory(items: ChatSessionItem[], sessionId?: string): Promise<void>;
}
