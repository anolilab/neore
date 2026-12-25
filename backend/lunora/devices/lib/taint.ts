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
    "createAgent",
    "createDesign",
    "createDocument",
    "createPresentation",
    "dateTime",
    "imageGeneration",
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

/** A text part a coding agent on a paired computer wrote (`HOST_TEXT_MARK`); the mark rides as metadata or, once mapped, as options. */
const isHostText = (part: { providerMetadata?: unknown; providerOptions?: unknown }): boolean =>
    [part.providerMetadata, part.providerOptions].some((meta) => (meta as { neore?: { runner?: unknown } } | undefined)?.neore?.runner === "host");

/**
 * The sorted, de-duplicated taint of a message list. Reads only `role`,
 * `content[].type`, `content[].toolName`, the own-text mark of a `findTools` result, a host-text mark on an assistant text part,
 * a goal's review note in a user message and the summary row of compressed history, so it takes any model-message shape.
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
