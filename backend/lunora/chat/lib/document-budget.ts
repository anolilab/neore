import { MODEL_LOOKUP, resolveRetiredModelId } from "@neore/ai/models";

import { MAX_EXTRACTED_TEXT_IN_MESSAGE_BYTES } from "../../lib/extracted-text";
import { getModelContextWindow } from "./auto-continue";

/** The share of a model's input context that attached documents may take, leaving the rest to the conversation, tools and the reply. */
export const DOCUMENT_CONTEXT_SHARE = 0.35;

/** Bytes of text per token, as the context estimates use. */
export const BYTES_PER_TOKEN = 4;

/** The context assumed for a model the registry does not know: a small one, so a long document is read through `readDocument`. */
export const UNKNOWN_MODEL_CONTEXT_TOKENS = 60_000;

/**
 * The most document text (UTF-8 bytes) one turn puts in the prompt: the smaller of the message row's budget
 * ({@link MAX_EXTRACTED_TEXT_IN_MESSAGE_BYTES}) and {@link DOCUMENT_CONTEXT_SHARE} of the model's context. A model the registry does
 * not know gets {@link UNKNOWN_MODEL_CONTEXT_TOKENS}. The rest of a long document is read by the agent with `readDocument`.
 */
export const documentBudgetBytes = (modelId: string | undefined): number => {
    const known = modelId !== undefined && MODEL_LOOKUP.has(resolveRetiredModelId(modelId));
    const tokens = known ? getModelContextWindow(modelId) : UNKNOWN_MODEL_CONTEXT_TOKENS;

    return Math.min(MAX_EXTRACTED_TEXT_IN_MESSAGE_BYTES, Math.floor(tokens * DOCUMENT_CONTEXT_SHARE) * BYTES_PER_TOKEN);
};
