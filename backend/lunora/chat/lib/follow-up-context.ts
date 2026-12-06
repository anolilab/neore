/**
 * Whether the messages a follow-up was proposed from could have written the request: attached text, a page, a server's or a device's
 * result, a knowledge-base document or a past chat, or anything a summary or a goal's review note folded away. The person's own
 * memories do not count. It reads MESSAGES, so it is applied to the thread's saved rows when the follow-up is created
 * (`chat/follow-ups.ts`): an approved call runs with no messages of its own (`agent/client/tool-approval.ts`), and a verdict the
 * model could carry would be one it could change.
 */
import { computeTaint, standInTaint } from "../../devices/lib/taint";
import { messagesCarryAttachedText } from "./attached-text";

/** Source kinds whose text the person did not write: any of them in the context refuses the call (page, tool output, attached text). */
const UNTRUSTED_SOURCES: ReadonlySet<string> = new Set(["device", "files", "mcp", "web"]);

/** Tool results that count as `knowledge` taint (`devices/lib/taint.ts`), and the ones among them that hold only the person's own memories. */
const KNOWLEDGE_RESULTS: ReadonlySet<string> = new Set(["forget", "knowledgeSearch", "procedure_read", "remember", "searchMemory", "searchPastChats"]);
const OWN_MEMORY_RESULTS: ReadonlySet<string> = new Set(["forget", "remember", "searchMemory"]);

type Messages = Parameters<typeof computeTaint>[0] & Parameters<typeof messagesCarryAttachedText>[0];

const resultToolNames = (messages: ReadonlyArray<{ content?: unknown }>): string[] =>
    messages.flatMap((message) =>
        Array.isArray(message.content)
            ? (message.content as ReadonlyArray<{ toolName?: unknown; type?: unknown }>).flatMap((part) =>
                  part.type === "tool-result" && typeof part.toolName === "string" ? [part.toolName] : [],
              )
            : [],
    );

/**
 * Whether the `knowledge` taint of these messages is only the person's own memories, as the results in view show. A knowledge-base
 * document, a past chat or a learned procedure can carry text someone else wrote. What a summary or a goal's review note stands in
 * for cannot be seen, so any taint they carry refuses (`standInTaint`) before this is asked.
 */
const knowledgeIsOwnMemory = (messages: ReadonlyArray<{ content?: unknown }>): boolean => {
    const names = resultToolNames(messages).filter((name) => KNOWLEDGE_RESULTS.has(name));

    return names.length > 0 && names.every((name) => OWN_MEMORY_RESULTS.has(name));
};

/**
 * Why the person cannot be asked to approve a follow-up from this history, in words for the person, or `undefined` when it read
 * nothing someone else wrote. `attachedFiles`: a file is attached to a message the person sent (its text reaches the model as text,
 * and is named only by the row's `fileIds`).
 */
export const historyProblem = (messages: ReadonlyArray<unknown>, attachedFiles = false): string | undefined => {
    const list = messages as Messages;
    const taint = computeTaint(list);

    if (
        attachedFiles ||
        messagesCarryAttachedText(list) ||
        standInTaint(list).length > 0 ||
        taint.some((source) => UNTRUSTED_SOURCES.has(source)) ||
        (taint.includes("knowledge") && !knowledgeIsOwnMemory(list))
    ) {
        return "This chat holds attached text or content from a page, document or earlier chat, which could have written the request. Ask the person to set it up again in a new chat.";
    }

    return undefined;
};

/** Whether a saved message is the assistant's one that holds the tool call `toolCallId`. */
export const holdsToolCall = (message: unknown, toolCallId: string): boolean => {
    const { content, role } = message as { content?: unknown; role?: unknown };

    return (
        role === "assistant" &&
        Array.isArray(content) &&
        content.some((part: { toolCallId?: unknown; type?: unknown }) => part.type === "tool-call" && part.toolCallId === toolCallId)
    );
};
