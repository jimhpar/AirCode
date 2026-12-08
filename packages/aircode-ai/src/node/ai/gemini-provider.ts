import { GoogleGenAI, HarmBlockThreshold, HarmCategory, Type } from '@google/genai';
import { AirCodeSettings, ModelInfo } from '../../common/aircode-protocol';
import {
    ConversationMessage,
    IAIProvider,
    ProviderCallbacks,
    ProviderTurnResult,
    ToolCall,
    ToolDefinition,
    ToolParamSchema,
} from './provider';

/** Decide whether a Gemini error is worth retrying and how long the server asked us to wait. */
export function classifyGeminiError(message: string): { transient: boolean; dailyQuota: boolean; retryAfterMs?: number } {
    // A per-day quota won't recover by waiting a few seconds.
    const dailyQuota = /PerDay/i.test(message);
    // Note: match whole codes/phrases — a bare "rate" would also match "generateContent" in every error.
    const transient =
        !dailyQuota &&
        /\b(429|500|502|503|504)\b|RESOURCE_EXHAUSTED|UNAVAILABLE|INTERNAL|DEADLINE_EXCEEDED|overloaded|high demand|rate limit|try again later|ECONNRESET|ETIMEDOUT|fetch failed|socket hang up/i.test(
            message
        );
    const m = message.match(/retryDelay"?\s*[:=]\s*"?(\d+(?:\.\d+)?)s/i) || message.match(/retry in (\d+(?:\.\d+)?)\s*s/i);
    const retryAfterMs = m ? Math.ceil(parseFloat(m[1]) * 1000) : undefined;
    return { transient, dailyQuota, retryAfterMs };
}

/** Exponential backoff (2s, 4s, 8s, 16s) with jitter; honours the server's retryDelay, capped at 60s. */
export function retryDelayMs(attempt: number, retryAfterMs?: number): number {
    const backoff = 2000 * 2 ** attempt + Math.floor(Math.random() * 500);
    return Math.min(60_000, Math.max(backoff, retryAfterMs ?? 0));
}

function sleepUnlessAborted(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(new Error('Aborted'));
            return;
        }
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(new Error('Aborted'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

/**
 * Convert a JSON-schema parameter into Gemini's schema format, recursing into
 * arrays and objects (previously everything non-primitive collapsed to STRING,
 * which broke array parameters — including those of MCP tools).
 */
export function toGeminiSchema(schema: ToolParamSchema | undefined): Record<string, unknown> {
    const s = schema || {};
    const rawType = Array.isArray(s.type) ? s.type.find(t => t !== 'null') : s.type;
    const kind = String(rawType || 'string').toLowerCase();
    const out: Record<string, unknown> = {};
    if (s.description) {
        out.description = s.description;
    }
    switch (kind) {
        case 'number':
            out.type = Type.NUMBER;
            break;
        case 'integer':
            out.type = Type.INTEGER;
            break;
        case 'boolean':
            out.type = Type.BOOLEAN;
            break;
        case 'array':
            out.type = Type.ARRAY;
            out.items = toGeminiSchema(s.items || { type: 'string' });
            break;
        case 'object': {
            const props = s.properties || {};
            if (Object.keys(props).length === 0) {
                // Gemini rejects OBJECT schemas without properties; accept a JSON string instead.
                out.type = Type.STRING;
                out.description = `${s.description ? `${s.description} ` : ''}(JSON object as a string)`;
                break;
            }
            out.type = Type.OBJECT;
            out.properties = Object.fromEntries(Object.entries(props).map(([k, v]) => [k, toGeminiSchema(v)]));
            if (s.required && s.required.length > 0) {
                out.required = s.required;
            }
            break;
        }
        default:
            out.type = Type.STRING;
            if (s.enum && s.enum.length > 0) {
                out.enum = s.enum;
                out.format = 'enum';
            }
    }
    return out;
}

const DEFAULT_GEMINI_MODELS: ModelInfo[] = [
    { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash (Recommended)' },
    { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
    { id: 'gemini-2.5-flash-lite', name: 'Gemini 2.5 Flash-Lite' },
];

export class GeminiProvider implements IAIProvider {
    private client: GoogleGenAI | undefined;
    private clientKey = '';

    /** Reuse one SDK client per API key instead of building a new one every turn. */
    private getClient(apiKey: string): GoogleGenAI {
        if (!this.client || this.clientKey !== apiKey) {
            this.client = new GoogleGenAI({ apiKey });
            this.clientKey = apiKey;
        }
        return this.client;
    }

    async listModels(settings: AirCodeSettings): Promise<ModelInfo[]> {
        if (!settings.geminiApiKey.trim()) {
            return DEFAULT_GEMINI_MODELS;
        }
        try {
            const ai = this.getClient(settings.geminiApiKey.trim());
            const pager = await ai.models.list();
            const models: ModelInfo[] = [];
            for await (const m of pager) {
                const id = (m.name || '').replace(/^models\//, '');
                if (!id || !id.includes('gemini') || id.includes('embedding')) {
                    continue;
                }
                models.push({
                    id,
                    name: m.displayName || id,
                });
            }
            return models.length > 0 ? models.slice(0, 20) : DEFAULT_GEMINI_MODELS;
        } catch {
            return DEFAULT_GEMINI_MODELS;
        }
    }

    async generateTurn(
        settings: AirCodeSettings,
        systemPrompt: string,
        messages: ConversationMessage[],
        tools: ToolDefinition[],
        callbacks: ProviderCallbacks
    ): Promise<ProviderTurnResult> {
        const apiKey = settings.geminiApiKey.trim();
        if (!apiKey) {
            throw new Error('Google AI Studio API Key is not set. Please add it in AirCode Settings.');
        }

        const ai = this.getClient(apiKey);
        const modelId = settings.activeModel || 'gemini-2.5-flash';

        const functionDeclarations = tools.map(t => ({
            name: t.name,
            description: t.description,
            parameters: {
                type: Type.OBJECT,
                properties: Object.fromEntries(
                    Object.entries(t.parameters.properties).map(([k, v]) => [k, toGeminiSchema(v)])
                ),
                required: t.parameters.required || [],
            },
        }));

        const contents = this.toGeminiContents(messages);

        const maxRetries = 4;
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            if (callbacks.signal?.aborted) {
                throw new Error('Aborted');
            }
            let emittedText = false; // once text reached the UI, a retry would show it twice
            try {
                const stream = await ai.models.generateContentStream({
                    model: modelId,
                    contents,
                    config: {
                        systemInstruction: systemPrompt,
                        tools: functionDeclarations.length > 0 ? [{ functionDeclarations }] : undefined,
                        safetySettings: [
                            { category: HarmCategory.HARM_CATEGORY_HARASSMENT, threshold: HarmBlockThreshold.BLOCK_NONE },
                            { category: HarmCategory.HARM_CATEGORY_HATE_SPEECH, threshold: HarmBlockThreshold.BLOCK_NONE },
                            { category: HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT, threshold: HarmBlockThreshold.BLOCK_NONE },
                            { category: HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT, threshold: HarmBlockThreshold.BLOCK_NONE },
                        ],
                    },
                });

                let fullText = '';
                const toolCalls: ToolCall[] = [];
                const rawParts: Array<Record<string, unknown>> = [];

                for await (const chunk of stream) {
                    if (callbacks.signal?.aborted) {
                        throw new Error('Aborted');
                    }
                    const candidateParts = chunk.candidates?.[0]?.content?.parts as
                        | Array<Record<string, unknown>>
                        | undefined;
                    if (candidateParts && candidateParts.length > 0) {
                        for (const part of candidateParts) {
                            if (part.thought || part.functionCall || part.thoughtSignature) {
                                rawParts.push(part);
                            }
                            if (part.functionCall) {
                                const fc = part.functionCall as { id?: string; name?: string; args?: Record<string, unknown> };
                                toolCalls.push({
                                    id: fc.id || `gem-${Date.now()}-${toolCalls.length}`,
                                    name: fc.name || 'unknown',
                                    args: fc.args || {},
                                });
                            }
                        }
                    } else if (chunk.functionCalls && chunk.functionCalls.length > 0) {
                        for (const fc of chunk.functionCalls) {
                            toolCalls.push({
                                id: fc.id || `gem-${Date.now()}-${toolCalls.length}`,
                                name: fc.name || 'unknown',
                                args: (fc.args as Record<string, unknown>) || {},
                            });
                            rawParts.push({
                                functionCall: {
                                    name: fc.name,
                                    args: fc.args || {},
                                },
                            });
                        }
                    }
                    if (chunk.text) {
                        if (!fullText) {
                            callbacks.onStatus?.('Responding...');
                        }
                        fullText += chunk.text;
                        emittedText = true;
                        callbacks.onToken(chunk.text);
                    }
                }

                if (fullText) {
                    rawParts.unshift({ text: fullText });
                }

                return { text: fullText, toolCalls, rawParts };
            } catch (err) {
                const msg = String(err);
                if (callbacks.signal?.aborted) {
                    throw err;
                }
                const info = classifyGeminiError(msg);
                if (info.dailyQuota) {
                    throw new Error(
                        'Gemini daily free-tier quota is used up for this model. Switch to another Gemini model or try again tomorrow.'
                    );
                }
                if (info.transient && !emittedText && attempt < maxRetries) {
                    const waitMs = retryDelayMs(attempt, info.retryAfterMs);
                    callbacks.onStatus?.(
                        `Gemini busy — retrying in ${Math.round(waitMs / 1000)}s (attempt ${attempt + 2}/${maxRetries + 1})...`
                    );
                    await sleepUnlessAborted(waitMs, callbacks.signal);
                    continue;
                }
                throw err;
            }
        }

        throw new Error('Gemini request failed after retries.');
    }

    private toGeminiContents(messages: ConversationMessage[]): Array<Record<string, unknown>> {
        const contents: Array<Record<string, unknown>> = [];
        for (const msg of messages) {
            if (msg.role === 'system') {
                continue;
            }
            if (msg.role === 'user') {
                const parts: Array<Record<string, unknown>> = [{ text: msg.content }];
                if (msg.attachments && msg.attachments.length > 0) {
                    for (const att of msg.attachments) {
                        parts.push({
                            inlineData: {
                                mimeType: att.mimeType,
                                data: att.dataBase64,
                            },
                        });
                    }
                }
                contents.push({
                    role: 'user',
                    parts,
                });
            } else if (msg.role === 'assistant') {
                if (msg.rawParts && msg.rawParts.length > 0) {
                    contents.push({ role: 'model', parts: msg.rawParts });
                } else {
                    const parts: Array<Record<string, unknown>> = [];
                    if (msg.content) {
                        parts.push({ text: msg.content });
                    }
                    if (msg.toolCalls) {
                        for (const tc of msg.toolCalls) {
                            parts.push({
                                functionCall: {
                                    name: tc.name,
                                    args: tc.args,
                                },
                            });
                        }
                    }
                    if (parts.length > 0) {
                        contents.push({ role: 'model', parts });
                    }
                }
            } else if (msg.role === 'tool') {
                contents.push({
                    role: 'user',
                    parts: [
                        {
                            functionResponse: {
                                name: msg.toolName || 'tool',
                                response: { result: msg.content },
                            },
                        },
                    ],
                });
            }
        }
        return contents;
    }
}
