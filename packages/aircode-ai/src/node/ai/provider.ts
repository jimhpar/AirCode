import { AirCodeSettings, MediaAttachment, ModelInfo } from '../../common/aircode-protocol';

export interface ToolDefinition {
    name: string;
    description: string;
    parameters: {
        type: 'object';
        properties: Record<string, { type: string; description: string }>;
        required?: string[];
    };
}

export interface ToolCall {
    id: string;
    name: string;
    args: Record<string, unknown>;
}

export interface ConversationMessage {
    role: 'system' | 'user' | 'assistant' | 'tool';
    content: string;
    attachments?: MediaAttachment[];
    toolCalls?: ToolCall[];
    rawParts?: Array<Record<string, unknown>>;
    toolCallId?: string;
    toolName?: string;
}

export interface ProviderTurnResult {
    text: string;
    toolCalls: ToolCall[];
    rawParts?: Array<Record<string, unknown>>;
}

export interface ProviderCallbacks {
    onToken: (text: string) => void;
    onStatus?: (message: string) => void;
    executeTool?: (toolCall: ToolCall) => Promise<string>;
    signal?: AbortSignal;
}

export interface IAIProvider {
    listModels(settings: AirCodeSettings): Promise<ModelInfo[]>;
    generateTurn(
        settings: AirCodeSettings,
        systemPrompt: string,
        messages: ConversationMessage[],
        tools: ToolDefinition[],
        callbacks: ProviderCallbacks
    ): Promise<ProviderTurnResult>;
}
