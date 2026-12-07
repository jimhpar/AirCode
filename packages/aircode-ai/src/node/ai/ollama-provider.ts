import { AirCodeSettings, ModelInfo } from '../../common/aircode-protocol';
import {
    ConversationMessage,
    IAIProvider,
    ProviderCallbacks,
    ProviderTurnResult,
    ToolCall,
    ToolDefinition,
} from './provider';

export class OllamaProvider implements IAIProvider {
    async listModels(settings: AirCodeSettings): Promise<ModelInfo[]> {
        const baseUrl = (settings.ollamaUrl || 'http://localhost:11434').replace(/\/+$/, '');
        try {
            const res = await fetch(`${baseUrl}/api/tags`);
            if (!res.ok) {
                return [];
            }
            const data = (await res.json()) as { models?: Array<{ name: string; size?: number }> };
            return (data.models || []).map(m => ({
                id: m.name,
                name: m.name,
                detail: m.size ? `${(m.size / 1e9).toFixed(1)} GB` : undefined,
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
        const baseUrl = (settings.ollamaUrl || 'http://localhost:11434').replace(/\/+$/, '');
        const model = settings.activeModel;
        if (!model) {
            throw new Error('No Ollama model selected. Check that Ollama is running and select a model.');
        }

        const ollamaMessages = [
            { role: 'system', content: systemPrompt },
            ...messages.map(m => {
                if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
                    return {
                        role: 'assistant',
                        content: m.content || '',
                        tool_calls: m.toolCalls.map(tc => ({
                            function: { name: tc.name, arguments: tc.args },
                        })),
                    };
                }
                if (m.role === 'tool') {
                    return { role: 'tool', content: m.content };
                }
                const images = m.attachments?.filter(a => a.kind === 'image').map(a => a.dataBase64);
                if (images && images.length > 0) {
                    return { role: m.role, content: m.content, images };
                }
                return { role: m.role, content: m.content };
            }),
        ];

        const ollamaTools = tools.map(t => ({
            type: 'function',
            function: {
                name: t.name,
                description: t.description,
                parameters: t.parameters,
            },
        }));

        const res = await fetch(`${baseUrl}/api/chat`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: callbacks.signal,
            body: JSON.stringify({
                model,
                messages: ollamaMessages,
                tools: ollamaTools,
                stream: true,
            }),
        });

        if (!res.ok || !res.body) {
            const text = await res.text().catch(() => '');
            throw new Error(`Ollama error (${res.status}): ${text || res.statusText}`);
        }

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let fullText = '';
        const toolCalls: ToolCall[] = [];

        while (true) {
            const { value, done } = await reader.read();
            if (done) {
                break;
            }
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';
            for (const line of lines) {
                if (!line.trim()) {
                    continue;
                }
                try {
                    const chunk = JSON.parse(line) as {
                        message?: {
                            content?: string;
                            tool_calls?: Array<{ function?: { name?: string; arguments?: Record<string, unknown> } }>;
                        };
                    };
                    if (chunk.message?.content) {
                        fullText += chunk.message.content;
                        callbacks.onToken(chunk.message.content);
                    }
                    if (chunk.message?.tool_calls) {
                        for (const tc of chunk.message.tool_calls) {
                            if (tc.function?.name) {
                                toolCalls.push({
                                    id: `ollama-${Date.now()}-${toolCalls.length}`,
                                    name: tc.function.name,
                                    args: tc.function.arguments || {},
                                });
                            }
                        }
                    }
                } catch {
                    // ignore partial JSON line
                }
            }
        }

        return { text: fullText, toolCalls };
    }
}
