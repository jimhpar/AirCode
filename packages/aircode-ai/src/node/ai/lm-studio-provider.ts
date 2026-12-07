import { AirCodeSettings, ModelInfo } from '../../common/aircode-protocol';
import {
    ConversationMessage,
    IAIProvider,
    ProviderCallbacks,
    ProviderTurnResult,
    ToolCall,
    ToolDefinition,
} from './provider';

export class LMStudioProvider implements IAIProvider {
    async listModels(settings: AirCodeSettings): Promise<ModelInfo[]> {
        const baseUrl = (settings.lmStudioUrl || 'http://localhost:1234').replace(/\/+$/, '');
        try {
            const res = await fetch(`${baseUrl}/v1/models`);
            if (!res.ok) {
                return [];
            }
            const data = (await res.json()) as { data?: Array<{ id: string }> };
            return (data.data || []).map(m => ({
                id: m.id,
                name: m.id,
            }));
        } catch {
            return [];
        }
    }

    async generateTurn(
        settings: AirCodeSettings,
        systemPrompt: string,
        messages: ConversationMessage[],
        tools: ToolDefinition[],
        callbacks: ProviderCallbacks
    ): Promise<ProviderTurnResult> {
        const baseUrl = (settings.lmStudioUrl || 'http://localhost:1234').replace(/\/+$/, '');
        const model = settings.activeModel || 'local-model';

        const openAiMessages = [
            { role: 'system', content: systemPrompt },
            ...messages.map(m => {
                if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
                    return {
                        role: 'assistant',
                        content: m.content || null,
                        tool_calls: m.toolCalls.map(tc => ({
                            id: tc.id,
                            type: 'function',
                            function: {
                                name: tc.name,
                                arguments: JSON.stringify(tc.args),
                            },
                        })),
                    };
                }
                if (m.role === 'tool') {
                    return {
                        role: 'tool',
                        tool_call_id: m.toolCallId || 'tool-0',
                        content: m.content,
                    };
                }
                const images = m.attachments?.filter(a => a.kind === 'image');
                if (images && images.length > 0) {
                    return {
                        role: m.role,
                        content: [
                            { type: 'text', text: m.content },
                            ...images.map(img => ({
                                type: 'image_url',
                                image_url: { url: `data:${img.mimeType};base64,${img.dataBase64}` },
                            })),
                        ],
                    };
                }
                return { role: m.role, content: m.content };
            }),
        ];

        const openAiTools = tools.map(t => ({
            type: 'function',
            function: {
                name: t.name,
                description: t.description,
                parameters: t.parameters,
            },
        }));

        const res = await fetch(`${baseUrl}/v1/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: callbacks.signal,
            body: JSON.stringify({
                model,
                messages: openAiMessages,
                tools: openAiTools,
                stream: true,
            }),
        });

        if (!res.ok || !res.body) {
            const text = await res.text().catch(() => '');
            throw new Error(`LM Studio error (${res.status}): ${text || res.statusText}`);
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let fullText = '';
        const partialCalls = new Map<number, { id: string; name: string; argsRaw: string }>();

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
                        choices?: Array<{
                            delta?: {
                                content?: string;
                                tool_calls?: Array<{
                                    index?: number;
                                    id?: string;
                                    function?: { name?: string; arguments?: string };
                                }>;
                            };
                        }>;
                    };
                    const delta = chunk.choices?.[0]?.delta;
                    if (delta?.content) {
                        fullText += delta.content;
                        callbacks.onToken(delta.content);
                    }
                    if (delta?.tool_calls) {
                        for (const tc of delta.tool_calls) {
                            const idx = tc.index ?? 0;
                            const entry = partialCalls.get(idx) || {
                                id: tc.id || `lms-${Date.now()}-${idx}`,
                                name: '',
                                argsRaw: '',
                            };
                            if (tc.id) {
                                entry.id = tc.id;
                            }
                            if (tc.function?.name) {
                                entry.name += tc.function.name;
                            }
                            if (tc.function?.arguments) {
                                entry.argsRaw += tc.function.arguments;
                            }
                            partialCalls.set(idx, entry);
                        }
                    }
                } catch {
                    // ignore malformed SSE chunk
                }
            }
        }

        const toolCalls: ToolCall[] = [];
        for (const entry of partialCalls.values()) {
            let parsedArgs: Record<string, unknown> = {};
            try {
                parsedArgs = entry.argsRaw ? JSON.parse(entry.argsRaw) : {};
            } catch {
                parsedArgs = {};
            }
            toolCalls.push({ id: entry.id, name: entry.name, args: parsedArgs });
        }

        return { text: fullText, toolCalls };
    }
}
