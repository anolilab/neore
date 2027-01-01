/**
 * Which untrusted content the model had read before it asked for a device
 * call. Computed from the messages the model saw for that step (AI SDK
 * `ToolExecutionOptions.messages`: earlier turns plus this run's tool results)
 * and SIGNED into the envelope, so the page cannot strip it.
 *
 * A non-empty list makes the device's approval prompt warn and refuse "Always
 * allow", and an existing allow rule does not skip the prompt.
 *
 * Fail closed: a tool result is untrusted unless the tool is on the short list
 * of built-ins whose output is our own.
 */
import type { Infer } from "lunorash/server";

import { parseGoalReviewNote } from "../../chat/goals/shared";
import { messagesCarryAttachedText } from "../../chat/lib/attached-text";
import { readCompressedHistory } from "../../chat/lib/compressed-history";
import { isGuestTextPart } from "../../lib/guest-text";
import { isVoiceTranscriptPart } from "../../lib/voice-transcript";
import type { vDeviceTaintSource } from "../validators";

export type DeviceTaintSource = Infer<typeof vDeviceTaintSource>;

/** Built-ins whose result is produced by us or by the user, never third-party text. */
const OWN_OUTPUT_TOOLS: ReadonlySet<string> = new Set([
    "arrangeChats",
    "askUser",
    "canvasAI",
    "checkLimits",
    "createAgent",
    "createDesign",
    "createDocument",
    "createPresentation",
    "dateTime",
    "imageGeneration",
    "keepChatAfterMerge",
    "linkIssue",
    "listCurrencies",
    "listLanguages",
    "musicGeneration",
    "renderUI",
    "requestSecret",
    "saveSecretAsProviderKey",
    "scheduleFollowUp",
    "sendSecret",
    "setMcpServerSecret",
    "taskList",
    "updateDesign",
    "updateDocument",
    "updateProject",
    "updateSlide",
    "videoGeneration",
    "waitForPerson",
]);

const KNOWLEDGE_TOOLS: ReadonlySet<string> = new Set([
    "forget",
    "knowledgeSearch",
    "listChats",
    "procedure_read",
    "remember",
    "searchMemory",
    "searchPastChats",
]);

/**
 * The first field of a `findTools` result that lists connector tools only, no name or description from a server the user
 * added (`chat/lib/tool-discovery.ts`). First, so nothing a server wrote can precede or forge it.
 */
export const OWN_TEXT_FIELD = "ownText";

/** Whether a `findTools` result is marked as our own text. Anything else, a result elided to a placeholder included, is not. */
const isOwnFindToolsResult = (output: unknown): boolean => {
    const value = (output as { value?: unknown } | undefined)?.value;

    return typeof value === "string"
        ? value.startsWith(`${OWN_TEXT_FIELD}: true\n`)
        : (value as Record<string, unknown> | undefined)?.[OWN_TEXT_FIELD] === true;
};

/** The taint one tool result adds; `null` for our own output. */
export const taintOfTool = (toolName: string): DeviceTaintSource | null => {
    if (OWN_OUTPUT_TOOLS.has(toolName)) {
        return null;
    }

    if (toolName.startsWith("device_")) {
        return "device";
    }

    if (toolName.startsWith("mcp_")) {
        return "mcp";
    }

    return KNOWLEDGE_TOOLS.has(toolName) ? "knowledge" : "web";
};

/** `findTools` is judged by its result, which can carry a user-added MCP server's tool names and descriptions; every other tool by its name. */
const taintOfResult = (toolName: string, output: unknown): DeviceTaintSource | null => {
    if (toolName !== "findTools") {
        return taintOfTool(toolName);
    }

    return isOwnFindToolsResult(output) ? null : "mcp";
};

const TAINT_ORDER: ReadonlyArray<DeviceTaintSource> = ["web", "knowledge", "mcp", "device", "files"];

/** The union of taint lists in the stable signed order (a list read from storage may be unsorted or absent). */
export const mergeTaint = (...lists: ReadonlyArray<ReadonlyArray<DeviceTaintSource> | undefined>): DeviceTaintSource[] => {
    const found = new Set(lists.flatMap((list) => list ?? []));

    return TAINT_ORDER.filter((source) => found.has(source));
};

interface MessageLike {
    content?: unknown;
    role?: unknown;
}

/**
 * The taint a goal's instruction row carries: the reviewer's note was written from the round's tool results,
 * so the round that follows is as untrusted as they were. A user message is read, never an assistant one.
 */
const goalNoteTaint = (content: unknown): DeviceTaintSource[] => {
    const texts = Array.isArray(content)
        ? (content as ReadonlyArray<{ text?: unknown; type?: unknown }>).flatMap((part) =>
              part.type === "text" && typeof part.text === "string" ? [part.text] : [],
          )
        : [content];

    return texts
        .flatMap((text) => (typeof text === "string" ? (parseGoalReviewNote(text)?.taintedBy ?? []) : []))
        .filter((source): source is DeviceTaintSource => TAINT_ORDER.includes(source as DeviceTaintSource));
};

/**
 * The taint a message carries for what it stands in for. History compressed to text no longer shows its tool results or
 * attachments; the summary records the sources of what it folded away, and one with no record (compressed before it was kept)
 * is unknown: assume a page was read. A user message may also carry a goal's review note.
 */
const messageStandInTaint = (message: MessageLike): DeviceTaintSource[] => {
    const compressed = readCompressedHistory(message);
    const found = (compressed ? (compressed.taint ?? ["web"]) : []).filter((source): source is DeviceTaintSource =>
        TAINT_ORDER.includes(source as DeviceTaintSource),
    );

    return message.role === "user" ? [...found, ...goalNoteTaint(message.content)] : found;
};

/** The taint of the messages that stand in for what was read earlier (a compressed summary, a goal's review note), never of what is shown. */
export const standInTaint = (messages: ReadonlyArray<MessageLike> | undefined): DeviceTaintSource[] =>
    mergeTaint(...(messages ?? []).map((message) => messageStandInTaint(message)));

/** The marks the server put on a part: they ride as metadata or, once mapped, as options. */
const marksOf = (part: { providerMetadata?: unknown; providerOptions?: unknown }): { commandOutput?: unknown; pageContext?: unknown; runner?: unknown }[] =>
    [part.providerMetadata, part.providerOptions].flatMap(
        (meta) => (meta as { neore?: { commandOutput?: unknown; pageContext?: unknown; runner?: unknown } } | undefined)?.neore ?? [],
    );

/** A text part a coding agent on a paired computer wrote (`HOST_TEXT_MARK`). */
const isHostText = (part: { providerMetadata?: unknown; providerOptions?: unknown }): boolean => marksOf(part).some((marks) => marks.runner === "host");

/** A text part that quotes a web page (`chat/lib/page-context.ts`). */
const isPagePart = (part: { providerMetadata?: unknown; providerOptions?: unknown }): boolean => marksOf(part).some((marks) => marks.pageContext !== undefined);

/**
 * The sorted, de-duplicated taint of a message list. Reads only `role`,
 * `content[].type`, `content[].toolName`, the own-text mark of a `findTools` result, a host-text mark on an assistant text part,
 * a goal's review note or a quoted page in a user message and the summary row of compressed history, so it takes any model-message shape.
 */
export const computeTaint = (messages: ReadonlyArray<MessageLike> | undefined): DeviceTaintSource[] => {
    const found = new Set<DeviceTaintSource>();

    const list = messages ?? [];

    for (const message of list) {
        for (const source of messageStandInTaint(message)) {
            found.add(source);
        }

        if (!Array.isArray(message.content)) {
            continue;
        }

        const parts = message.content as ReadonlyArray<{
            output?: unknown;
            providerMetadata?: unknown;
            providerOptions?: unknown;
            toolName?: unknown;
            type?: unknown;
        }>;

        for (const part of parts) {
            // A guest's note the owner sent on is the guest's words, not the owner's: a call prompted by it is not trusted. Nor is one
            // prompted by a voice note, whose recording may have been left out of this list.
            if (message.role === "user" && (isGuestTextPart(part) || isVoiceTranscriptPart(part))) {
                found.add("files");
            }

            // A page the browser extension attached, or an issue a chat was started on: text strangers wrote, quoted in the owner's message.
            if (message.role === "user" && isPagePart(part)) {
                found.add("web");
            }

            // What a background command printed, quoted in the message that woke the chat (`devices/wake.ts`).
            if (message.role === "user" && marksOf(part).some((marks) => marks.commandOutput === true)) {
                found.add("device");
            }

            if (message.role === "assistant" && part.type === "text" && isHostText(part)) {
                // A coding agent's own text, posted from a paired computer: it read files and command output there.
                found.add("device");
            } else if (part.type === "tool-result" && typeof part.toolName === "string") {
                const taint = taintOfResult(part.toolName, part.output);

                if (taint) {
                    found.add(taint);
                }
            } else if (message.role === "user" && (part.type === "file" || part.type === "image")) {
                found.add("files");
            }
        }
    }

    return TAINT_ORDER.filter((source) => found.has(source));
};

const hasNeoreMark = (holder: { providerMetadata?: unknown; providerOptions?: unknown }): boolean =>
    [holder.providerMetadata, holder.providerOptions].some((meta) => (meta as { neore?: unknown } | undefined)?.neore !== undefined);

/**
 * The taint of {@link computeTaint} for a machine nobody sits at (`transport: "headless"`), where a call runs without anyone seeing it:
 * there, only what the owner typed in this chat is their asking. So a user row also taints when any of its text is marked (a draft from a link, a saved prompt, a
 * suggestion or the browser extension, and an admin's writing: `lib/not-typed-text.ts`; an outside agent's, the app's own), when it was put
 * in front of the model from elsewhere, when it carries a document's text, and when it stands in for folded history, whose marks are gone.
 *
 * The person's own browser (`transport: "extension"`) is judged so too: on a site they allowed for reading, a page opens there without a question.
 *
 * Not for a desktop: its person is shown every call that writes or runs something, whatever the taint. There this would only
 * make a chat that began with a suggestion ask again for each read the person chose to always allow, for as long as the chat lasts.
 */
export const computeUnattendedTaint = (messages: ReadonlyArray<MessageLike & { providerOptions?: unknown }> | undefined): DeviceTaintSource[] => {
    const all = messages ?? [];
    const rows = all.filter((message) => message.role === "user");
    const notAsked =
        // The mark on a message, whoever's: one fetched from another chat (`agent/client/search.ts`).
        all.some((message) => hasNeoreMark({ providerOptions: message.providerOptions })) ||
        messagesCarryAttachedText(rows) ||
        rows.some(
            (row) =>
                readCompressedHistory(row) !== null ||
                (Array.isArray(row.content) && (row.content as ReadonlyArray<Parameters<typeof hasNeoreMark>[0]>).some((part) => hasNeoreMark(part))),
        );

    return mergeTaint(computeTaint(messages), notAsked ? ["files"] : []);
};
