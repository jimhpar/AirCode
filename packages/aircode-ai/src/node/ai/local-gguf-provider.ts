import * as fs from 'fs';
import * as path from 'path';
import { AirCodeSettings, ModelInfo } from '../../common/aircode-protocol';
import {
    ConversationMessage,
    IAIProvider,
    ProviderCallbacks,
    ProviderTurnResult,
    ToolCall,
    ToolDefinition,
} from './provider';

interface LlamaSequence {
    dispose: () => void;
}

interface LlamaCache {
    modelPath: string;
    llama: unknown;
    model: { createContext: (opts?: Record<string, unknown>) => Promise<unknown>; dispose: () => Promise<void> };
    context: { getSequence: () => LlamaSequence; dispose: () => Promise<void> };
}

export class LocalGGUFProvider implements IAIProvider {
    private cache: LlamaCache | undefined;
    private loadingPromise: Promise<LlamaCache> | undefined;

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
            const getLlama = nodeLlama.getLlama as () => Promise<{
                loadModel: (opts: { modelPath: string }) => Promise<LlamaCache['model']>;
            }>;

            const llama = await getLlama();
            const model = await llama.loadModel({ modelPath });
            const context = (await model.createContext({ contextSize: 8192 })) as LlamaCache['context'];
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
        const loaded = await this.ensureLoaded(modelPath, callbacks.onStatus);

        const dynamicImport = new Function('specifier', 'return import(specifier)') as (
            specifier: string
        ) => Promise<Record<string, unknown>>;
        const nodeLlama = await dynamicImport('node-llama-cpp');
        const LlamaChatSession = nodeLlama.LlamaChatSession as new (opts: Record<string, unknown>) => {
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

            const capturedCalls: ToolCall[] = [];
            const functions: Record<string, unknown> = {};
            for (const t of tools) {
                functions[t.name] = defineChatSessionFunction({
                    description: t.description,
                    params: t.parameters,
                    handler: async (args: Record<string, unknown>) => {
                        capturedCalls.push({
                            id: `gguf-${Date.now()}-${capturedCalls.length}`,
                            name: t.name,
                            args: args || {},
                        });
                        return 'Tool call queued for AirCode execution.';
                    },
                });
            }

            const promptText = this.formatConversation(messages);
            let startedResponding = false;
            const text = await session.prompt(promptText, {
                functions: tools.length > 0 ? functions : undefined,
                maxTokens: 2048,
                signal: callbacks.signal,
                onTextChunk: (chunk: string) => {
                    if (!startedResponding) {
                        startedResponding = true;
                        callbacks.onStatus?.('Responding...');
                    }
                    callbacks.onToken(chunk);
                },
            });

            return { text, toolCalls: capturedCalls };
        } finally {
            try {
                sequence.dispose();
            } catch {
                // ignore dispose errors
            }
        }
    }

    private formatConversation(messages: ConversationMessage[]): string {
        if (messages.length === 1 && messages[0].role === 'user') {
            return messages[0].content;
        }
        return messages
            .filter(m => m.role !== 'system')
            .map(m => {
                if (m.role === 'tool') {
                    return `[Tool Result (${m.toolName || 'tool'})]:\n${m.content}`;
                }
                return `[${m.role.toUpperCase()}]: ${m.content}`;
            })
            .join('\n\n');
    }
}
