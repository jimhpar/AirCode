import * as React from 'react';
import { inject, injectable, postConstruct } from '@theia/core/shared/inversify';
import { CommonCommands, Message } from '@theia/core/lib/browser';
import { CommandService } from '@theia/core/lib/common/command';
import { PreferenceScope, PreferenceService } from '@theia/core/lib/common/preferences';
import { ReactWidget } from '@theia/core/lib/browser/widgets/react-widget';
import { WorkspaceService } from '@theia/workspace/lib/browser/workspace-service';
import {
    AgentStreamEvent,
    AirCodeAppInfo,
    AirCodeBackendService,
    AirCodeProviderType,
    AirCodeSettings,
    ApprovalRequest,
    BrowserState,
    DEFAULT_AIRCODE_SETTINGS,
    McpServerStatus,
    MediaAttachment,
    ModelInfo,
    PlanStep,
    SkillInfo,
} from '../common/aircode-protocol';
import { AirCodeClientImpl } from './aircode-client';

type ToolStep = {
    toolCallId: string;
    toolName: string;
    argsSummary: string;
    resultSummary?: string;
    status: 'running' | 'ok' | 'err';
};

type ChatItem =
    | { id: string; kind: 'user'; text: string; attachments?: MediaAttachment[] }
    | { id: string; kind: 'assistant'; text: string }
    | { id: string; kind: 'activity'; steps: ToolStep[]; collapsed: boolean }
    | { id: string; kind: 'error'; text: string };

const PROVIDER_LABELS: Record<AirCodeProviderType, string> = {
    'gemini': 'Google AI Studio (Gemini API)',
    'local-gguf': 'Offline Local (.gguf Folder)',
    'ollama': 'Ollama (localhost:11434)',
    'lm-studio': 'LM Studio / OpenAI Local',
};

@injectable()
export class AirCodeWidget extends ReactWidget {
    static readonly ID = 'aircode:ai-panel';
    static readonly LABEL = 'AirCode AI';

    @inject(AirCodeBackendService)
    protected readonly backendService!: AirCodeBackendService;

    @inject(AirCodeClientImpl)
    protected readonly client!: AirCodeClientImpl;

    @inject(WorkspaceService)
    protected readonly workspaceService!: WorkspaceService;

    @inject(PreferenceService)
    protected readonly preferenceService!: PreferenceService;

    @inject(CommandService)
    protected readonly commandService!: CommandService;

    private appInfo: AirCodeAppInfo = {
        name: 'AirCode',
        publisher: 'Blackbox THC',
        version: '12.6.1',
    };
    private settings: AirCodeSettings = { ...DEFAULT_AIRCODE_SETTINGS };
    private settingsLoaded = false;
    private syncingPrefs = false;
    private models: ModelInfo[] = [];
    private loadedModelId = '';
    private isLoadingModel = false;
    private skills: SkillInfo[] = [];
    private mcpServers: McpServerStatus[] = [];
    private mcpConfigPath = '';
    private browserState: BrowserState = { open: false, paused: false, url: '', title: '' };
    private iconUri = '';
    private showSkills = false;
    private showMcp = false;
    private showNewMcpForm = false;
    private newMcpName = '';
    private newMcpCommand = '';
    private newMcpArgs = '';
    private newMcpUrl = '';
    private showNewSkillForm = false;
    private newSkillName = '';
    private newSkillDesc = '';
    private newSkillBody = '';
    private newSkillScope: 'global' | 'project' = 'global';

    private inputText = '';
    private currentSessionId = `session-${Date.now()}`;
    private undoStack: string[] = [];
    private redoStack: string[] = [];
    private attachments: MediaAttachment[] = [];
    private items: ChatItem[] = [];
    private expandedThoughts = new Set<string>();
    private pendingApproval: ApprovalRequest | undefined;
    private activeRunId: string | undefined;
    private statusMessage = '';
    private plan: PlanStep[] = [];
    private goalStatus = '';
    private goalState: 'checking' | 'continuing' | 'complete' | 'stopped' | undefined;

    private textareaRef = React.createRef<HTMLTextAreaElement>();
    private fileInputRef = React.createRef<HTMLInputElement>();
    private mediaRecorder: MediaRecorder | undefined;
    private audioChunks: Blob[] = [];
    private isRecording = false;

    @postConstruct()
    protected init(): void {
        this.id = AirCodeWidget.ID;
        this.title.label = AirCodeWidget.LABEL;
        this.title.caption = 'AirCode AI Agent';
        this.title.closable = true;
        this.title.iconClass = 'codicon codicon-sparkle';
        this.scrollOptions = undefined;
        this.addClass('aircode-widget-container');
        this.toDispose.push(this.client.onEvent(ev => this.handleAgentEvent(ev)));
        this.toDispose.push(
            this.preferenceService.onPreferenceChanged(ev => {
                if (this.syncingPrefs || !this.settingsLoaded) {
                    return;
                }
                if (
                    ev.preferenceName.startsWith('configureModels.') ||
                    ev.preferenceName.startsWith('aircodeGeneral.')
                ) {
                    void this.syncFromPreferences();
                }
            })
        );
        this.update();
        void this.loadInitialState();
    }

    async startNewSession(): Promise<void> {
        this.currentSessionId = `session-${Date.now()}`;
        this.items = [];
        this.pendingApproval = undefined;
        this.activeRunId = undefined;
        this.statusMessage = '';
        await this.backendService.clearHistory();
        this.update();
    }

    async openSession(sessionId: string): Promise<void> {
        const data = await this.backendService.loadSession(sessionId);
        if (!data) {
            return;
        }
        this.currentSessionId = data.id;
        this.items = data.items.map(it => ({
            id: it.id,
            kind: it.kind,
            text: it.text,
        }));
        this.pendingApproval = undefined;
        this.activeRunId = undefined;
        this.statusMessage = '';
        await this.backendService.restoreBackendHistory(data.items, sessionId);
        this.update();
    }

    private async persistCurrentSession(): Promise<void> {
        const serializable = this.items
            .filter(
                (it): it is Extract<ChatItem, { kind: 'user' | 'assistant' | 'error' }> =>
                    it.kind === 'user' || it.kind === 'assistant' || it.kind === 'error'
            )
            .map(it => ({ id: it.id, kind: it.kind, text: it.text }));
        if (serializable.length === 0) {
            return;
        }
        const firstUser = serializable.find(it => it.kind === 'user');
        const title = firstUser ? firstUser.text.replace(/\s+/g, ' ').trim().slice(0, 52) : 'AirCode Chat';
        await this.backendService.saveSession({
            id: this.currentSessionId,
            title: title || 'AirCode Chat',
            updatedAt: Date.now(),
            items: serializable,
        });
    }

    isChatInputFocused(): boolean {
        return Boolean(
            this.textareaRef.current &&
                (document.activeElement === this.textareaRef.current || this.node.contains(document.activeElement))
        );
    }

    setInputWithHistory(nextText: string): void {
        if (nextText === this.inputText) {
            return;
        }
        this.undoStack.push(this.inputText);
        if (this.undoStack.length > 100) {
            this.undoStack.shift();
        }
        this.redoStack = [];
        this.inputText = nextText;
        this.update();
    }

    undoInput(): void {
        if (this.undoStack.length === 0) {
            return;
        }
        const prev = this.undoStack.pop()!;
        this.redoStack.push(this.inputText);
        this.inputText = prev;
        this.update();
    }

    redoInput(): void {
        if (this.redoStack.length === 0) {
            return;
        }
        const next = this.redoStack.pop()!;
        this.undoStack.push(this.inputText);
        this.inputText = next;
        this.update();
    }

    async pasteFromClipboard(fallbackReadText?: () => Promise<string>): Promise<void> {
        const pastedImg = await this.tryPasteClipboardImage();
        if (pastedImg) {
            return;
        }
        let clipText = '';
        try {
            if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
                clipText = await navigator.clipboard.readText();
            }
        } catch {
            // fallback
        }
        if (!clipText && fallbackReadText) {
            try {
                clipText = await fallbackReadText();
            } catch {
                // ignore
            }
        }
        if (clipText) {
            const el = this.textareaRef.current;
            if (el) {
                const start = el.selectionStart ?? this.inputText.length;
                const end = el.selectionEnd ?? this.inputText.length;
                const next = this.inputText.slice(0, start) + clipText + this.inputText.slice(end);
                this.setInputWithHistory(next);
            } else {
                this.setInputWithHistory(this.inputText + clipText);
            }
        }
    }

    protected override onAfterAttach(msg: Message): void {
        super.onAfterAttach(msg);
        const onCaptureKeyDown = (e: KeyboardEvent) => {
            if (!(e.ctrlKey || e.metaKey)) {
                return;
            }
            const key = e.key.toLowerCase();
            if (this.node.contains(document.activeElement)) {
                if (key === 'z' && e.shiftKey) {
                    e.preventDefault();
                    e.stopPropagation();
                    this.redoInput();
                } else if (key === 'z' && !e.shiftKey) {
                    e.preventDefault();
                    e.stopPropagation();
                    this.undoInput();
                } else if (key === 'y') {
                    e.preventDefault();
                    e.stopPropagation();
                    this.redoInput();
                } else if (key === 'v') {
                    void this.tryPasteClipboardImage();
                }
            }
        };
        this.node.addEventListener('keydown', onCaptureKeyDown, true);
        this.toDispose.push({
            dispose: () => this.node.removeEventListener('keydown', onCaptureKeyDown, true),
        });
        this.update();
    }

    private async tryPasteClipboardImage(): Promise<boolean> {
        try {
            if (navigator.clipboard && typeof navigator.clipboard.read === 'function') {
                const clipItems = await navigator.clipboard.read();
                for (const ci of clipItems) {
                    const imgType = ci.types.find(t => t.startsWith('image/'));
                    if (imgType) {
                        const blob = await ci.getType(imgType);
                        const b64 = await this.fileToBase64(blob);
                        if (b64) {
                            if (!this.attachments.some(a => a.dataBase64 === b64)) {
                                this.attachments = [
                                    ...this.attachments,
                                    {
                                        id: `clip-${Date.now()}`,
                                        kind: 'image',
                                        name: `screenshot-${new Date().toLocaleTimeString()}.png`,
                                        mimeType: imgType,
                                        dataBase64: b64,
                                    },
                                ];
                                this.update();
                            }
                            return true;
                        }
                    }
                }
            }
        } catch {
            // fallback to backend PowerShell clipboard reader
        }
        const b64 = await this.backendService.readClipboardImage();
        if (b64) {
            if (!this.attachments.some(a => a.dataBase64 === b64)) {
                this.attachments = [
                    ...this.attachments,
                    {
                        id: `clip-${Date.now()}`,
                        kind: 'image',
                        name: `screenshot-${new Date().toLocaleTimeString()}.png`,
                        mimeType: 'image/png',
                        dataBase64: b64,
                    },
                ];
                this.update();
            }
            return true;
        }
        return false;
    }

    private async loadInitialState(): Promise<void> {
        try {
            const [info, loadedSettings, icon, loadedModel] = await Promise.all([
                this.backendService.getAppInfo(),
                this.backendService.getSettings(),
                this.backendService.getAppIconDataUri(),
                this.backendService.getLoadedModel(),
            ]);
            this.appInfo = info;
            this.settings = loadedSettings;
            this.settingsLoaded = true;
            this.iconUri = icon;
            this.loadedModelId = loadedModel;
            await this.syncToPreferences(loadedSettings);
            await Promise.all([this.refreshModels(), this.refreshSkills()]);
        } catch (err) {
            console.error('[AirCode] Failed to load initial state:', err);
        }
        this.update();
    }

    private async syncToPreferences(s: AirCodeSettings): Promise<void> {
        this.syncingPrefs = true;
        try {
            await this.preferenceService.ready;
            const prefKey = this.preferenceService.get<string>('configureModels.geminiApiKey', '');
            const prefDir = this.preferenceService.get<string>('configureModels.localModelsDir', '');
            const prefOllama = this.preferenceService.get<string>('configureModels.ollamaUrl', '');
            const prefLm = this.preferenceService.get<string>('configureModels.lmStudioUrl', '');

            const prefApproval = this.preferenceService.get<'ask' | 'auto'>('aircodeGeneral.approvalMode', 'ask');
            if (prefApproval !== s.approvalMode && s.approvalMode) {
                await this.preferenceService.set('aircodeGeneral.approvalMode', s.approvalMode, PreferenceScope.User);
            }
            if (!prefKey && s.geminiApiKey) {
                await this.preferenceService.set('configureModels.geminiApiKey', s.geminiApiKey, PreferenceScope.User);
            }
            if (!prefDir && s.localModelsDir) {
                await this.preferenceService.set('configureModels.localModelsDir', s.localModelsDir, PreferenceScope.User);
            }
            if ((!prefOllama || prefOllama === 'http://localhost:11434') && s.ollamaUrl) {
                await this.preferenceService.set('configureModels.ollamaUrl', s.ollamaUrl, PreferenceScope.User);
            }
            if ((!prefLm || prefLm === 'http://localhost:1234') && s.lmStudioUrl) {
                await this.preferenceService.set('configureModels.lmStudioUrl', s.lmStudioUrl, PreferenceScope.User);
            }
        } catch {
            // ignore preference sync errors
        } finally {
            this.syncingPrefs = false;
        }
    }

    private async syncFromPreferences(): Promise<void> {
        const next: AirCodeSettings = {
            ...this.settings,
            approvalMode: this.preferenceService.get<'ask' | 'auto'>(
                'aircodeGeneral.approvalMode',
                this.settings.approvalMode
            ),
            geminiApiKey: this.preferenceService.get<string>('configureModels.geminiApiKey', this.settings.geminiApiKey),
            localModelsDir: this.preferenceService.get<string>('configureModels.localModelsDir', this.settings.localModelsDir),
            ollamaUrl: this.preferenceService.get<string>('configureModels.ollamaUrl', this.settings.ollamaUrl),
            lmStudioUrl: this.preferenceService.get<string>('configureModels.lmStudioUrl', this.settings.lmStudioUrl),
        };
        await this.persistSettings(next);
        await this.refreshModels();
    }

    private async persistSettings(next: AirCodeSettings): Promise<void> {
        this.settings = next;
        if (!this.settingsLoaded) {
            return;
        }
        this.settings = await this.backendService.saveSettings(next);
    }

    private async refreshModels(): Promise<void> {
        try {
            const [models, loadedModel] = await Promise.all([
                this.backendService.listModels(this.settings.activeProvider),
                this.backendService.getLoadedModel(),
            ]);
            this.models = models;
            this.loadedModelId = loadedModel;
            if (
                this.settingsLoaded &&
                this.models.length > 0 &&
                !this.models.some(m => m.id === this.settings.activeModel)
            ) {
                await this.persistSettings({ ...this.settings, activeModel: this.models[0].id });
            }
        } catch {
            this.models = [];
        }
        this.update();
    }

    private async handleLoadModel(): Promise<void> {
        const provider = this.settings.activeProvider;
        const modelId = this.settings.activeModel;
        if (provider !== 'local-gguf' || !modelId || this.isLoadingModel) {
            return;
        }
        this.isLoadingModel = true;
        this.statusMessage = 'Loading local model...';
        this.update();
        try {
            await this.backendService.preloadModel(provider, modelId);
            this.loadedModelId = modelId;
            this.statusMessage = 'Model ready ✓';
            setTimeout(() => {
                if (this.statusMessage === 'Model ready ✓') {
                    this.statusMessage = '';
                    this.update();
                }
            }, 2500);
        } catch (err) {
            this.statusMessage = `Load error: ${String(err).slice(0, 40)}`;
        } finally {
            this.isLoadingModel = false;
            this.update();
        }
    }

    private async refreshSkills(): Promise<void> {
        try {
            this.skills = await this.backendService.listSkills(this.getActiveWorkspaceRoot());
        } catch {
            this.skills = [];
        }
        this.update();
    }

    private async refreshMcp(): Promise<void> {
        try {
            const [servers, cfgPath] = await Promise.all([
                this.backendService.listMcpServers(),
                this.backendService.getMcpConfigPath(),
            ]);
            this.mcpServers = servers;
            this.mcpConfigPath = cfgPath;
        } catch {
            this.mcpServers = [];
        }
        this.update();
    }

    private async refreshBrowserState(): Promise<void> {
        try {
            this.browserState = await this.backendService.getBrowserState();
        } catch {
            // ignore
        }
        this.update();
    }

    private handleAgentEvent(ev: AgentStreamEvent): void {
        if (ev.runId !== this.activeRunId) {
            return;
        }
        switch (ev.type) {
            case 'token': {
                const last = this.items[this.items.length - 1];
                if (last && last.kind === 'assistant') {
                    this.items = [
                        ...this.items.slice(0, -1),
                        { ...last, text: last.text + ev.text },
                    ];
                } else {
                    this.items = [
                        ...this.items,
                        { id: `a-${Date.now()}`, kind: 'assistant', text: ev.text },
                    ];
                }
                break;
            }
            case 'status':
                this.statusMessage = ev.message;
                break;
            case 'plan':
                this.plan = ev.steps;
                break;
            case 'goal':
                this.goalStatus = ev.message;
                this.goalState = ev.state;
                break;
            case 'tool_start': {
                const newStep: ToolStep = {
                    toolCallId: ev.toolCallId,
                    toolName: ev.toolName,
                    argsSummary: ev.argsSummary,
                    status: 'running',
                };
                const last = this.items[this.items.length - 1];
                if (last && last.kind === 'activity') {
                    this.items = [
                        ...this.items.slice(0, -1),
                        { ...last, steps: [...last.steps, newStep], collapsed: false },
                    ];
                } else {
                    this.items = [
                        ...this.items,
                        { id: `act-${Date.now()}`, kind: 'activity', steps: [newStep], collapsed: false },
                    ];
                }
                break;
            }
            case 'tool_result':
                this.items = this.items.map(item =>
                    item.kind === 'activity'
                        ? {
                              ...item,
                              steps: item.steps.map(s =>
                                  s.toolCallId === ev.toolCallId
                                      ? { ...s, resultSummary: ev.resultSummary, status: ev.ok ? 'ok' : 'err' }
                                      : s
                              ),
                          }
                        : item
                );
                if (ev.toolName.startsWith('browser_')) {
                    void this.refreshBrowserState();
                }
                break;
            case 'approval_request':
                this.pendingApproval = ev.request;
                break;
            case 'error': {
                let cleanMsg = ev.message;
                try {
                    const parsed = JSON.parse(ev.message) as { error?: { message?: string } };
                    if (parsed?.error?.message) {
                        const inner = parsed.error.message;
                        try {
                            const nested = JSON.parse(inner) as { error?: { message?: string; code?: number } };
                            if (nested?.error?.message) {
                                cleanMsg = `${nested.error.code ? `[${nested.error.code}] ` : ''}${nested.error.message}`;
                            }
                        } catch {
                            cleanMsg = inner;
                        }
                    }
                } catch {
                    // keep original string
                }
                this.items = [...this.items, { id: `e-${Date.now()}`, kind: 'error', text: cleanMsg }];
                this.activeRunId = undefined;
                this.pendingApproval = undefined;
                this.statusMessage = '';
                break;
            }
            case 'done':
                this.activeRunId = undefined;
                this.pendingApproval = undefined;
                this.statusMessage = '';
                void this.persistCurrentSession();
                if (this.settings.activeProvider === 'local-gguf') {
                    void this.backendService.getLoadedModel().then(id => {
                        this.loadedModelId = id;
                        this.update();
                    });
                }
                break;
        }
        this.update();
    }

    private getActiveWorkspaceRoot(): string {
        const roots = this.workspaceService.tryGetRoots();
        if (roots && roots.length > 0) {
            return roots[0].resource.path.fsPath();
        }
        return '';
    }

    private async handleProviderChange(provider: AirCodeProviderType): Promise<void> {
        await this.persistSettings({ ...this.settings, activeProvider: provider, activeModel: '' });
        await this.refreshModels();
    }

    private async addFilesAsAttachments(files: FileList | File[]): Promise<void> {
        for (const file of Array.from(files)) {
            const mime = file.type || 'application/octet-stream';
            let kind: MediaAttachment['kind'] | undefined;
            if (mime.startsWith('image/')) {
                kind = 'image';
            } else if (mime.startsWith('audio/')) {
                kind = 'audio';
            } else if (mime.startsWith('video/')) {
                kind = 'video';
            }
            if (!kind) {
                continue;
            }
            const base64 = await this.fileToBase64(file);
            this.attachments = [
                ...this.attachments,
                {
                    id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                    kind,
                    name: file.name || `${kind}-${Date.now()}`,
                    mimeType: mime,
                    dataBase64: base64,
                },
            ];
        }
        this.update();
    }

    private fileToBase64(blob: Blob): Promise<string> {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => {
                const res = String(reader.result || '');
                const comma = res.indexOf(',');
                resolve(comma > -1 ? res.slice(comma + 1) : res);
            };
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(blob);
        });
    }

    private async toggleMicRecording(): Promise<void> {
        if (this.isRecording && this.mediaRecorder) {
            this.mediaRecorder.stop();
            this.isRecording = false;
            this.statusMessage = '';
            this.update();
            return;
        }
        try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            this.audioChunks = [];
            const recorder = new MediaRecorder(stream);
            recorder.ondataavailable = ev => {
                if (ev.data.size > 0) {
                    this.audioChunks.push(ev.data);
                }
            };
            recorder.onstop = async () => {
                stream.getTracks().forEach(t => t.stop());
                const blob = new Blob(this.audioChunks, { type: recorder.mimeType || 'audio/webm' });
                const base64 = await this.fileToBase64(blob);
                this.attachments = [
                    ...this.attachments,
                    {
                        id: `mic-${Date.now()}`,
                        kind: 'audio',
                        name: `voice-${new Date().toLocaleTimeString()}.webm`,
                        mimeType: blob.type || 'audio/webm',
                        dataBase64: base64,
                    },
                ];
                this.update();
            };
            recorder.start();
            this.mediaRecorder = recorder;
            this.isRecording = true;
            this.statusMessage = 'Recording audio...';
            this.update();
        } catch (err) {
            this.statusMessage = `Mic error: ${String(err)}`;
            this.update();
        }
    }

    private async handleSend(): Promise<void> {
        const trimmed = this.inputText.trim();
        if ((!trimmed && this.attachments.length === 0) || this.activeRunId) {
            return;
        }
        const promptText = trimmed || 'Please analyze the attached media.';
        const outgoingAttachments = [...this.attachments];
        const runId = `run-${Date.now()}`;
        this.activeRunId = runId;
        this.items = [
            ...this.items,
            { id: `u-${Date.now()}`, kind: 'user', text: promptText, attachments: outgoingAttachments },
        ];
        this.inputText = '';
        this.attachments = [];
        this.plan = [];
        this.goalStatus = '';
        this.goalState = undefined;
        this.statusMessage = 'Thinking...';
        this.update();

        const workspaceRoot = this.getActiveWorkspaceRoot();
        void this.persistCurrentSession();
        await this.backendService.sendMessage(runId, promptText, workspaceRoot, outgoingAttachments);
    }

    private async handleAbort(): Promise<void> {
        if (!this.activeRunId) {
            return;
        }
        const id = this.activeRunId;
        this.activeRunId = undefined;
        this.pendingApproval = undefined;
        this.statusMessage = 'Stopped';
        await this.backendService.abortRun(id);
        this.update();
    }

    private async handleApproval(approved: boolean): Promise<void> {
        if (!this.pendingApproval) {
            return;
        }
        const reqId = this.pendingApproval.requestId;
        this.pendingApproval = undefined;
        this.update();
        await this.backendService.resolveApproval(reqId, approved);
    }

    private async handleCreateSkill(): Promise<void> {
        if (!this.newSkillName.trim() || !this.newSkillBody.trim()) {
            return;
        }
        await this.backendService.saveSkill(
            this.getActiveWorkspaceRoot(),
            this.newSkillName.trim(),
            this.newSkillDesc.trim() || 'Custom AirCode skill',
            this.newSkillBody.trim(),
            this.newSkillScope
        );
        this.newSkillName = '';
        this.newSkillDesc = '';
        this.newSkillBody = '';
        this.showNewSkillForm = false;
        await this.refreshSkills();
    }

    private splitThinking(
        raw: string,
        isStreaming: boolean
    ): { thought: string; answer: string; isThinking: boolean } {
        const openIdx = raw.indexOf('<think>');
        const closeIdx = raw.indexOf('</think>');
        if (openIdx !== -1) {
            if (closeIdx !== -1 && closeIdx > openIdx) {
                return {
                    thought: raw.slice(openIdx + 7, closeIdx).trim(),
                    answer: (raw.slice(0, openIdx) + raw.slice(closeIdx + 8)).trim(),
                    isThinking: false,
                };
            }
            return {
                thought: raw.slice(openIdx + 7).trim(),
                answer: raw.slice(0, openIdx).trim(),
                isThinking: true,
            };
        }
        if (closeIdx !== -1) {
            return {
                thought: raw.slice(0, closeIdx).trim(),
                answer: raw.slice(closeIdx + 8).trim(),
                isThinking: false,
            };
        }
        const modelLower = (this.settings.activeModel || '').toLowerCase();
        const isThinkingModel =
            modelLower.includes('nemotron') ||
            modelLower.includes('deepseek-r1') ||
            modelLower.includes('qwq') ||
            modelLower.includes('thinking');
        if (isStreaming && isThinkingModel) {
            return {
                thought: raw.trim(),
                answer: '',
                isThinking: true,
            };
        }
        return { thought: '', answer: raw, isThinking: false };
    }

    private renderMarkdown(text: string): React.ReactNode {
        const segments = text.split(/(```[\s\S]*?```)/g);
        return segments.map((seg, idx) => {
            if (seg.startsWith('```') && seg.endsWith('```')) {
                const inner = seg.slice(3, -3);
                const firstNl = inner.indexOf('\n');
                const lang = firstNl > -1 ? inner.slice(0, firstNl).trim() : 'code';
                const code = firstNl > -1 ? inner.slice(firstNl + 1) : inner;
                return (
                    <div key={idx} className="aircode-md-codeblock">
                        <div className="aircode-md-codeheader">
                            <span>{lang || 'code'}</span>
                            <button
                                type="button"
                                className="aircode-icon-btn"
                                onClick={() => void navigator.clipboard?.writeText(code)}
                            >
                                Copy
                            </button>
                        </div>
                        <pre className="aircode-md-pre">{code}</pre>
                    </div>
                );
            }
            const lines = seg.split('\n');
            return (
                <React.Fragment key={idx}>
                    {lines.map((line, lIdx) => {
                        const trimmed = line.trim();
                        if (trimmed.startsWith('### ') || trimmed.startsWith('## ') || trimmed.startsWith('# ')) {
                            return (
                                <div key={lIdx} className="aircode-md-h">
                                    {trimmed.replace(/^#{1,3}\s+/, '')}
                                </div>
                            );
                        }
                        const parts = line.split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
                        return (
                            <div key={lIdx}>
                                {parts.map((p, pIdx) => {
                                    if (p.startsWith('`') && p.endsWith('`')) {
                                        return (
                                            <code key={pIdx} className="aircode-inline-code">
                                                {p.slice(1, -1)}
                                            </code>
                                        );
                                    }
                                    if (p.startsWith('**') && p.endsWith('**')) {
                                        return <strong key={pIdx}>{p.slice(2, -2)}</strong>;
                                    }
                                    return <React.Fragment key={pIdx}>{p}</React.Fragment>;
                                })}
                                {line === '' ? '\u00A0' : null}
                            </div>
                        );
                    })}
                </React.Fragment>
            );
        });
    }

    protected render(): React.ReactNode {
        const isRunning = Boolean(this.activeRunId);

        return (
            <div className="aircode-panel">
                <div className="aircode-header">
                    <div className="aircode-header-actions" style={{ width: '100%', justifyContent: 'space-between' }}>
                        <button
                            type="button"
                            className="aircode-icon-btn"
                            title="Start New Chat"
                            onClick={() => void this.startNewSession()}
                        >
                            + New Chat
                        </button>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                            <button
                                type="button"
                                className={`aircode-icon-btn ${this.showMcp ? 'active' : ''}`}
                                title="Manage MCP Servers"
                                onClick={() => {
                                    this.showMcp = !this.showMcp;
                                    if (this.showMcp) {
                                        this.showSkills = false;
                                        void this.refreshMcp();
                                    }
                                    this.update();
                                }}
                            >
                                MCP
                            </button>
                            <button
                                type="button"
                                className={`aircode-icon-btn ${this.showSkills ? 'active' : ''}`}
                                title="Manage AirCode Skills"
                                onClick={() => {
                                    this.showSkills = !this.showSkills;
                                    if (this.showSkills) {
                                        this.showMcp = false;
                                        void this.refreshSkills();
                                    }
                                    this.update();
                                }}
                            >
                                Skills
                            </button>
                            <button
                                type="button"
                                className="aircode-icon-btn"
                                title="Configure Models (AirCode Settings)"
                                onClick={() => {
                                    void this.commandService.executeCommand(
                                        CommonCommands.OPEN_PREFERENCES.id,
                                        'configureModels'
                                    );
                                }}
                            >
                                ⚙
                            </button>
                        </div>
                    </div>
                </div>

                <div className="aircode-provider-bar">
                    <select
                        className="aircode-select"
                        value={this.settings.activeProvider}
                        onChange={e => void this.handleProviderChange(e.target.value as AirCodeProviderType)}
                        title="Select AI Provider"
                    >
                        {Object.entries(PROVIDER_LABELS).map(([key, label]) => (
                            <option key={key} value={key}>
                                {label}
                            </option>
                        ))}
                    </select>
                </div>

                <div className="aircode-model-row">
                    <select
                        className="aircode-select"
                        value={this.settings.activeModel}
                        onChange={async e => {
                            const modelId = e.target.value;
                            await this.persistSettings({ ...this.settings, activeModel: modelId });
                            this.update();
                        }}
                        title="Select Model"
                    >
                        {this.models.length === 0 ? (
                            <option value="">No models found (check Settings / server)</option>
                        ) : (
                            this.models.map(m => (
                                <option key={m.id} value={m.id}>
                                    {m.name} {m.detail ? `(${m.detail})` : ''}
                                </option>
                            ))
                        )}
                    </select>
                    {this.settings.activeProvider === 'local-gguf' &&
                        this.settings.activeModel &&
                        this.loadedModelId !== this.settings.activeModel && (
                            <button
                                type="button"
                                className="aircode-primary-btn"
                                style={{ padding: '4px 8px', fontSize: '11px', flexShrink: 0 }}
                                disabled={this.isLoadingModel}
                                onClick={() => void this.handleLoadModel()}
                            >
                                {this.isLoadingModel ? 'Loading...' : 'Load Model'}
                            </button>
                        )}
                    <button
                        type="button"
                        className="aircode-icon-btn"
                        title="Refresh Models"
                        onClick={() => void this.refreshModels()}
                    >
                        ↻
                    </button>
                </div>

                {this.browserState.open && (
                    <div className="aircode-provider-bar" style={{ justifyContent: 'space-between' }}>
                        <span style={{ fontSize: '11px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            🌐 {this.browserState.paused ? 'Paused (Take Over)' : 'Live Browser'}: {this.browserState.url || 'active'}
                        </span>
                        <div style={{ display: 'flex', gap: '4px', flexShrink: 0 }}>
                            <button
                                type="button"
                                className={`aircode-icon-btn ${this.browserState.paused ? 'active' : ''}`}
                                onClick={async () => {
                                    this.browserState = await this.backendService.setBrowserPaused(!this.browserState.paused);
                                    this.update();
                                }}
                            >
                                {this.browserState.paused ? '▶ Resume' : '⏸ Pause'}
                            </button>
                            <button
                                type="button"
                                className="aircode-danger-btn"
                                style={{ padding: '2px 8px', fontSize: '11px' }}
                                onClick={async () => {
                                    this.browserState = await this.backendService.closeBrowser();
                                    this.update();
                                }}
                            >
                                Close
                            </button>
                        </div>
                    </div>
                )}

                {this.showMcp && (
                    <div className="aircode-skills-drawer">
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                            <strong style={{ fontSize: '12px' }}>MCP Servers (mcp.json)</strong>
                            <div style={{ display: 'flex', gap: '4px' }}>
                                <button
                                    type="button"
                                    className="aircode-icon-btn"
                                    onClick={async () => {
                                        this.mcpServers = await this.backendService.reconnectMcpServers();
                                        this.update();
                                    }}
                                >
                                    ↻
                                </button>
                                <button
                                    type="button"
                                    className="aircode-primary-btn"
                                    onClick={() => {
                                        this.showNewMcpForm = !this.showNewMcpForm;
                                        this.update();
                                    }}
                                >
                                    {this.showNewMcpForm ? 'Cancel' : '+ Add'}
                                </button>
                            </div>
                        </div>
                        {this.mcpConfigPath && (
                            <div style={{ fontSize: '10.5px', opacity: 0.65 }}>{this.mcpConfigPath}</div>
                        )}
                        {this.showNewMcpForm && (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                                <input
                                    type="text"
                                    className="aircode-input"
                                    placeholder="Server name (e.g. filesystem)"
                                    value={this.newMcpName}
                                    onChange={e => {
                                        this.newMcpName = e.target.value;
                                        this.update();
                                    }}
                                />
                                <input
                                    type="text"
                                    className="aircode-input"
                                    placeholder="stdio command (e.g. npx)"
                                    value={this.newMcpCommand}
                                    onChange={e => {
                                        this.newMcpCommand = e.target.value;
                                        this.update();
                                    }}
                                />
                                <input
                                    type="text"
                                    className="aircode-input"
                                    placeholder="args (space-separated, e.g. -y @modelcontextprotocol/server-filesystem D:\\)"
                                    value={this.newMcpArgs}
                                    onChange={e => {
                                        this.newMcpArgs = e.target.value;
                                        this.update();
                                    }}
                                />
                                <input
                                    type="text"
                                    className="aircode-input"
                                    placeholder="OR SSE URL (e.g. http://localhost:3001/sse)"
                                    value={this.newMcpUrl}
                                    onChange={e => {
                                        this.newMcpUrl = e.target.value;
                                        this.update();
                                    }}
                                />
                                <button
                                    type="button"
                                    className="aircode-primary-btn"
                                    onClick={async () => {
                                        if (!this.newMcpName.trim()) {
                                            return;
                                        }
                                        const cfg = this.newMcpUrl.trim()
                                            ? { url: this.newMcpUrl.trim() }
                                            : {
                                                  command: this.newMcpCommand.trim(),
                                                  args: this.newMcpArgs.trim() ? this.newMcpArgs.trim().split(/\s+/) : [],
                                              };
                                        this.mcpServers = await this.backendService.addMcpServer(
                                            this.newMcpName.trim(),
                                            cfg
                                        );
                                        this.newMcpName = '';
                                        this.newMcpCommand = '';
                                        this.newMcpArgs = '';
                                        this.newMcpUrl = '';
                                        this.showNewMcpForm = false;
                                        this.update();
                                    }}
                                >
                                    Save & Connect
                                </button>
                            </div>
                        )}
                        {this.mcpServers.length === 0 ? (
                            <div style={{ fontSize: '11.5px', opacity: 0.7 }}>
                                No MCP servers configured yet. Click + Add or edit mcp.json.
                            </div>
                        ) : (
                            this.mcpServers.map(srv => (
                                <div key={srv.name} className="aircode-skill-item">
                                    <div style={{ flex: 1 }}>
                                        <div style={{ fontWeight: 600 }}>
                                            {srv.name}{' '}
                                            <span
                                                className={`aircode-badge ${
                                                    srv.status === 'connected'
                                                        ? 'ok'
                                                        : srv.status === 'error'
                                                        ? 'err'
                                                        : ''
                                                }`}
                                            >
                                                {srv.status} ({srv.tools.length} tools)
                                            </span>
                                        </div>
                                        <div style={{ opacity: 0.7 }}>{srv.error || srv.target}</div>
                                    </div>
                                    <input
                                        type="checkbox"
                                        checked={!srv.disabled}
                                        onChange={async e => {
                                            this.mcpServers = await this.backendService.toggleMcpServer(
                                                srv.name,
                                                e.target.checked
                                            );
                                            this.update();
                                        }}
                                    />
                                </div>
                            ))
                        )}
                    </div>
                )}

                {this.showSkills && (
                    <div className="aircode-skills-drawer">
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                            <strong style={{ fontSize: '12px' }}>AirCode Skills (SKILL.md)</strong>
                            <button
                                type="button"
                                className="aircode-primary-btn"
                                onClick={() => {
                                    this.showNewSkillForm = !this.showNewSkillForm;
                                    this.update();
                                }}
                            >
                                {this.showNewSkillForm ? 'Cancel' : '+ New Skill'}
                            </button>
                        </div>

                        {this.showNewSkillForm && (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                                <input
                                    type="text"
                                    className="aircode-input"
                                    placeholder="Skill name (e.g. react-review)"
                                    value={this.newSkillName}
                                    onChange={e => {
                                        this.newSkillName = e.target.value;
                                        this.update();
                                    }}
                                />
                                <input
                                    type="text"
                                    className="aircode-input"
                                    placeholder="Short description"
                                    value={this.newSkillDesc}
                                    onChange={e => {
                                        this.newSkillDesc = e.target.value;
                                        this.update();
                                    }}
                                />
                                <textarea
                                    className="aircode-input"
                                    placeholder="Skill instructions..."
                                    rows={3}
                                    value={this.newSkillBody}
                                    onChange={e => {
                                        this.newSkillBody = e.target.value;
                                        this.update();
                                    }}
                                />
                                <div style={{ display: 'flex', gap: '6px' }}>
                                    <select
                                        className="aircode-select"
                                        value={this.newSkillScope}
                                        onChange={e => {
                                            this.newSkillScope = e.target.value as 'global' | 'project';
                                            this.update();
                                        }}
                                    >
                                        <option value="global">Global (~/.aircode/skills)</option>
                                        <option value="project">Project (.aircode/skills)</option>
                                    </select>
                                    <button
                                        type="button"
                                        className="aircode-primary-btn"
                                        onClick={() => void this.handleCreateSkill()}
                                    >
                                        Create
                                    </button>
                                </div>
                            </div>
                        )}

                        {this.skills.map(skill => (
                            <div key={skill.id} className="aircode-skill-item">
                                <div style={{ flex: 1 }}>
                                    <div style={{ fontWeight: 600 }}>
                                        /{skill.name}{' '}
                                        <span style={{ opacity: 0.55, fontWeight: 400 }}>({skill.scope})</span>
                                    </div>
                                    <div style={{ opacity: 0.75 }}>{skill.description}</div>
                                </div>
                                <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                                    <button
                                        type="button"
                                        className="aircode-icon-btn"
                                        onClick={() => {
                                            this.inputText = `/${skill.name} ${this.inputText}`;
                                            this.showSkills = false;
                                            this.update();
                                        }}
                                    >
                                        Use
                                    </button>
                                    <input
                                        type="checkbox"
                                        checked={skill.enabled}
                                        onChange={async e => {
                                            await this.backendService.toggleSkill(skill.id, e.target.checked);
                                            await this.refreshSkills();
                                        }}
                                    />
                                </div>
                            </div>
                        ))}
                    </div>
                )}

                {this.plan.length > 0 && (
                    <div className="aircode-plan-panel">
                        <div className="aircode-plan-title">
                            Plan {this.plan.filter(s => s.status === 'done').length}/{this.plan.length}
                        </div>
                        {this.plan.map((step, i) => (
                            <div key={i} className={`aircode-plan-row ${step.status}`}>
                                <span className="aircode-plan-mark">
                                    {step.status === 'done' ? '✓' : step.status === 'in_progress' ? '◌' : '○'}
                                </span>
                                <span>{step.text}</span>
                            </div>
                        ))}
                    </div>
                )}
                {this.goalStatus && (
                    <div className={`aircode-goal-bar ${this.goalState ?? ''}`}>
                        {this.goalState === 'complete'
                            ? '✓ '
                            : this.goalState === 'stopped'
                            ? '⚠ '
                            : this.goalState === 'continuing'
                            ? '↻ '
                            : '◌ '}
                        {this.goalStatus}
                    </div>
                )}
                {isRunning && (() => {
                    const lastActivity = [...this.items].reverse().find(it => it.kind === 'activity');
                    const runningStep =
                        lastActivity && lastActivity.kind === 'activity'
                            ? lastActivity.steps.find(s => s.status === 'running')
                            : undefined;
                    const current = runningStep
                        ? `${runningStep.toolName} ${runningStep.argsSummary}`.slice(0, 160)
                        : this.statusMessage || 'Working...';
                    return <div className="aircode-now-bar">Now: {current}</div>;
                })()}

                <div className="aircode-messages">
                    {this.items.length === 0 ? (
                        <div className="aircode-welcome">
                            <h3>Welcome to AirCode AI</h3>
                            <p>
                                Built on Eclipse Theia with full VS Code extension support. Paste screenshots
                                (Ctrl+V), record voice with Mic, or use /video-editing and custom Skills.
                            </p>
                            <div className="aircode-pill-grid">
                                <span className="aircode-pill">Coding Agent</span>
                                <span className="aircode-pill">Vision</span>
                                <span className="aircode-pill">Audio</span>
                                <span className="aircode-pill">Video Edit</span>
                                <span className="aircode-pill">Skills</span>
                                <span className="aircode-pill">MCP</span>
                                <span className="aircode-pill">Live Browser</span>
                            </div>
                        </div>
                    ) : (
                        this.items.map((item, idx) => {
                            if (item.kind === 'user') {
                                return (
                                    <div key={item.id} className="aircode-msg user">
                                        {item.attachments && item.attachments.length > 0 && (
                                            <div className="aircode-attachments">
                                                {item.attachments.map(att => (
                                                    <span key={att.id} className="aircode-att-chip">
                                                        {att.kind === 'image' ? '🖼' : att.kind === 'audio' ? '🎙' : '🎬'}{' '}
                                                        {att.name}
                                                    </span>
                                                ))}
                                            </div>
                                        )}
                                        <div>{item.text}</div>
                                    </div>
                                );
                            }
                            if (item.kind === 'assistant') {
                                const isItemStreaming = isRunning && idx === this.items.length - 1;
                                const { thought, answer, isThinking } = this.splitThinking(
                                    item.text,
                                    isItemStreaming
                                );
                                const expanded = this.expandedThoughts.has(item.id);
                                return (
                                    <div key={item.id} className="aircode-msg assistant">
                                        {thought && (
                                            <div className="aircode-thought-box">
                                                <button
                                                    type="button"
                                                    className="aircode-thought-toggle"
                                                    onClick={() => {
                                                        if (expanded) {
                                                            this.expandedThoughts.delete(item.id);
                                                        } else {
                                                            this.expandedThoughts.add(item.id);
                                                        }
                                                        this.update();
                                                    }}
                                                >
                                                    <span>{expanded ? '▾' : '▸'}</span>
                                                    <span>{isThinking ? 'Thinking...' : 'Thought process'}</span>
                                                    {isThinking && <span className="aircode-spinner" />}
                                                </button>
                                                {expanded && <div className="aircode-thought-body">{thought}</div>}
                                            </div>
                                        )}
                                        {answer ? this.renderMarkdown(answer) : null}
                                    </div>
                                );
                            }
                            if (item.kind === 'error') {
                                return (
                                    <div key={item.id} className="aircode-error-banner">
                                        {item.text}
                                    </div>
                                );
                            }
                            const runningCount = item.steps.filter(s => s.status === 'running').length;
                            const headerLabel =
                                runningCount > 0
                                    ? `Working (${item.steps.length} step${item.steps.length > 1 ? 's' : ''})...`
                                    : `Ran ${item.steps.length} step${item.steps.length > 1 ? 's' : ''}`;
                            return (
                                <div key={item.id} className="aircode-activity-group">
                                    <button
                                        type="button"
                                        className="aircode-activity-toggle"
                                        onClick={() => {
                                            this.items = this.items.map(it =>
                                                it.id === item.id && it.kind === 'activity'
                                                    ? { ...it, collapsed: !it.collapsed }
                                                    : it
                                            );
                                            this.update();
                                        }}
                                    >
                                        <span>{item.collapsed ? '▸' : '▾'}</span>
                                        <span>{headerLabel}</span>
                                    </button>
                                    {!item.collapsed &&
                                        item.steps.map(step => (
                                            <div key={step.toolCallId} className="aircode-activity-row">
                                                <span className={`aircode-step-dot ${step.status}`}>
                                                    {step.status === 'running'
                                                        ? '◌'
                                                        : step.status === 'ok'
                                                        ? '✓'
                                                        : '✕'}
                                                </span>
                                                <span>
                                                    {step.resultSummary || `${step.toolName} (${step.argsSummary})`}
                                                </span>
                                            </div>
                                        ))}
                                </div>
                            );
                        })
                    )}

                    {this.pendingApproval && (
                        <div className="aircode-approval-card">
                            <strong>Approval Required: {this.pendingApproval.summary}</strong>
                            {this.pendingApproval.command && (
                                <div className="aircode-diff-box">{this.pendingApproval.command}</div>
                            )}
                            {this.pendingApproval.diff && (
                                <div className="aircode-diff-box">
                                    {this.pendingApproval.diff.before && (
                                        <div className="aircode-diff-del">
                                            --- Before ({this.pendingApproval.diff.filePath}) ---{'\n'}
                                            {this.pendingApproval.diff.before.slice(0, 600)}
                                        </div>
                                    )}
                                    <div className="aircode-diff-add">
                                        +++ After ({this.pendingApproval.diff.filePath}) +++{'\n'}
                                        {this.pendingApproval.diff.after.slice(0, 800)}
                                    </div>
                                </div>
                            )}
                            <div className="aircode-approval-actions">
                                <button
                                    type="button"
                                    className="aircode-danger-btn"
                                    onClick={() => void this.handleApproval(false)}
                                >
                                    Reject
                                </button>
                                <button
                                    type="button"
                                    className="aircode-primary-btn"
                                    onClick={() => void this.handleApproval(true)}
                                >
                                    Approve
                                </button>
                            </div>
                        </div>
                    )}
                </div>

                <div
                    className="aircode-composer"
                    onDragOver={e => e.preventDefault()}
                    onDrop={e => {
                        e.preventDefault();
                        if (e.dataTransfer.files?.length) {
                            void this.addFilesAsAttachments(e.dataTransfer.files);
                        }
                    }}
                >
                    <input
                        ref={this.fileInputRef}
                        type="file"
                        accept="image/*,audio/*,video/*"
                        multiple
                        style={{ display: 'none' }}
                        onChange={e => {
                            if (e.target.files?.length) {
                                void this.addFilesAsAttachments(e.target.files);
                                e.target.value = '';
                            }
                        }}
                    />

                    {this.attachments.length > 0 && (
                        <div className="aircode-attachments">
                            {this.attachments.map(att => (
                                <span key={att.id} className="aircode-att-chip">
                                    {att.kind === 'image' ? (
                                        <img
                                            src={`data:${att.mimeType};base64,${att.dataBase64}`}
                                            alt={att.name}
                                            className="aircode-att-thumb"
                                        />
                                    ) : (
                                        <span>{att.kind === 'audio' ? '🎙' : '🎬'}</span>
                                    )}
                                    <span>{att.name.slice(0, 22)}</span>
                                    <button
                                        type="button"
                                        className="aircode-att-remove"
                                        onClick={() => {
                                            this.attachments = this.attachments.filter(a => a.id !== att.id);
                                            this.update();
                                        }}
                                    >
                                        ×
                                    </button>
                                </span>
                            ))}
                        </div>
                    )}

                    <div className="aircode-composer-box">
                        <textarea
                            ref={this.textareaRef}
                            className="aircode-textarea"
                            placeholder="Ask AirCode anything... (Ctrl+V to paste screenshot, /video-editing for skills)"
                            value={this.inputText}
                            onChange={e => {
                                this.setInputWithHistory(e.target.value);
                            }}
                            onPaste={e => {
                                const files: File[] = [];
                                const dtItems = e.clipboardData?.items;
                                if (dtItems) {
                                    for (let i = 0; i < dtItems.length; i++) {
                                        const item = dtItems[i];
                                        if (item.kind === 'file') {
                                            const f = item.getAsFile();
                                            if (f) {
                                                files.push(f);
                                            }
                                        }
                                    }
                                }
                                if (files.length === 0 && e.clipboardData?.files?.length) {
                                    files.push(...Array.from(e.clipboardData.files));
                                }
                                if (files.length > 0) {
                                    e.preventDefault();
                                    void this.addFilesAsAttachments(files);
                                } else {
                                    const textInClip = e.clipboardData?.getData('text/plain');
                                    if (!textInClip) {
                                        void this.backendService.readClipboardImage().then(b64 => {
                                            if (b64) {
                                                this.attachments = [
                                                    ...this.attachments,
                                                    {
                                                        id: `clip-${Date.now()}`,
                                                        kind: 'image',
                                                        name: `screenshot-${new Date().toLocaleTimeString()}.png`,
                                                        mimeType: 'image/png',
                                                        dataBase64: b64,
                                                    },
                                                ];
                                                this.update();
                                            }
                                        });
                                    }
                                }
                            }}
                            onKeyDown={e => {
                                if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') {
                                    void this.backendService.readClipboardImage().then(b64 => {
                                        if (b64 && !this.attachments.some(a => a.dataBase64 === b64)) {
                                            this.attachments = [
                                                ...this.attachments,
                                                {
                                                    id: `clip-${Date.now()}`,
                                                    kind: 'image',
                                                    name: `screenshot-${new Date().toLocaleTimeString()}.png`,
                                                    mimeType: 'image/png',
                                                    dataBase64: b64,
                                                },
                                            ];
                                            this.update();
                                        }
                                    });
                                }
                                if (e.key === 'Enter' && (e.ctrlKey || !e.shiftKey)) {
                                    e.preventDefault();
                                    void this.handleSend();
                                }
                            }}
                        />
                        <div className="aircode-composer-toolbar">
                            <div className="aircode-composer-left">
                                <button
                                    type="button"
                                    className="aircode-icon-btn"
                                    title="Attach Image, Audio, or Video"
                                    onClick={() => this.fileInputRef.current?.click()}
                                >
                                    + Media
                                </button>
                                <button
                                    type="button"
                                    className={`aircode-icon-btn ${this.isRecording ? 'aircode-mic-recording' : ''}`}
                                    title="Record Voice Command"
                                    onClick={() => void this.toggleMicRecording()}
                                >
                                    {this.isRecording ? '⏹ Stop' : '🎙 Mic'}
                                </button>
                                {this.statusMessage && (
                                    <span className="aircode-status-tag">{this.statusMessage}</span>
                                )}
                            </div>
                            {isRunning ? (
                                <button
                                    type="button"
                                    className="aircode-danger-btn"
                                    onClick={() => void this.handleAbort()}
                                >
                                    ■ Stop
                                </button>
                            ) : (
                                <button
                                    type="button"
                                    className="aircode-primary-btn"
                                    onClick={() => void this.handleSend()}
                                >
                                    Send
                                </button>
                            )}
                        </div>
                    </div>
                </div>
            </div>
        );
    }
}
