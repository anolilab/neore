/**
 * The platform's prompt check for a media send (an image, a video or speech).
 *
 * A chat's text reaches the gateway's content check on every model call (`/internal/model/proxy`). A media prompt does not: the provider's own
 * client takes it. So the HTTP entry points of a media send (`/chat/start` for a media model, `/chat/media`) ask the gateway's
 * `/internal/content-safety` first, with the prompt and the negative prompt, and refuse the send BEFORE anything is saved, claimed, charged
 * or queued. The check is the same dictionary scan the text path uses, so a refusal is the same 400 `BANNED_CONTENT` the web already shows.
 *
 * Fail closed: a check that cannot be made (the binding throws, the gateway answers anything but 204 or the filter's 400) refuses the send
 * with a retryable 503, logged. A media send is a paid provider call; leaving it unscreened when the screen is down would make the screen
 * optional. Nothing was charged or saved, so a retry costs nothing.
 *
 * What is read is what the job sends: the prompt, the negative prompt, and the text of a document attached to the prompt (`savedPromptText`),
 * never an assistant's.
 */
import { internal } from "../../_generated/internal";
import type { ActionCtx as ActionContext } from "../../_generated/server";
import { chatLogger } from "../../lib/logger";
import type { ServiceFetch } from "../../lib/services";
import { fetchWithDeadline } from "../../lib/fetch-timeout";
import { SERVICE_ORIGIN } from "../../lib/services";

/** The gateway's own message for a flagged prompt, used when it sent none (the text path shows the same words). */
export const BANNED_CONTENT_MESSAGE = "Your message contains inappropriate content that cannot be sent.";

export const PROMPT_CHECK_UNAVAILABLE_MESSAGE = "We could not check your prompt right now. Nothing was charged. Please try again in a moment.";

/** The check is a local dictionary scan behind a service binding: a call that takes longer than this is not going to answer. */
const PROMPT_CHECK_TIMEOUT_MS = 5000;

/** Seconds a client waits before retrying a send whose check was unavailable. */
const PROMPT_CHECK_RETRY_AFTER_SECONDS = 5;

export type PromptVerdict = { verdict: "clean" } | { message?: string; verdict: "flagged" } | { verdict: "unavailable" };

/** The texts of a media send that are the person's own words: the prompt and the negative prompt, trimmed, empty ones left out. */
export const mediaPromptTexts = ({ negativePrompt, prompt }: { negativePrompt?: string; prompt?: string }): string[] =>
    [prompt, negativePrompt].map((text) => text?.trim() ?? "").filter((text) => text.length > 0);

/**
 * The saved prompt's text as the job will send it: every text part of the message (the person's words, and the text of a document they
 * attached, which `/chat/start` puts in front of them), except the placeholder an image send with no prompt carries (`imagePromptPart`,
 * known by its tag, not its words): nothing the person wrote. `""` when nothing is left.
 */
export const savedPromptText = (message: { message?: { content?: unknown }; text?: string }): string => {
    const { content } = message.message ?? {};

    if (!Array.isArray(content)) {
        return message.text ?? "";
    }

    return content
        .filter((part) => {
            const candidate = part as { providerOptions?: { neore?: { placeholder?: unknown } }; text?: unknown; type?: unknown } | null;

            return candidate?.type === "text" && typeof candidate.text === "string" && candidate.providerOptions?.neore?.placeholder !== true;
        })
        .map((part) => (part as { text: string }).text)
        .join("\n");
};

/**
 * The most text the gateway's check takes in one request (`services/llm-gateway/src/middleware/input-validation.ts`): over it the gateway
 * answers a 400 that is not its filter's, which would read as "check unavailable" and be retried for ever. Refused here, definitely.
 */
export const MEDIA_PROMPT_CHECK_MAX_CHARS = 100_000;

export const PROMPT_TOO_LONG_MESSAGE = "This prompt is too long to generate from. Shorten it, or attach less text, and try again.";

/** Asks the gateway about `texts` over its service binding. Anything but its clear 204, or the filter's own 400, is `unavailable`. */
export const askGatewayAboutPrompt = async (gateway: ServiceFetch, texts: string[]): Promise<PromptVerdict> => {
    try {
        const response = await fetchWithDeadline(`${SERVICE_ORIGIN.llmGateway}/internal/content-safety`, {
            body: JSON.stringify({
                messages: texts.map((content) => {
                    return { content, role: "user" };
                }),
            }),
            headers: { "Content-Type": "application/json" },
            method: "POST",
            timeoutMs: PROMPT_CHECK_TIMEOUT_MS,
            via: gateway,
        });

        if (response.status === 204) {
            return { verdict: "clean" };
        }

        if (response.status === 400) {
            const body = (await response.json().catch(() => null)) as { error?: unknown; message?: unknown } | null;

            if (body?.error === "BANNED_CONTENT") {
                return { verdict: "flagged", ...(typeof body.message === "string" && { message: body.message }) };
            }
        }

        chatLogger.error("[media-prompt-safety] The content check answered with an unexpected status", { status: response.status });
    } catch (error) {
        chatLogger.error("[media-prompt-safety] The content check could not be reached", { error });
    }

    return { verdict: "unavailable" };
};

/**
 * `undefined` when the send may go on; otherwise the answer that ends it: 400 `BANNED_CONTENT` for a flagged prompt, 503
 * `PROMPT_CHECK_UNAVAILABLE` when the check could not be made. An HTTP action has no `ctx.services`, so the call is an internal action's.
 */
export const refuseUnsafeMediaPrompt = async (context: Pick<ActionContext, "runAction">, texts: string[]): Promise<Response | undefined> => {
    if (texts.length === 0) {
        return undefined;
    }

    if (texts.reduce((total, text) => total + text.length, 0) > MEDIA_PROMPT_CHECK_MAX_CHARS) {
        return Response.json({ error: "PROMPT_TOO_LONG", message: PROMPT_TOO_LONG_MESSAGE }, { status: 400 });
    }

    let verdict: PromptVerdict;

    try {
        verdict = await context.runAction(internal.chat.media_prompt_safety.screenMediaPrompt, { texts });
    } catch (error) {
        chatLogger.error("[media-prompt-safety] The content check action failed", { error });
        verdict = { verdict: "unavailable" };
    }

    if (verdict.verdict === "clean") {
        return undefined;
    }

    if (verdict.verdict === "flagged") {
        return Response.json({ error: "BANNED_CONTENT", message: verdict.message ?? BANNED_CONTENT_MESSAGE }, { status: 400 });
    }

    return Response.json(
        { error: "PROMPT_CHECK_UNAVAILABLE", message: PROMPT_CHECK_UNAVAILABLE_MESSAGE },
        { headers: { "Retry-After": String(PROMPT_CHECK_RETRY_AFTER_SECONDS) }, status: 503 },
    );
};
