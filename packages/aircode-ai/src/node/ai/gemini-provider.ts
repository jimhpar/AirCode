import { GoogleGenAI, HarmBlockThreshold, HarmCategory, Type } from '@google/genai';
import { AirCodeSettings, ModelInfo } from '../../common/aircode-protocol';
import {
    ConversationMessage,
    IAIProvider,
    ProviderCallbacks,
    ProviderTurnResult,
    ToolCall,
    ToolDefinition,
} from './provider';

const DEFAULT_GEMINI_MODELS: ModelInfo[] = [
    { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash (Recommended)' },
    { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
    { id: 'gemini-2.5-flash-lite', name: 'Gemini 2.5 Flash-Lite' },
];

export class GeminiProvider implements IAIProvider {
    async listModels(settings: AirCodeSettings): Promise<ModelInfo[]> {
        if (!settings.geminiApiKey.trim()) {
            return DEFAULT_GEMINI_MODELS;
        }
        try {
            const ai = new GoogleGenAI({ apiKey: settings.geminiApiKey.trim() });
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

        const ai = new GoogleGenAI({ apiKey });
        const modelId = settings.activeModel || 'gemini-2.5-flash';

        const functionDeclarations = tools.map(t => ({
            name: t.name,
            description: t.description,
            parameters: {
                type: Type.OBJECT,
                properties: Object.fromEntries(
                    Object.entries(t.parameters.properties).map(([k, v]) => [
                        k,
                        {
                            type: v.type === 'number' ? Type.NUMBER : v.type === 'boolean' ? Type.BOOLEAN : Type.STRING,
                            description: v.description,
                        },
                    ])
                ),
                required: t.parameters.required || [],
            },
        }));

        const contents = this.toGeminiContents(messages);

        const maxRetries = 1;
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
            if (callbacks.signal?.aborted) {
                throw new Error('Aborted');
            }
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
                        callbacks.onToken(chunk.text);
                    }
                }

                if (fullText) {
                    rawParts.unshift({ text: fullText });
                }

                return { text: fullText, toolCalls, rawParts };
            } catch (err) {
                const msg = String(err);
                const isTransient =
                    msg.includes('429') ||
                    msg.includes('503') ||
                    msg.toLowerCase().includes('unavailable') ||
                    msg.toLowerCase().includes('high demand') ||
                    msg.toLowerCase().includes('quota') ||
                    msg.toLowerCase().includes('rate');
                if (isTransient && attempt < maxRetries) {
                    const waitMs = 2000;
                    callbacks.onStatus?.('Gemini busy — retrying in 2s...');
                    await new Promise(r => setTimeout(r, waitMs));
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
