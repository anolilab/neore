/**
 * Whether the messages a follow-up was proposed from could have written the request: text the person did not type, attached text, a page, a server's or a device's
 * result, a knowledge-base document or a past chat, or anything a summary or a goal's review note folded away. The person's own
 * memories do not count. It reads MESSAGES, so it is applied to the thread's saved rows when the follow-up is created
 * (`chat/follow-ups.ts`): an approved call runs with no messages of its own (`agent/client/tool-approval.ts`), and a verdict the
 * model could carry would be one it could change.
 */
import { computeTaint, standInTaint } from "../../devices/lib/taint";
import { hasNotTypedMarks, notTypedMarksOfMessage } from "../../lib/not-typed-text";
import { messageCarriesOutsideAgentText, messagesCarryAttachedText } from "./attached-text";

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
 * Whether an `askUser` answer in these messages carried a file the model was shown. The answer's files are read for the one continuation
 * that answers (`lib/ask-user-files.ts`) and handed to the model as input that is never saved, so what the row keeps is the tool's own
 * output, which names the files that were attached (`attachedFiles`) and those it could not read (`unreadFiles`): a file the model read
 * is one named in the first and not in the second. A saved answer whose output is only text, or whose files were all unread, carried
 * nothing the person did not type. Anything of another shape that names `attachedFiles` counts: fail closed.
 */
const askUserShowedFiles = (messages: ReadonlyArray<{ content?: unknown; role?: unknown }>): boolean =>
    messages.some(
        (message) =>
            message.role === "tool" &&
            Array.isArray(message.content) &&
            (message.content as ReadonlyArray<{ output?: unknown; toolName?: unknown; type?: unknown }>).some((part) => {
                if (part.type !== "tool-result" || part.toolName !== "askUser") {
                    return false;
                }

                const output = part.output as { value?: unknown } | undefined;
                const value = (output?.value ?? output) as string | null | undefined | { attachedFiles?: unknown; unreadFiles?: unknown };

                if (typeof value === "object" && value !== null) {
                    const attached = Array.isArray(value.attachedFiles) ? value.attachedFiles.length : 0;
                    const unread = Array.isArray(value.unreadFiles) ? value.unreadFiles.length : 0;

                    return attached > unread;
                }

                return JSON.stringify(part.output ?? null).includes("attachedFiles");
            }),
    );

/**
 * Why the person cannot be asked to approve a follow-up from this history, in words for the person, or `undefined` when it read
 * nothing someone else wrote. `attachedFiles`: a file is attached to a message the person sent (its text reaches the model as text,
 * and is named only by the row's `fileIds`).
 */
export const historyProblem = (messages: ReadonlyArray<unknown>, attachedFiles = false): string | undefined => {
    const list = messages as Messages;

    // Text that reaches a row as the person's own though they did not type it: a draft from a link, the desktop shell or an extension,
    // an admin's words while acting as the owner (`not-typed-text.ts`), or an outside program's. The row names the owner, so the author
    // check does not see it. Anything unknown in the mark reads as marked.
    if (list.some((message) => hasNotTypedMarks(notTypedMarksOfMessage(message)) || messageCarriesOutsideAgentText(message))) {
        return "Some of what this chat holds was not typed by the person (a draft from a link or an extension, an admin acting for them, or an outside program), so it could have written the request. Ask the person to set it up again in a new chat.";
    }

    // A file the person answered a question with, which the model read but no saved row holds: the answer's text is theirs, the file is not.
    if (askUserShowedFiles(list)) {
        return "An answer in this chat carried an attached file, whose content could have written the request. Ask the person to set it up again in a new chat.";
    }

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
