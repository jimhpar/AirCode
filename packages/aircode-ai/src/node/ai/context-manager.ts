import { AirCodeProviderType } from '../../common/aircode-protocol';
import { ConversationMessage } from './provider';

/**
 * Context management for the AirCode agent.
 *
 * Instead of blindly keeping the last N messages (which makes the agent "forget"
 * everything older than that window), this builds a token-budgeted context that:
 *   1. Always keeps the very first user turn (the task anchor).
 *   2. Keeps as many of the most recent whole turns as fit the budget.
 *   3. Replaces the dropped middle with a compact textual digest so the model
 *      retains continuity (what was asked, which tools ran, what was found).
 *
 * Trimming happens on whole "turns" (a user message plus every assistant/tool
 * message until the next user message) so provider-specific pairing rules
 * (e.g. Gemini's functionCall/functionResponse pairing) are never broken.
 */

const CHARS_PER_TOKEN = 4;

export interface ContextBudget {
    /** Soft cap on tokens for the conversation (excludes the system prompt). */
    maxTokens: number;
    /** Always keep at least this many of the most recent turns, budget permitting. */
    minRecentTurns: number;
}

/** Per-provider context budgets. Hosted models get large windows; local ones stay lean. */
export function contextBudgetFor(provider: AirCodeProviderType): ContextBudget {
    switch (provider) {
        case 'gemini':
            return { maxTokens: 120_000, minRecentTurns: 4 };
        case 'lm-studio':
            return { maxTokens: 24_000, minRecentTurns: 3 };
        case 'ollama':
            return { maxTokens: 12_000, minRecentTurns: 3 };
        case 'local-gguf':
        default:
            return { maxTokens: 8_000, minRecentTurns: 2 };
    }
}

export function estimateMessageTokens(msg: ConversationMessage): number {
    let chars = (msg.content || '').length;
    if (msg.toolCalls) {
        chars += JSON.stringify(msg.toolCalls).length;
    }
    if (msg.rawParts) {
        chars += JSON.stringify(msg.rawParts).length;
    }
    if (msg.attachments) {
        for (const att of msg.attachments) {
            // base64 payloads are large; count them so images don't silently blow the budget
            chars += att.dataBase64 ? att.dataBase64.length : 0;
        }
    }
    return Math.ceil(chars / CHARS_PER_TOKEN);
}

function estimateTurnTokens(turn: ConversationMessage[]): number {
    return turn.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
}

/** Group a flat message list into turns that each start at a 'user' message. */
function groupIntoTurns(history: ConversationMessage[]): ConversationMessage[][] {
    const turns: ConversationMessage[][] = [];
    for (const msg of history) {
        if (msg.role === 'user' || turns.length === 0) {
            turns.push([msg]);
        } else {
            turns[turns.length - 1].push(msg);
        }
    }
    return turns;
}

/** Build a compact, deterministic digest of dropped turns (no extra model call). */
function digestDroppedTurns(turns: ConversationMessage[][]): string {
    const lines: string[] = [];
    for (const turn of turns) {
        for (const msg of turn) {
            if (msg.role === 'user' && msg.content) {
                lines.push(`- User: ${oneLine(msg.content, 160)}`);
            } else if (msg.role === 'assistant') {
                if (msg.content) {
                    lines.push(`  Assistant: ${oneLine(msg.content, 160)}`);
                }
                if (msg.toolCalls && msg.toolCalls.length > 0) {
                    const names = msg.toolCalls.map(tc => tc.name).join(', ');
                    lines.push(`  Assistant called tools: ${names}`);
                }
            } else if (msg.role === 'tool') {
                lines.push(`  Tool ${msg.toolName || '?'} -> ${oneLine(msg.content, 120)}`);
            }
        }
    }
    const body = lines.join('\n');
    return `[Earlier conversation summary — ${turns.length} older turn(s) were condensed to save context. Key history:]\n${body}`;
}

function oneLine(text: string, max: number): string {
    const flat = text.replace(/\s+/g, ' ').trim();
    return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/**
 * Produce the context window to send to the provider for this turn.
 * Pure function — does not mutate the input history.
 */
export function buildContextWindow(
    history: ConversationMessage[],
    budget: ContextBudget
): ConversationMessage[] {
    if (history.length === 0) {
        return [];
    }

    const total = history.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
    if (total <= budget.maxTokens) {
        return history;
    }

    const turns = groupIntoTurns(history);
    if (turns.length <= 1) {
        return history; // single huge turn — nothing safe to trim
    }

    const anchor = turns[0];
    const anchorTokens = estimateTurnTokens(anchor);

    // Walk from the newest turn backwards, keeping whole turns until the budget is spent.
    const kept: ConversationMessage[][] = [];
    let used = anchorTokens;
    for (let i = turns.length - 1; i >= 1; i--) {
        const turnTokens = estimateTurnTokens(turns[i]);
        const underMin = kept.length < budget.minRecentTurns;
        if (used + turnTokens <= budget.maxTokens || underMin) {
            kept.unshift(turns[i]);
            used += turnTokens;
        } else {
            break;
        }
    }

    const keptCount = kept.length;
    const droppedTurns = turns.slice(1, turns.length - keptCount);

    const result: ConversationMessage[] = [...anchor];
    if (droppedTurns.length > 0) {
        result.push({ role: 'user', content: digestDroppedTurns(droppedTurns) });
    }
    for (const turn of kept) {
        result.push(...turn);
    }
    return result;
}
