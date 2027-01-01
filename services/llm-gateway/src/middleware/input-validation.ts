/**
 * Input validation middleware for the LLM Gateway.
 *
 * Validates common fields across internal and future client-facing endpoints:
 * - Model ID format and length
 * - Prompt/system prompt length limits
 * - Backend ID format (for Phase 5 gateway-first entry)
 * - Cinema settings type
 *
 * Applied before route-specific Zod validation to reject obviously bad requests early.
 */
import { isReferenceId, REFERENCE_MEDIA_CAPS } from "@neore/ai/models";
import { isSystemOptimizerStyle, isUserOptimizerStyle } from "@neore/ai/prompts/optimizer";
import { createMiddleware } from "hono/factory";

import type { HonoEnv } from "../env.js";

const MODEL_ID_PATTERN = /^[\w./:@-]+$/;
const MAX_MODEL_ID_LENGTH = 200;
const MAX_PROMPT_LENGTH = 100_000;
const MAX_SYSTEM_PROMPT_LENGTH = 4000;
const LUNORA_ID_PATTERN = /^[\w-]+$/;

/**
 * The prompt routes whose body names no chat model: the backend picks the optimizer's model from the person's own settings. They are not
 * exempt from the rest: the prompt's length, the thread id and (for the two that take one) the style are checked below, and a model one of them
 * does send is checked as anywhere else. Every other route still needs a valid `model`.
 */
const MODEL_LESS_ROUTES: ReadonlySet<string> = new Set([
    "/v1/chat/improve-prompt",
    "/v1/chat/iterate-prompt",
    "/v1/chat/optimize-system-prompt",
    "/v1/prompts/optimize",
]);

/** Returns the error message for a reference URL array, or undefined when it is absent or valid. */
const invalidReferenceUrls = (value: unknown, name: string, max: number): string | undefined => {
    if (value === undefined) {
        return undefined;
    }

    if (!Array.isArray(value) || value.length > max) {
        return `Invalid ${name} payload`;
    }

    for (const url of value) {
        if (typeof url !== "string") {
            return `Invalid ${name} payload`;
        }

        try {
            // eslint-disable-next-line no-new -- constructing the URL is the check: `new URL` throws on a malformed one
            new URL(url);
        } catch {
            return `${name} contains a malformed URL`;
        }
    }

    return undefined;
};

/**
 * The fields each middleware inspects. Every value stays `unknown` because the
 * body is unparsed JSON at this point — the runtime `typeof`/`Array.isArray`
 * guards below are what actually establish the type.
 */
interface InternalRequestBody {
    messages?: unknown;
    modelId?: unknown;
    system?: unknown;
}

interface ChatRequestBody {
    cinemaSettings?: unknown;
    customSystemPrompt?: unknown;
    fileIds?: unknown;
    messageId?: unknown;
    model?: unknown;
    parentId?: unknown;
    prompt?: unknown;
    referenceIds?: unknown;
    referenceImages?: unknown;
    streamingConfig?: unknown;
    style?: unknown;
    threadId?: unknown;
}

/**
 * Validates model ID, prompt lengths, and other stateless input constraints
 * on internal endpoints that receive LLM call parameters.
 */
export const inputValidationMiddleware = createMiddleware<HonoEnv>(async (c, next) => {
    if (c.req.method !== "POST") {
        return next();
    }

    const path = new URL(c.req.url).pathname;

    if (!path.startsWith("/internal/")) {
        return next();
    }

    let body: InternalRequestBody;

    try {
        body = (await c.req.json()) as InternalRequestBody;
    } catch {
        // Let downstream Zod validation handle parse errors
        return next();
    }

    // Validate modelId format (present on all internal routes)
    const modelId = body.modelId as string | undefined;

    if (modelId && (typeof modelId !== "string" || modelId.length > MAX_MODEL_ID_LENGTH || !MODEL_ID_PATTERN.test(modelId))) {
        return c.json({ error: "Invalid model ID" }, 400);
    }

    // Validate system prompt length (/internal/stream and /internal/generate)
    const system = body.system as string | undefined;

    if (system && typeof system === "string" && system.length > MAX_SYSTEM_PROMPT_LENGTH) {
        return c.json({ error: "Custom system prompt exceeds maximum allowed length (4000 characters)" }, 400);
    }

    // Validate messages total content length as a prompt length proxy
    const messages = body.messages as { content?: unknown }[] | undefined;

    if (Array.isArray(messages)) {
        let totalLength = 0;

        for (const message of messages) {
            if (typeof message.content === "string") {
                totalLength += message.content.length;
            } else if (Array.isArray(message.content)) {
                for (const part of message.content) {
                    if (typeof part === "object" && part !== null && "text" in part && typeof (part as { text: unknown }).text === "string") {
                        totalLength += (part as { text: string }).text.length;
                    }
                }
            }

            if (totalLength > MAX_PROMPT_LENGTH) {
                return c.json({ error: "Prompt exceeds maximum allowed length" }, 400);
            }
        }
    }

    return next();
});

/**
 * Validates client-facing chat request fields (for Phase 5 gateway-first entry).
 * Checks backend ID formats, cinema settings, and other client-specific fields.
 *
 * Body-shape handling:
 *   - `/v1/chat/media` posts `{ messageId, streamingConfig: { model, ... } }` —
 *     the chat fields live inside `streamingConfig`. Without unwrapping, every
 *     media request hard-400s on the `body.model` check.
 *   - All other routes post the chat fields at the top level.
 */
export const chatInputValidationMiddleware = createMiddleware<HonoEnv>(async (c, next) => {
    if (c.req.method !== "POST") {
        return next();
    }

    let body: ChatRequestBody;

    try {
        body = (await c.req.json()) as ChatRequestBody;
    } catch {
        return next();
    }

    const path = new URL(c.req.url).pathname;
    const isMediaRoute = path === "/v1/chat/media";

    // For media, validate the envelope's `messageId` and pull chat fields from
    // `streamingConfig`. For every other route, the chat fields are top-level.
    if (isMediaRoute) {
        const messageId = body.messageId as string | undefined;

        if (!messageId || typeof messageId !== "string" || !LUNORA_ID_PATTERN.test(messageId)) {
            return c.json({ error: "Invalid message ID format" }, 400);
        }

        const { streamingConfig } = body;

        if (!streamingConfig || typeof streamingConfig !== "object" || Array.isArray(streamingConfig)) {
            return c.json({ error: "Invalid streamingConfig payload" }, 400);
        }
    }

    const payload: ChatRequestBody = isMediaRoute ? ((body.streamingConfig as ChatRequestBody | undefined) ?? {}) : body;

    // Model ID
    const model = payload.model as string | undefined;
    const canOmitModel = MODEL_LESS_ROUTES.has(path) && model === undefined;

    if (!canOmitModel && (!model || typeof model !== "string" || model.length > MAX_MODEL_ID_LENGTH || !MODEL_ID_PATTERN.test(model))) {
        return c.json({ error: "Invalid model ID" }, 400);
    }

    // Optimizer style: each of the two routes that take one has its own list (the user optimizer's includes `image`, the system one's does not).
    const { style } = payload;

    if (style !== undefined && path === "/v1/chat/improve-prompt" && !(typeof style === "string" && isUserOptimizerStyle(style))) {
        return c.json({ error: "Invalid optimizer style" }, 400);
    }

    if (style !== undefined && path === "/v1/chat/optimize-system-prompt" && !(typeof style === "string" && isSystemOptimizerStyle(style))) {
        return c.json({ error: "Invalid optimizer style" }, 400);
    }

    // Prompt length
    const prompt = payload.prompt as string | undefined;

    if (prompt && typeof prompt === "string" && prompt.length > MAX_PROMPT_LENGTH) {
        return c.json({ error: "Prompt exceeds maximum allowed length" }, 400);
    }

    // Custom system prompt length
    const customSystemPrompt = payload.customSystemPrompt as string | undefined;

    if (customSystemPrompt && typeof customSystemPrompt === "string" && customSystemPrompt.length > MAX_SYSTEM_PROMPT_LENGTH) {
        return c.json({ error: "Custom system prompt exceeds maximum allowed length (4000 characters)" }, 400);
    }

    // Backend ID format checks
    const threadId = payload.threadId as string | undefined;

    if (threadId && threadId !== "default" && !LUNORA_ID_PATTERN.test(threadId)) {
        return c.json({ error: "Invalid thread ID format" }, 400);
    }

    const parentId = payload.parentId as string | undefined;

    if (parentId && !LUNORA_ID_PATTERN.test(parentId)) {
        return c.json({ error: "Invalid parent ID format" }, 400);
    }

    // File IDs format
    const fileIds = payload.fileIds as string[] | undefined;

    if (Array.isArray(fileIds)) {
        for (const fileId of fileIds) {
            if (!LUNORA_ID_PATTERN.test(fileId)) {
                return c.json({ error: `Invalid file ID format: ${fileId}` }, 400);
            }
        }
    }

    // Cinema settings type check
    const { cinemaSettings } = payload;

    if (cinemaSettings !== undefined && (typeof cinemaSettings !== "object" || cinemaSettings === null || Array.isArray(cinemaSettings))) {
        return c.json({ error: "Invalid cinemaSettings format" }, 400);
    }

    // Multi-ref picker images on media routes.
    const referenceError = invalidReferenceUrls(payload.referenceImages, "referenceImages", REFERENCE_MEDIA_CAPS.images);

    if (referenceError) {
        return c.json({ error: referenceError }, 400);
    }

    // The id for each reference image: `file:<id>` or `doc:<id>` (the picker's, a vault row) or `msg:<messageId>:<partIndex>` (an image of
    // the chat's own messages), which the backend resolves against its own rows. Only the shape is checked here (`@neore/ai/models`).
    const { referenceIds } = payload;

    if (
        referenceIds !== undefined &&
        (!Array.isArray(referenceIds) || referenceIds.length > REFERENCE_MEDIA_CAPS.images || referenceIds.some((id) => !isReferenceId(id)))
    ) {
        return c.json({ error: "Invalid referenceIds format" }, 400);
    }

    return next();
});
