import { ChatSessionItem } from '../../common/aircode-protocol';
import { ConversationMessage } from './provider';

/**
 * Persisting the agent's full conversation (including tool calls and tool
 * results) next to a chat session, so reopening the chat restores what the
 * agent read, ran and changed — not just the visible text.
 */

const MAX_TOOL_CONTENT = 20_000;

/** Make history safe and small to store: drop media bytes, cap huge tool outputs. */
export function sanitizeHistoryForStorage(history: ConversationMessage[]): ConversationMessage[] {
    return history.map(msg => {
        const copy: ConversationMessage = { ...msg };
        if (copy.attachments && copy.attachments.length > 0) {
            const names = copy.attachments.map(a => a.name || a.kind).join(', ');
            copy.content = `${copy.content}\n[${copy.attachments.length} attachment(s) were sent here and are not restored: ${names}]`;
            delete copy.attachments;
        }
        if (copy.role === 'tool' && copy.content.length > MAX_TOOL_CONTENT) {
            const head = copy.content.slice(0, 4000);
            const tail = copy.content.slice(-(MAX_TOOL_CONTENT - 4000));
            copy.content = `${head}\n... [tool output shortened when the chat was saved] ...\n${tail}`;
        }
        return copy;
    });
}

/** Fallback: rebuild history from the visible chat text only. */
export function historyFromItems(items: ChatSessionItem[]): ConversationMessage[] {
    return items
        .filter(it => it.kind === 'user' || it.kind === 'assistant')
        .map(it => ({
            role: it.kind === 'user' ? 'user' : 'assistant',
            content: it.text,
        }));
}

/**
 * Use the saved full history only if it matches the visible chat (same number of
 * user messages). A mismatch means the app stopped mid-run or the files are out
 * of sync — then the visible text is the safer source.
 */
export function chooseRestoredHistory(saved: unknown, items: ChatSessionItem[]): { history: ConversationMessage[]; full: boolean } {
    const fallback = { history: historyFromItems(items), full: false };
    if (!Array.isArray(saved) || saved.length === 0) {
        return fallback;
    }
    const valid = saved.every(
        m => m && typeof m === 'object' && typeof m.role === 'string' && typeof m.content === 'string'
    );
    if (!valid) {
        return fallback;
    }
    const savedUsers = (saved as ConversationMessage[]).filter(m => m.role === 'user').length;
    const itemUsers = items.filter(it => it.kind === 'user').length;
    if (savedUsers !== itemUsers) {
        return fallback;
    }
    return { history: saved as ConversationMessage[], full: true };
}
