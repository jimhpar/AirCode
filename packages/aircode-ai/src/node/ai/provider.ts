import { AirCodeSettings, MediaAttachment, ModelInfo } from '../../common/aircode-protocol';

/** JSON-schema subset used for tool parameters (supports nested arrays and objects). */
export interface ToolParamSchema {
    /** 'string' | 'number' | 'integer' | 'boolean' | 'array' | 'object' (MCP servers may send a type list). */
    type?: string | string[];
    description?: string;
    items?: ToolParamSchema;
    properties?: Record<string, ToolParamSchema>;
    required?: string[];
    enum?: string[];
}

export interface ToolDefinition {
    name: string;
    description: string;
    parameters: {
        type: 'object';
        properties: Record<string, ToolParamSchema>;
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
