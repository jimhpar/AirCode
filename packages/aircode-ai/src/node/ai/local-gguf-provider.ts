import { ChildProcess, exec, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { AirCodeSettings, ModelInfo } from '../../common/aircode-protocol';
import {
    ConversationMessage,
    IAIProvider,
    ProviderCallbacks,
    ProviderTurnResult,
    ToolCall,
    ToolDefinition,
} from './provider';

const execAsync = promisify(exec);

interface LlamaSequence {
    dispose: () => void;
}

interface LlamaCache {
    modelPath: string;
    llama: unknown;
    model: { createContext: (opts?: Record<string, unknown>) => Promise<unknown>; dispose: () => Promise<void> };
    context: { getSequence: () => LlamaSequence; dispose: () => Promise<void> };
}

interface VisionServerCache {
    modelPath: string;
    mmprojPath: string;
    port: number;
    proc: ChildProcess;
}

export class LocalGGUFProvider implements IAIProvider {
    private cache: LlamaCache | undefined;
    private visionServer: VisionServerCache | undefined;
    private loadingPromise: Promise<LlamaCache> | undefined;
    private readonly binDir = path.join(os.homedir(), '.aircode', 'bin');

    getLoadedModelPath(): string {
        return this.cache?.modelPath || this.visionServer?.modelPath || '';
    }

    async listModels(settings: AirCodeSettings): Promise<ModelInfo[]> {
        const dir = settings.localModelsDir?.trim();
        if (!dir || !fs.existsSync(dir)) {
            return [];
        }
        const results: ModelInfo[] = [];
        const walk = async (current: string, depth: number): Promise<void> => {
            if (depth > 3) {
                return;
            }
            const entries = await fs.promises.readdir(current, { withFileTypes: true });
            for (const entry of entries) {
                const full = path.join(current, entry.name);
                if (entry.isDirectory()) {
                    await walk(full, depth + 1);
                } else if (
                    entry.isFile() &&
                    entry.name.toLowerCase().endsWith('.gguf') &&
                    !entry.name.toLowerCase().includes('mmproj')
                ) {
                    const stat = await fs.promises.stat(full);
                    results.push({
                        id: full,
                        name: entry.name,
                        detail: `${(stat.size / 1e9).toFixed(1)} GB`,
                    });
                }
            }
        };
        try {
            await walk(dir, 0);
        } catch (err) {
            console.error('[AirCode] Failed to scan .gguf folder:', err);
        }
        return results;
    }

    async ensureLoaded(modelPath: string, onStatus?: (msg: string) => void): Promise<LlamaCache> {
        if (!modelPath || !fs.existsSync(modelPath)) {
            throw new Error(
                'No .gguf model file selected or file not found. Set your Local .gguf Models Folder in Settings.'
            );
        }
        if (this.cache && this.cache.modelPath === modelPath) {
            return this.cache;
        }
        if (this.loadingPromise) {
            const loaded = await this.loadingPromise;
            if (loaded.modelPath === modelPath) {
                return loaded;
            }
        }

        const loadTask = (async (): Promise<LlamaCache> => {
            await this.disposeVisionServer();
            if (this.cache) {
                await this.cache.context.dispose().catch(() => undefined);
                await this.cache.model.dispose().catch(() => undefined);
                this.cache = undefined;
            }
            onStatus?.(`Loading offline model ${path.basename(modelPath)}...`);
            const dynamicImport = new Function('specifier', 'return import(specifier)') as (
                specifier: string
            ) => Promise<Record<string, unknown>>;
            const nodeLlama = await dynamicImport('node-llama-cpp');
            const getLlama = nodeLlama.getLlama as (opts?: Record<string, unknown>) => Promise<{
                loadModel: (opts: { modelPath: string }) => Promise<LlamaCache['model']>;
            }>;

            let llama = await getLlama();
            let model = await llama.loadModel({ modelPath });
            let context: LlamaCache['context'] | undefined;

            for (const opts of [{ contextSize: { min: 1024, max: 8192 } }, {}]) {
                try {
                    context = (await model.createContext(opts)) as LlamaCache['context'];
                    break;
                } catch {
                    // try next option
                }
            }

            if (!context) {
                await model.dispose().catch(() => undefined);
                onStatus?.('GPU VRAM full — loading in System RAM...');
                llama = await getLlama({ gpu: false });
                model = await llama.loadModel({ modelPath });
                context = (await model.createContext({ contextSize: 4096 })) as LlamaCache['context'];
            }
            this.cache = { modelPath, llama, model, context };
            return this.cache;
        })();

        this.loadingPromise = loadTask;
        try {
            return await loadTask;
        } finally {
            this.loadingPromise = undefined;
        }
    }

    async generateTurn(
        settings: AirCodeSettings,
        systemPrompt: string,
        messages: ConversationMessage[],
        tools: ToolDefinition[],
        callbacks: ProviderCallbacks
    ): Promise<ProviderTurnResult> {
        const modelPath = settings.activeModel;
        const hasImages = messages.some(m => m.attachments?.some(a => a.kind === 'image'));

        if (hasImages) {
            return this.generateVisionTurn(modelPath, systemPrompt, messages, callbacks);
        }

        const loaded = await this.ensureLoaded(modelPath, callbacks.onStatus);

        const dynamicImport = new Function('specifier', 'return import(specifier)') as (
            specifier: string
        ) => Promise<Record<string, unknown>>;
        const nodeLlama = await dynamicImport('node-llama-cpp');
        const LlamaChatSession = nodeLlama.LlamaChatSession as new (opts: Record<string, unknown>) => {
            setChatHistory: (history: Array<Record<string, unknown>>) => void;
            prompt: (text: string, opts?: Record<string, unknown>) => Promise<string>;
        };
        const defineChatSessionFunction = nodeLlama.defineChatSessionFunction as (
            def: Record<string, unknown>
        ) => unknown;

        const sequence = loaded.context.getSequence();
        try {
            const session = new LlamaChatSession({
                contextSequence: sequence,
                systemPrompt,
            });

            const { priorHistory, currentPrompt } = this.buildSessionHistory(messages);
            if (priorHistory.length > 0 && typeof session.setChatHistory === 'function') {
                session.setChatHistory(priorHistory);
            }

            const capturedCalls: ToolCall[] = [];
            const callCounts = new Map<string, number>();
            const functions: Record<string, unknown> = {};
            for (const t of tools) {
                functions[t.name] = defineChatSessionFunction({
                    description: t.description,
                    params: t.parameters,
                    handler: async (args: Record<string, unknown>) => {
                        const callKey = `${t.name}:${JSON.stringify(args || {})}`;
                        const count = (callCounts.get(callKey) || 0) + 1;
                        callCounts.set(callKey, count);
                        if (count > 2) {
                            return 'This exact tool call was already executed. Do not call it again; use the previous output and respond to the user.';
                        }
                        const tc: ToolCall = {
                            id: `gguf-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                            name: t.name,
                            args: args || {},
                        };
                        if (callbacks.executeTool) {
                            const out = await callbacks.executeTool(tc);
                            return out.slice(0, 2500);
                        }
                        capturedCalls.push(tc);
                        return 'Tool queued for execution.';
                    },
                });
            }

            let startedResponding = false;
            const text = await session.prompt(currentPrompt, {
                functions: tools.length > 0 ? functions : undefined,
                maxTokens: 1536,
                repeatPenalty: {
                    penalty: 1.12,
                    lastTokens: 64,
                    penalizeNewLine: false,
                },
                signal: callbacks.signal,
                onTextChunk: (chunk: string) => {
                    if (!startedResponding) {
                        startedResponding = true;
                        callbacks.onStatus?.('Responding...');
                    }
                    callbacks.onToken(chunk);
                },
            });

            return { text, toolCalls: callbacks.executeTool ? [] : capturedCalls };
        } finally {
            try {
                sequence.dispose();
            } catch {
                // ignore dispose errors
            }
        }
    }

    private findMmprojFile(modelPath: string): string | undefined {
        if (!modelPath || !fs.existsSync(modelPath)) {
            return undefined;
        }
        const dir = path.dirname(modelPath);
        const files = fs.readdirSync(dir).filter(f => {
            const lower = f.toLowerCase();
            return lower.endsWith('.gguf') && lower.includes('mmproj');
        });
        if (files.length === 0) {
            return undefined;
        }
        const base = path.basename(modelPath, '.gguf').toLowerCase();
        const best = files.find(f => base.includes('gemma') && f.toLowerCase().includes('gemma')) || files[0];
        return path.join(dir, best);
    }

    private async ensureLlamaServerBinary(onStatus?: (msg: string) => void): Promise<string> {
        const exePath = path.join(this.binDir, 'llama-server.exe');
        if (fs.existsSync(exePath)) {
            return exePath;
        }
        onStatus?.('Downloading llama.cpp Vision engine (first time only)...');
        await fs.promises.mkdir(this.binDir, { recursive: true });
        const relRes = await fetch('https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=10', {
            headers: { 'User-Agent': 'AirCode-IDE' },
        });
        if (!relRes.ok) {
            throw new Error(`Failed to fetch llama.cpp releases (${relRes.status}).`);
        }
        const releases = (await relRes.json()) as Array<{
            assets?: Array<{ name: string; browser_download_url: string }>;
        }>;
        const assets = releases.flatMap(r => r.assets || []);
        const asset =
            assets.find(a => /win-vulkan-x64\.zip$/i.test(a.name)) ||
            assets.find(a => /win-cpu-x64\.zip$/i.test(a.name)) ||
            assets.find(a => /win.*x64\.zip$/i.test(a.name) && !/cudart/i.test(a.name));
        if (!asset) {
            throw new Error('Could not find Windows x64 llama-server release asset.');
        }

        const zipPath = path.join(this.binDir, 'llama-bin.zip');
        const dlRes = await fetch(asset.browser_download_url, {
            headers: { 'User-Agent': 'AirCode-IDE' },
        });
        if (!dlRes.ok) {
            throw new Error(`Failed to download ${asset.name} (${dlRes.status}).`);
        }
        const arrBuf = await dlRes.arrayBuffer();
        await fs.promises.writeFile(zipPath, Buffer.from(arrBuf));
        onStatus?.('Extracting Vision engine...');
        await execAsync(
            `powershell -NoProfile -Command "Expand-Archive -Path '${zipPath}' -DestinationPath '${this.binDir}' -Force"`
        );
        await fs.promises.unlink(zipPath).catch(() => undefined);

        if (!fs.existsSync(exePath)) {
            const nested = this.findFileRecursive(this.binDir, 'llama-server.exe');
            if (nested) {
                return nested;
            }
            throw new Error('llama-server.exe not found after extraction.');
        }
        return exePath;
    }

    private findFileRecursive(dir: string, filename: string): string | undefined {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                const found = this.findFileRecursive(full, filename);
                if (found) {
                    return found;
                }
            } else if (entry.name.toLowerCase() === filename.toLowerCase()) {
                return full;
            }
        }
        return undefined;
    }

    private async disposeVisionServer(): Promise<void> {
        if (this.visionServer) {
            try {
                this.visionServer.proc.kill();
            } catch {
                // ignore
            }
            this.visionServer = undefined;
        }
    }

    private async ensureVisionServer(
        modelPath: string,
        mmprojPath: string,
        onStatus?: (msg: string) => void
    ): Promise<number> {
        if (
            this.visionServer &&
            this.visionServer.modelPath === modelPath &&
            this.visionServer.mmprojPath === mmprojPath &&
            !this.visionServer.proc.killed
        ) {
            return this.visionServer.port;
        }

        if (this.cache) {
            await this.cache.context.dispose().catch(() => undefined);
            await this.cache.model.dispose().catch(() => undefined);
            this.cache = undefined;
        }
        await this.disposeVisionServer();

        const exePath = await this.ensureLlamaServerBinary(onStatus);
        const port = 18432;
        onStatus?.(`Starting Vision server (${path.basename(mmprojPath)})...`);

        const proc = spawn(
            exePath,
            ['--model', modelPath, '--mmproj', mmprojPath, '--port', String(port), '--ctx-size', '8192'],
            { cwd: path.dirname(exePath), stdio: 'ignore' }
        );
        this.visionServer = { modelPath, mmprojPath, port, proc };

        for (let i = 0; i < 60; i++) {
            await new Promise(r => setTimeout(r, 1000));
            try {
                const res = await fetch(`http://127.0.0.1:${port}/health`);
                if (res.ok) {
                    return port;
                }
            } catch {
                // wait for server startup
            }
        }
        throw new Error('Timed out waiting for local llama-server Vision engine to start.');
    }

    private async generateVisionTurn(
        modelPath: string,
        systemPrompt: string,
        messages: ConversationMessage[],
        callbacks: ProviderCallbacks
    ): Promise<ProviderTurnResult> {
        const mmprojPath = this.findMmprojFile(modelPath);
        if (!mmprojPath) {
            throw new Error(
                `No mmproj-*.gguf Vision projector file found in "${path.dirname(modelPath)}". Place the mmproj .gguf file in the same folder as your model.`
            );
        }

        const port = await this.ensureVisionServer(modelPath, mmprojPath, callbacks.onStatus);
        callbacks.onStatus?.('Analyzing image...');

        const visionSystemPrompt = `${systemPrompt}\n\n[VISION INSTRUCTIONS]: Carefully inspect the attached image(s), including sidebars, file explorers, menus, and text. Only describe and quote what is actually visible in the image. Never guess or invent unseen code or boilerplate.`;

        const openAiMessages = [
            { role: 'system', content: visionSystemPrompt },
            ...messages.map(m => {
                const images = m.attachments?.filter(a => a.kind === 'image');
                if (images && images.length > 0) {
                    return {
                        role: m.role === 'tool' ? 'user' : m.role,
                        content: [
                            { type: 'text', text: m.content },
                            ...images.map(img => ({
                                type: 'image_url',
                                image_url: { url: `data:${img.mimeType};base64,${img.dataBase64}` },
                            })),
                        ],
                    };
                }
                return { role: m.role === 'tool' ? 'user' : m.role, content: m.content };
            }),
        ];

        const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: callbacks.signal,
            body: JSON.stringify({
                model: path.basename(modelPath),
                messages: openAiMessages,
                temperature: 0.2,
                stream: true,
            }),
        });

        if (!res.ok || !res.body) {
            const errText = await res.text().catch(() => '');
            throw new Error(`Local Vision server error (${res.status}): ${errText || res.statusText}`);
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let fullText = '';

        while (true) {
            const { value, done } = await reader.read();
            if (done) {
                break;
            }
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';
            for (const rawLine of lines) {
                const line = rawLine.trim();
                if (!line.startsWith('data:')) {
                    continue;
                }
                const payload = line.slice(5).trim();
                if (payload === '[DONE]') {
                    continue;
                }
                try {
                    const chunk = JSON.parse(payload) as {
                        choices?: Array<{ delta?: { content?: string } }>;
                    };
                    const content = chunk.choices?.[0]?.delta?.content;
                    if (content) {
                        fullText += content;
                        callbacks.onToken(content);
                    }
                } catch {
                    // ignore partial SSE
                }
            }
        }

        return { text: fullText, toolCalls: [] };
    }

    private buildSessionHistory(messages: ConversationMessage[]): {
        priorHistory: Array<Record<string, unknown>>;
        currentPrompt: string;
    } {
        const filtered = messages.filter(m => m.role !== 'system');
        if (filtered.length === 0) {
            return { priorHistory: [], currentPrompt: '' };
        }
        const last = filtered[filtered.length - 1];
        const prior = filtered.slice(0, -1);
        const priorHistory: Array<Record<string, unknown>> = [];

        for (const m of prior) {
            if (m.role === 'user') {
                priorHistory.push({ type: 'user', text: m.content });
            } else if (m.role === 'assistant') {
                if (m.content) {
                    priorHistory.push({ type: 'model', response: [m.content] });
                }
            } else if (m.role === 'tool') {
                priorHistory.push({
                    type: 'user',
                    text: `Tool "${m.toolName || 'tool'}" output:\n${m.content}`,
                });
            }
        }

        const currentPrompt =
            last.role === 'tool'
                ? `Tool "${last.toolName || 'tool'}" output:\n${last.content}\n\nContinue based on this result.`
                : last.content;

        return { priorHistory, currentPrompt };
    }
}
