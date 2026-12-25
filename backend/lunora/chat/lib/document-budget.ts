import { MODEL_LOOKUP, parseCustomModelId, resolveRetiredModelId } from "@neore/ai/models";

import { MAX_EXTRACTED_TEXT_IN_MESSAGE_BYTES } from "../../lib/extracted-text";
import { getModelContextWindow } from "./auto-continue";

/** The share of a model's input context that attached documents may take, leaving the rest to the conversation, tools and the reply. */
export const DOCUMENT_CONTEXT_SHARE = 0.35;

/** Bytes of text per token, as the context estimates use. */
export const BYTES_PER_TOKEN = 4;

/** The context assumed for a model nothing is known about, and for a run whose model is chosen later (Auto): a small one. */
export const UNKNOWN_MODEL_CONTEXT_TOKENS = 60_000;

const bytesFor = (tokens: number): number => Math.floor(tokens * DOCUMENT_CONTEXT_SHARE) * BYTES_PER_TOKEN;

/**
 * The context of one model in tokens: the registry's window; `Infinity` for a custom endpoint, whose context size is not stored (it keeps the
 * message row's budget as it always had, so a self-hosted model does not regress); the small assumed window for any other id.
 */
const contextTokensOf = (modelId: string): number => {
    if (parseCustomModelId(modelId)) {
        return Infinity;
    }

    return MODEL_LOOKUP.has(resolveRetiredModelId(modelId)) ? getModelContextWindow(modelId) : UNKNOWN_MODEL_CONTEXT_TOKENS;
};

export interface DocumentBudgetOptions {
    /** The run's model is chosen later (Auto), so any model of the plan may serve it. */
    auto?: boolean;
    /** Models that may serve the call in place of `modelId` (`FallbackLanguageModel`): the smallest window counts. */
    backupModelIds?: ReadonlyArray<string>;
}

/**
 * The most document text (UTF-8 bytes) one turn puts in the prompt: the smaller of the message row's budget
 * ({@link MAX_EXTRACTED_TEXT_IN_MESSAGE_BYTES}) and {@link DOCUMENT_CONTEXT_SHARE} of the smallest context among the models that may serve
 * the run (the model, its backups). The rest of a long document is read by the agent with `readDocument`. Call it with the run's FINAL model.
 */
export const documentBudgetBytes = (modelId: string | undefined, options: DocumentBudgetOptions = {}): number => {
    if (options.auto || modelId === undefined) {
        return Math.min(MAX_EXTRACTED_TEXT_IN_MESSAGE_BYTES, bytesFor(UNKNOWN_MODEL_CONTEXT_TOKENS));
    }

    const tokens = Math.min(...[modelId, ...(options.backupModelIds ?? [])].map((id) => contextTokensOf(id)));

    return Math.min(MAX_EXTRACTED_TEXT_IN_MESSAGE_BYTES, Number.isFinite(tokens) ? bytesFor(tokens) : MAX_EXTRACTED_TEXT_IN_MESSAGE_BYTES);
};
