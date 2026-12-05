import type {
    CustomPart,
    FilePart,
    ImagePart,
    ReasoningFilePart,
    ReasoningPart,
    ToolApprovalRequest,
    ToolCallPart,
    ToolResultPart,
} from "@ai-sdk/provider-utils";
import type { ModelMessage, TextPart, UIDataTypes, UIMessagePart, UITools } from "ai";

import type { TypedTextOptions } from "../chat/lib/attached-text";
import { typedTextOf } from "../chat/lib/attached-text";
import type { Message, MessageContentParts } from "./validators";

export const DEFAULT_RECENT_MESSAGES = 100;

/** The most rows one copy batch takes off a branched thread's displayed path (`forkPathSlice`, `cloneMessageBatch`). */
export const FORK_PATH_SLICE_MAX = 100;

/**
 * The most file references one copy transaction takes (`cloneMessageBatch`'s `maxFileRefs`). Linking a file reads its whole `chatFiles`
 * row, extracted text included, and writes it back with a higher count, and that row holds up to 2 MB (`MAX_LENGTH.document`). The
 * message rows of a batch can already read 20 MB of the 32 MiB a transaction may read (10 rows of 2 MB, `forkHostThreadRun`), so 4 file
 * rows (8 MB read, 8 MB written) keep the worst case near 28 MB. A batch past it is cut between messages: the copy only costs rounds.
 * Not covered: one message can attach `MAX_ATTACHED_FILES` (20) files, so a single message of 20 full-size extractions could still
 * pass the limit on its own, which a cut between messages cannot help.
 */
export const FORK_COPY_MAX_FILE_REFS = 4;

export const isTool = (message: Message | ModelMessage) =>
    message.role === "tool" || (message.role === "assistant" && Array.isArray(message.content) && message.content.some((c) => c.type === "tool-call"));

export const extractText = (message: Message | ModelMessage) => {
    switch (message.role) {
        case "assistant": {
            if (typeof message.content === "string") {
                return message.content;
            }

            return joinText(message.content) || undefined;
        }
        case "system": {
            return message.content;
        }

        case "user": {
            if (typeof message.content === "string") {
                return message.content;
            }

            return joinText(message.content);
        }
        // we don't extract text from tool messages
        default: {
            break;
        }
    }

    return undefined;
};

/**
 * The `typedText` column: what the person typed into a user message (`typedTextOf`: no attached document or page, no
 * quote, no guest's note, no outside agent's text, no placeholder), which the composer's prompt search indexes
 * (`typed_text_search`). Unset for every other row, for a row with nothing typed, and for a row kept out of search (no
 * `text`), so the index and `text` agree on what is searchable. `text` stays the message as it was sent.
 */
export const typedTextColumn = (message: Message | ModelMessage | undefined, text: string | undefined, options?: TypedTextOptions): string | undefined => {
    if (text === undefined) {
        return undefined;
    }

    const typed = typedTextOf(message as Parameters<typeof typedTextOf>[0], options).trim();

    return typed === "" ? undefined : typed;
};

/**
 * Every text part, joined.
 *
 * The union is written out rather than taken as `{ type: string }[]` because the
 * `p.type === "text"` filter is what narrows `p.text` into existence. ai@7 added
 * `ReasoningFilePart` and `CustomPart` to the assistant content union; neither
 * carries text, but both have to be ACCEPTED here or a whole `message.content`
 * array stops being passable.
 */
export const joinText = (
    parts: (
        | CustomPart
        | UIMessagePart<UIDataTypes, UITools>
        | TextPart
        | ImagePart
        | FilePart
        | ReasoningFilePart
        | ReasoningPart
        | ToolCallPart
        | ToolResultPart
        | MessageContentParts
        | ToolApprovalRequest
    )[],
) =>
    parts
        .filter((p) => p.type === "text")
        .map((p) => p.text)
        .filter(Boolean)
        .join(" ");

export const extractReasoning = (message: Message | ModelMessage) => {
    if (typeof message.content === "string") {
        return undefined;
    }

    return message.content
        .filter((c) => c.type === "reasoning")
        .map((c) => c.text)
        .join(" ");
};

export const DEFAULT_MESSAGE_RANGE = { after: 1, before: 2 };

export const sorted = <T extends { order: number; stepOrder: number }>(messages: T[], order: "asc" | "desc" = "asc"): T[] =>
    messages.toSorted(order === "asc" ? (a, b) => a.order - b.order || a.stepOrder - b.stepOrder : (a, b) => b.order - a.order || b.stepOrder - a.stepOrder);

export type ModelOrMetadata = string | (({ modelId: string } | { model: string }) & { provider: string });

export const getModelName = (embeddingModel: ModelOrMetadata): string => {
    if (typeof embeddingModel === "string") {
        if (embeddingModel.includes("/")) {
            return embeddingModel.split("/").slice(1).join("/");
        }

        return embeddingModel;
    }

    return "modelId" in embeddingModel ? embeddingModel.modelId : embeddingModel.model;
};

export const getProviderName = (embeddingModel: ModelOrMetadata): string => {
    if (typeof embeddingModel === "string") {
        return embeddingModel.split("/", 1).at(0)!;
    }

    return embeddingModel.provider;
};
