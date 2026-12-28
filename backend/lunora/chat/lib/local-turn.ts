/**
 * Pure helpers for persisting a turn the user's BROWSER ran against a
 * `local-browser` endpoint (Ollama / LM Studio on loopback). The server never
 * saw the generation, so everything here treats the reply as the client's
 * claim: text only, bounded, and marked `provider: "local-browser"` so a reader
 * can tell it apart from a run we made. The token counts and times it reports are
 * kept for display under `providerMetadata.neore`, never in the row's `usage`:
 * that column feeds the usage rollups and compaction, which read our own runs.
 *
 * The procedure is `chat/local-models.ts:saveLocalTurn`.
 */
import { parseCustomModelId } from "@neore/ai/models";

import type { Id } from "../../_generated/dataModel";
import type { MutationCtx as MutationContext, QueryCtx as QueryContext } from "../../_generated/server";
import { type NotTypedMarks, userTextContent } from "../../lib/not-typed-text";
import { toStorageRef } from "../../lib/storage-ref";
import { isLocalBrowserProvider, type StoredCustomProvider } from "./custom-providers";
import { cutText } from "../../lib/cut-text";

/** The `provider` stamped on every assistant row a local turn saves. */
export const LOCAL_BROWSER_PROVIDER = "local-browser";

export const MAX_LOCAL_PROMPT_CHARS = 100_000;
export const MAX_LOCAL_REPLY_CHARS = 200_000;
export const MAX_LOCAL_ERROR_CHARS = 500;

const TITLE_MAX_CHARS = 60;
const WHITESPACE_RE = /\s+/g;

/** How the browser's stream ended. */
export type LocalTurnOutcome = "aborted" | "complete" | "failed";

/**
 * A new local thread's title, straight from the prompt. Deliberately NOT the
 * server-side title generator: that sends the prompt to a hosted model, and
 * someone who chose a local model may have chosen it to keep the text off one.
 */
export const deriveLocalThreadTitle = (prompt: string): string => {
    const collapsed = prompt.replaceAll(WHITESPACE_RE, " ").trim();

    if (!collapsed) {
        return "Local chat";
    }

    return collapsed.length > TITLE_MAX_CHARS ? `${collapsed.slice(0, TITLE_MAX_CHARS - 1).trimEnd()}…` : collapsed;
};

/**
 * Resolve `custom:<providerId>/<modelId>` against the caller's own endpoints.
 * Only an enabled `local-browser` endpoint that lists the model qualifies — a
 * save for a server-side model would let the client write replies we never
 * generated under a platform model's name.
 */
export const resolveLocalModel = (
    model: string,
    providers: Readonly<Record<string, StoredCustomProvider>>,
): { error: string } | { modelId: string; providerId: string } => {
    const parsed = parseCustomModelId(model);

    if (!parsed) {
        return { error: "Not a custom endpoint model" };
    }

    const provider = providers[parsed.providerId];

    if (!provider?.enabled || !isLocalBrowserProvider(provider.type)) {
        return { error: "Local endpoint not found or disabled" };
    }

    if ((provider.models ?? []).every((entry) => entry.id !== parsed.modelId)) {
        return { error: "That model is not listed on the local endpoint" };
    }

    return parsed;
};

/** Whether `model` names a `local-browser` endpoint of `providers` — decided by the endpoint's TYPE, never by a model name. */
export const isLocalBrowserModel = (model: string | undefined, providers: Readonly<Record<string, StoredCustomProvider>>): boolean => {
    const parsed = parseCustomModelId(model);

    return parsed !== null && isLocalBrowserProvider(providers[parsed.providerId]?.type);
};

/** A user's custom endpoints — `customAIProviders` is `v.any()` at rest. */
export const loadCustomProviders = async (
    ctx: { db: MutationContext["db"] | QueryContext["db"] },
    userId: string,
): Promise<Record<string, StoredCustomProvider>> => {
    const prefs = await ctx.db
        .query("aiUserPreferences")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .unique();
    const raw = prefs?.customAIProviders;

    return raw && typeof raw === "object" ? (raw as Record<string, StoredCustomProvider>) : {};
};

/** What the browser measured and the local server counted for one reply. Shown, never booked. */
export interface LocalTurnUsage {
    cachedInputTokens?: number;
    completionTokens?: number;
    durationMs?: number;
    promptTokens?: number;
    reasoningTokens?: number;
    ttftMs?: number;
}

/** An image the prompt carries: a stored chat file the caller may attach. */
export interface LocalPromptImage {
    fileId: Id<"chatFiles">;
    mediaType: string;
    storageId: string;
}

export interface LocalTurnInput {
    error?: string;
    modelId: string;
    outcome: LocalTurnOutcome;
    prompt: string;
    reasoning?: string;
    reply: string;
    usage?: LocalTurnUsage;
}

/** `content` with a prompt's images after its text, as a hosted prompt stores them (`agent/client/files.ts#getFile`). */
export const withPromptImages = <PART extends { text: string; type: "text" }>(content: PART[] | string, images: ReadonlyArray<LocalPromptImage>) => {
    if (images.length === 0) {
        return content;
    }

    const texts = typeof content === "string" ? [{ text: content, type: "text" as const }] : content;

    return [
        // A prompt of images alone has no text part.
        ...texts.filter((part) => part.text.trim() !== ""),
        ...images.map(({ mediaType, storageId }) => {
            return { image: toStorageRef(storageId), mediaType, type: "image" as const };
        }),
    ];
};

/** The user row of a local turn. */
export const buildLocalPromptMessage = (prompt: string, notTyped: NotTypedMarks = {}, images: ReadonlyArray<LocalPromptImage> = []) => {
    return {
        ...(images.length > 0 && { fileIds: images.map((image) => image.fileId) }),
        message: { content: withPromptImages(userTextContent(prompt, notTyped), images), role: "user" as const },
        status: "success" as const,
    };
};

/**
 * The assistant row of a local turn. A failed stream keeps whatever text
 * arrived and records the error; an aborted one is a normal reply that ended
 * early.
 */
export const buildLocalReplyMessage = (input: LocalTurnInput) => {
    const reply = cutText(input.reply, MAX_LOCAL_REPLY_CHARS);
    const reasoning = input.reasoning?.trim() ? cutText(input.reasoning, MAX_LOCAL_REPLY_CHARS) : undefined;
    const failed = input.outcome === "failed";
    let finishReason: "error" | "other" | "stop" = "stop";

    if (failed) {
        finishReason = "error";
    } else if (input.outcome === "aborted") {
        finishReason = "other";
    }

    return {
        ...(failed && { error: cutText(input.error?.trim() || "The local model stopped with an error", MAX_LOCAL_ERROR_CHARS) }),
        finishReason,
        message: { content: reply ? [{ text: reply, type: "text" as const }] : [], role: "assistant" as const },
        model: input.modelId,
        provider: LOCAL_BROWSER_PROVIDER,
        // Nothing here bills: credits are deducted by the gateway when it
        // proxies a call, and the per-message cost the UI shows is read
        // from gateway-written metadata (`neoreGateway`) this row never
        // gets. Set server-side, never from client input.
        providerMetadata: { neore: { billed: false, runtime: LOCAL_BROWSER_PROVIDER, ...(input.usage && { usage: input.usage }) } },
        ...(reasoning && { reasoning }),
        status: failed ? ("failed" as const) : ("success" as const),
    };
};

/**
 * The two rows a local turn saves: the user prompt, then the assistant reply
 * in the same `order` (`addMessagesHandler` puts a non-user row at the next
 * `stepOrder`).
 */
export const buildLocalTurnMessages = (input: LocalTurnInput) => [buildLocalPromptMessage(input.prompt), buildLocalReplyMessage(input)];
