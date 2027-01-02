import { ANONYMOUS_FREE_MODEL } from "@neore/ai/constants";
import { enabledModelOf, MODEL_LOOKUP, REFERENCE_MEDIA_CAPS, resolveRetiredModelId } from "@neore/ai/models";
import type { CinemaSettings } from "@neore/ai/types/cinema";
import { stripHiddenText } from "@neore/ai/utils";
import type { HttpActionCtx } from "lunorash/server";
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Id } from "../_generated/dataModel";
import { isHostRunThread } from "../acp/lib/host-thread";
import { isRerunId } from "../acp/lib/stopped-turn";
import { getFile } from "../agent/client";
import { ATTACH_WINDOW_EXPIRED_MESSAGE, attachCountWithinCap, attachWindowOpen, isAttachWindowExpired, MAX_ATTACHED_FILES } from "../agent/file-attach-claim";
import { requestSignIn, requestSignInIsGrant } from "../auth/lib/request-sign-in";
import { signInMarks } from "./lib/sign-in-marks";
import { getCurrentUserInternal } from "../auth/lib/helper";
import type { BetterAuthUser } from "../auth/lib/types";
import { MAX_CHAT_SEND_BODY_BYTES } from "./lib/body-limits";
import { pausedSendRefusal } from "./lib/pause-gate-http";
import { assertPaidModel } from "./lib/enabled-model";
import { MEDIA_RUN_STAMP_MAX_IMAGES } from "./lib/media-run-stamp";
import { isMessageReferenceKind, mergeReferences, splitReferences } from "./reference-message";
import { OWNER_REQUEST_OPEN_CODE } from "./lib/owner-guard-codes";
import { readSessionOrganization, sessionOrganizationArgs } from "./lib/session-organization";
import { signedReadUrl } from "../lib/storage-read";
import type { Signer } from "../lib/storage-sign";
import { httpScheduler } from "../lib/http-scheduler";
import { enqueueJob } from "../lib/job-queue";
import { inShard } from "../lib/http-shard";
import { chatLogger } from "../lib/logger";
import { getUserTier } from "../lib/rate-limiter";
import { readSignedBody } from "../lib/sign-request";
import { threadShardFor } from "../lib/thread-shard";
import { THREAD_LOCKED_CODE } from "../lib/thread-lock";
import { parseSkillCommand } from "../skills/slash-command";
import { clampGoalEffort, GOAL_TEXT_MAX } from "./goals/shared";
import { vGoalRunConfig } from "./goals/validators";
import type { ChargeReceipt } from "./lib/charge-receipt";
import { chargeDailyLimit, type DailyLimitKind, refundDailyLimit } from "./lib/daily-limit";
import { NO_SERVICE_FETCH } from "../lib/services";
import getAgent from "./lib/get-agent";
import { capTitlePrompt, fileOnlyPromptPart, imagePromptPart } from "./lib/first-user-prompt";
import { isRecording, parseVoiceTranscript, storedTranscriptOf, textBesideNote, voiceNoteTextOf, voiceTranscriptPart } from "./lib/voice-note";
import { mediaPromptTexts, refuseUnsafeMediaPrompt, savedPromptText } from "./lib/media-prompt-safety";
import { refundMediaCharge } from "./media-refund";
import type { StartTitleJob } from "./lib/start-title-jobs";
import { mediaThreadTitle, startTitleJobs } from "./lib/start-title-jobs";
import {
    hasNotTypedMarks,
    mergeNotTypedMarks,
    type NotTypedMarks,
    notTypedMarksOfDraftFrom,
    notTypedMarksOfMessage,
    parseNotTypedDraft,
    withNotTypedMarks,
} from "../lib/not-typed-text";
import { isVoiceTranscriptPart } from "../lib/voice-transcript";
import { splitAttachedParts } from "../lib/attached-parts";
import {
    promptOriginOf,
    attachmentContentPart,
    guestNoteIdOfMessage,
    guestTextPart,
    outsideAgentTextPart,
    unreadDocumentPart,
    withOrigin,
} from "./lib/attached-text";
import { type ExtractedDocument, readDocumentTexts } from "../lib/extracted-text";
import { eligibleBackupModels, supportsBackupFallback } from "./lib/backup-model";
import { documentBudgetBytes, type DocumentBudgetOptions } from "./lib/document-budget";
import { unsendableGuestText } from "./lib/guest-link-store";
import { formatPageContextPart, parsePageContext } from "./lib/page-context";
import type { ChatStartRequest, StartClaim } from "./start-claim";
import { chatStartFingerprint, isValidClientMessageId, startChargeKey } from "./start-claim";
import { maskContentParts, sharedBatchMaskFor } from "./lib/shared-thread-mask";
import { createStreamToken } from "./streaming/persistent/stream-token";
import { parseSentDraft } from "../drafts/store";

const SAFE_TOKEN_RE = /^[\w-]+$/;

/**
 * Validates if a string looks like a valid document ID format.
 * Document IDs are URL-safe tokens (checked against SAFE_TOKEN_RE).
 */
const isValidDocumentIdFormat = (id: string): boolean => typeof id === "string" && id.length > 0 && SAFE_TOKEN_RE.test(id);

/**
 * A thrown value's `message`, without asserting it is an `Error`.
 *
 * `getCurrentUserInternal` rejects with plain `{ message }` objects as well as real
 * `Error`s, and the handlers below only branch on the text — so read the field
 * structurally and hand back `""` when there is none, rather than typing every
 * `catch` binding `any` just to reach `.message`.
 */
const errorMessageOf = (error: unknown): string =>
    typeof error === "object" && error !== null && "message" in error && typeof error.message === "string" ? error.message : "";

/**
 * The caught error, when it is a `LunoraError` the client may see verbatim.
 *
 * `LunoraError` covers internal failures too, and these handlers
 * build their own JSON bodies — so nothing else would redact an INTERNAL
 * message on its way out. The 5xx codes are exactly the ones the catalog marks
 * internal, so the status is the cheapest correct filter.
 */
const userFacingError = (error: unknown): LunoraError | undefined => (error instanceof LunoraError && error.status < 500 ? error : undefined);

/** True when the auth failure is a stale/expired session rather than a genuine error. */
const isStaleSessionError = (error: unknown): boolean => {
    const message = errorMessageOf(error);

    return message.includes("OIDC token") || message.includes("token claim");
};

// HTTP action for prompt improvement (wrapper around the action)
export const improvePromptHttpAction = async (context: HttpActionCtx, request: Request) => {
    // Parse the request body
    const { improvementInstructions, prompt, style, threadId } = v
        .object({
            improvementInstructions: v.optional(v.string()),
            prompt: v.string(),
            style: v.optional(v.string()),
            threadId: v.optional(v.string()),
        })
        .parse(await request.json());

    if (!prompt) {
        return Response.json(
            { error: "Missing prompt" },
            {
                headers: { "Content-Type": "application/json" },
                status: 400,
            },
        );
    }

    // Validate threadId format if provided
    if (threadId && !isValidDocumentIdFormat(threadId)) {
        return Response.json(
            { error: "Invalid thread ID format" },
            {
                headers: { "Content-Type": "application/json" },
                status: 400,
            },
        );
    }

    // Get authenticated user
    let user: BetterAuthUser | undefined;

    try {
        user = await getCurrentUserInternal(context);
    } catch (error) {
        // Handle OIDC token verification errors - might be stale session
        if (isStaleSessionError(error)) {
            return Response.json(
                {
                    error: "SESSION_EXPIRED",
                    message: "Your session has expired. Please refresh the page and try again.",
                },
                { headers: { "Content-Type": "application/json" }, status: 401 },
            );
        }

        // Re-throw other errors
        throw error;
    }

    if (!user) {
        return Response.json({ error: "Not authenticated", message: "User not found" }, { headers: { "Content-Type": "application/json" }, status: 401 });
    }

    const userId = user._id;

    if (!userId) {
        return Response.json(
            { error: "User ID is required", message: "User ID not found in session" },
            { headers: { "Content-Type": "application/json" }, status: 401 },
        );
    }

    // From the sign-in, never from the body: the space a thread with none of its own is read in, and the one whose model list applies.
    const sessionOrganization = sessionOrganizationArgs(await readSessionOrganization(context, userId));

    try {
        const result = await context.runAction(internal.chat.functions.improvePrompt, {
            improvementInstructions,
            ...sessionOrganization,
            prompt,
            style,
            threadId,
            userId,
            userPlan: getUserTier({ plan: user.plan ?? null }) === "premium" ? "premium" : "free",
        });

        return Response.json(result, {
            headers: { "Content-Type": "application/json" },
            status: 200,
        });
    } catch (error) {
        chatLogger.error("Error improving prompt:", error);

        return respondWithUserError(error, "Failed to improve prompt");
    }
};

const respondWithUserError = (error: unknown, fallback: string) => {
    const userError = userFacingError(error);

    if (userError) {
        const data = userError.data as { kind?: string; message?: string; retryAfter?: number } | undefined;

        if (data?.kind === "RateLimitError") {
            return Response.json(
                { error: data.message ?? "Rate limit exceeded", kind: "RateLimitError", retryAfter: data.retryAfter },
                { headers: { "Content-Type": "application/json" }, status: 429 },
            );
        }

        // The refusal's own 4xx (a model filter that allows no model, unreadable settings): a 500 reads as transient and is retried.
        return Response.json({ error: userError.message }, { headers: { "Content-Type": "application/json" }, status: userError.status });
    }

    return Response.json({ error: fallback }, { headers: { "Content-Type": "application/json" }, status: 500 });
};

const authenticateOptimizerRequest = async (
    context: HttpActionCtx,
): Promise<Response | { sessionOrganization: ReturnType<typeof sessionOrganizationArgs>; userId: string; userPlan?: "free" | "premium" }> => {
    let user: BetterAuthUser | undefined;

    try {
        user = await getCurrentUserInternal(context);
    } catch (error) {
        if (isStaleSessionError(error)) {
            return Response.json(
                { error: "SESSION_EXPIRED", message: "Your session has expired. Please refresh the page and try again." },
                { headers: { "Content-Type": "application/json" }, status: 401 },
            );
        }

        throw error;
    }

    if (!user) {
        return Response.json({ error: "Not authenticated" }, { headers: { "Content-Type": "application/json" }, status: 401 });
    }

    const userId = user._id;

    if (!userId) {
        return Response.json({ error: "User ID is required" }, { headers: { "Content-Type": "application/json" }, status: 401 });
    }

    return {
        sessionOrganization: sessionOrganizationArgs(await readSessionOrganization(context, userId)),
        userId,
        userPlan: getUserTier({ plan: user.plan ?? null }) === "premium" ? "premium" : "free",
    };
};

/** HTTP action: optimize a system prompt (new feature). */
export const optimizeSystemPromptHttpAction = async (context: HttpActionCtx, request: Request) => {
    const { improvementInstructions, modelId, prompt, style, threadId } = v
        .object({
            improvementInstructions: v.optional(v.string()),
            modelId: v.optional(v.string()),
            prompt: v.string(),
            style: v.optional(v.string()),
            threadId: v.optional(v.string()),
        })
        .parse(await request.json());

    if (!prompt) {
        return Response.json({ error: "Missing prompt" }, { headers: { "Content-Type": "application/json" }, status: 400 });
    }

    if (threadId && !isValidDocumentIdFormat(threadId)) {
        return Response.json({ error: "Invalid thread ID format" }, { headers: { "Content-Type": "application/json" }, status: 400 });
    }

    const auth = await authenticateOptimizerRequest(context);

    if (auth instanceof Response) {
        return auth;
    }

    try {
        const result = await context.runAction(internal.chat.functions.optimizeSystemPrompt, {
            improvementInstructions,
            modelId,
            ...auth.sessionOrganization,
            prompt,
            style,
            threadId,
            userId: auth.userId,
            userPlan: auth.userPlan,
        });

        return Response.json(result, { headers: { "Content-Type": "application/json" }, status: 200 });
    } catch (error) {
        chatLogger.error("Error optimizing system prompt:", error);

        return respondWithUserError(error, "Failed to optimize system prompt");
    }
};

/** HTTP action: iterate on a previously optimized prompt. */
export const iteratePromptHttpAction = async (context: HttpActionCtx, request: Request) => {
    const { iterateInput, lastOptimizedPrompt, mode, threadId } = v
        .object({
            iterateInput: v.optional(v.string()),
            lastOptimizedPrompt: v.string(),
            mode: v.optional(v.union(v.literal("user"), v.literal("system"))),
            threadId: v.optional(v.string()),
        })
        .parse(await request.json());

    if (!lastOptimizedPrompt) {
        return Response.json({ error: "Missing lastOptimizedPrompt" }, { headers: { "Content-Type": "application/json" }, status: 400 });
    }

    if (!iterateInput) {
        return Response.json({ error: "Missing iterateInput" }, { headers: { "Content-Type": "application/json" }, status: 400 });
    }

    if (threadId && !isValidDocumentIdFormat(threadId)) {
        return Response.json({ error: "Invalid thread ID format" }, { headers: { "Content-Type": "application/json" }, status: 400 });
    }

    const auth = await authenticateOptimizerRequest(context);

    if (auth instanceof Response) {
        return auth;
    }

    try {
        const result = await context.runAction(internal.chat.functions.iteratePrompt, {
            iterateInput,
            lastOptimizedPrompt,
            mode,
            ...auth.sessionOrganization,
            threadId,
            userId: auth.userId,
            userPlan: auth.userPlan,
        });

        return Response.json(result, { headers: { "Content-Type": "application/json" }, status: 200 });
    } catch (error) {
        chatLogger.error("Error iterating prompt:", error);

        return respondWithUserError(error, "Failed to iterate prompt");
    }
};

/**
 * Gateway-first entry point for chat requests.
 *
 * Called by the LLM Gateway after it has validated input, checked content safety,
 * and applied rate limiting. This endpoint performs auth, creates the thread/message,
 * schedules the background agent, and returns stream metadata.
 *
 * Auth: HMAC (gateway) + Authorization header (user JWT forwarded by gateway).
 *
 * POST /chat/start.
 */
export const chatStartHttpAction = async (context: HttpActionCtx, request: Request) => {
    // Verify HMAC — proves the request came from the gateway
    const signingSecret = process.env.LLM_GATEWAY_SIGNING_SECRET;

    if (!signingSecret) {
        return Response.json({ error: "Gateway not configured" }, { status: 500 });
    }

    const signed = await readSignedBody(request, signingSecret, MAX_CHAT_SEND_BODY_BYTES);

    if (signed.status === "too_large") {
        return Response.json({ error: "Request body too large" }, { status: 413 });
    }

    if (signed.status === "invalid") {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
    }

    // Parse request body (already validated by gateway)
    const body = JSON.parse(new TextDecoder().decode(signed.body)) as ChatStartBody;

    return await runChatStart(context, body, signingSecret);
};

/** The `/chat/start` request body. Also built by the public API's chat route. */
export interface ChatStartBody {
    /** New thread only: each send routes to a model the gateway picks (`chat/lib/auto-model.ts`). An existing thread keeps its own setting. */
    autoModel?: boolean;
    cinemaSettings?: CinemaSettings;
    /**
     * The client's own id for this send (`chat/start-claim.ts`), so a resend after an ambiguous failure saves nothing
     * twice: it is answered with the first send's ids and `duplicate: true`. 1–128 of `[A-Za-z0-9_-]`; not with `regenerate`.
     * The same id on a different send (thread, prompt, attachments, guest note, goal, or any setting) is a 422 `CLIENT_MESSAGE_ID_REUSED`.
     */
    clientMessageId?: string;
    customSystemPrompt?: string;
    /**
     * The draft the prompt was typed as (`drafts/`): its id, the revision the client had of it and its last save without an answer. The save
     * of the prompt ends it, so no other device shows it. Not in the send's fingerprint: a resend may know a later revision.
     */
    draft?: unknown;
    /** The composer was filled with text the owner did not type (`lib/not-typed-text.ts`): the prompt is saved marked. */
    draftFrom?: string;
    duration?: number;
    enabledFeatures?: string[];
    fileIds?: string[];
    /** Run until a reviewer confirms this goal is met (`chat/goals/`). Text turns in the caller's own chat only. */
    goal?: { maxRounds?: number; text: string };
    /** A held guest note the owner sends on (`chat/guest-links.ts`): its own text is saved, marked as guest text. */
    guestMessageId?: string;
    imageSize?: string;
    language?: string;
    mcpServerNames?: string[];
    mode?: "text" | "image" | "video";
    model: string;
    negativePrompt?: string;
    numImages?: number;
    /** Browser-extension page capture; untrusted, validated by `parsePageContext`. */
    pageContext?: unknown;
    parentId?: string;
    /** New thread only: the composer chip's project, filed with the thread. Not sent for a temporary chat. */
    projectId?: string;
    prompt?: string;
    quality?: string;
    reasoningEffort?: number;
    /** One per reference image, in order: the picker's id for it, checked by `/chat/media` (`chat/reference-gate.ts`). */
    referenceIds?: string[];
    referenceImages?: string[];
    regenerate?: boolean;
    researchDepth?: "speed" | "balanced" | "thorough";
    /** New thread only: the composer's temporary setting, decided by the client (`chat-context.tsx`). */
    retentionHours?: number;
    searchMode?: string;
    seed?: number;
    shouldAutoContinue?: boolean;
    statelessMode?: boolean;
    style?: string;
    temporary?: boolean;
    threadId?: string;
    /** The passcode proof for a locked thread (`agent/thread-passcode.ts`). Forwarded by the gateway as is. */
    unlockProof?: string;
    /** The words of the voice note among `fileIds` (`lib/voice-note.ts`). */
    voiceTranscript?: string;
}

/** The answer to a chat turn aimed at a worker's thread, which runs only through `dispatchToWorker`. */
const workerThreadResponse = (): Response =>
    Response.json({ error: "This is a worker's thread. Message the worker from its thread instead of starting a chat turn here." }, { status: 400 });

/** The answer to a request that writes into a locked thread without a valid proof. */
const threadLockedResponse = (): Response => Response.json({ code: THREAD_LOCKED_CODE, error: "This chat is locked." }, { status: 403 });

/** The code of a 404 for a thread the caller may not reach, so a client tells it from an endpoint that does not exist. */
const THREAD_NOT_FOUND_CODE = "THREAD_NOT_FOUND";

/** The answer for the error a stream's own gate throws when the chat refused the write after the send's gate passed. */
const startRefusalOf = (error: unknown): Response | undefined => {
    if ((error as { data?: { code?: unknown } } | null)?.data?.code === THREAD_LOCKED_CODE) {
        return threadLockedResponse();
    }

    return (error as { code?: unknown } | null)?.code === "NOT_FOUND"
        ? Response.json({ code: THREAD_NOT_FOUND_CODE, error: "Thread not found" }, { status: 404 })
        : undefined;
};

/** The answer to an attach whose safe window closed before its save: a conflict the client can retry, not a server error. */
const attachWindowExpiredResponse = (): Response => Response.json({ error: ATTACH_WINDOW_EXPIRED_MESSAGE }, { status: 409 });

/** A document whose text waits for the run's final model (`attachDocuments`). */
interface PendingDocument {
    columns: ExtractedDocument;
    filename: string | undefined;
    filePart: object;
    imagePart: object | undefined;
    unread: { text: string; type: "text" } | undefined;
}

/**
 * What decides the document budget besides the model: Auto routes later (so the smallest context counts), and the models the user's
 * backups may serve the call with. The backups are read as the run reads them, but without the plan check: a backup the plan would drop
 * only shrinks the budget. A failed read leaves the model's own window.
 */
const documentBudgetOptions = async (
    context: Pick<HttpActionCtx, "runQuery">,
    run: { auto: boolean; model: string; threadId: string | undefined; userId: string },
): Promise<DocumentBudgetOptions> => {
    if (run.auto) {
        return { auto: true };
    }

    if (!supportsBackupFallback(run.model)) {
        return {};
    }

    try {
        const prefs = await context.runQuery(internal.auth.functions.getUserPreferencesQuery, {
            ...(run.threadId && { threadId: run.threadId as Id<"threads"> }),
            userId: run.userId,
        });

        return { backupModelIds: eligibleBackupModels(prefs?.backupModels ?? [], run.model).map((definition) => definition.id) };
    } catch (error) {
        chatLogger.warn("[chat] Backup models unavailable for the document budget; using the model's own window:", error);

        return {};
    }
};

/**
 * What an attach's gate decided: a refusal to answer with, or nothing. `assertWindow` throws before a save that the claim can no
 * longer cover (`attachWindowOpen`). `release` ends the claim once the attach is done.
 */
interface FileAttach {
    assertWindow: () => void;
    refusal?: Response;
    release: () => Promise<void>;
}

const noFileAttach: FileAttach = { assertWindow: () => undefined, release: async () => undefined };

/** An attach's hold on the thread's OWNER shard: the claim that keeps the chat's lock waiting for the save (`agent/file-attach-thread.ts`). */
interface ThreadAttach {
    refusal?: Response;
    release: () => Promise<void>;
}

const noThreadAttach: ThreadAttach = { release: async () => undefined };

/** What a send charged to the daily quota, so a refusal after the charge can give the unit back (`refund`). */
interface SendCharge {
    refund?: () => Promise<void>;
}

/**
 * Takes the attach's claim on the THREAD's shard, in the transaction that checks the thread's access and lock, so the chat's
 * lock cannot commit between that check and the save. Runs inside the thread's shard. Only an attach of files into an existing
 * thread holds one; a regenerate saves no files, so it holds none. A failed claim refuses the attach (fail closed).
 */
const beginThreadAttach = async (
    shardCtx: HttpActionCtx,
    {
        fileIds,
        regenerate,
        threadId,
        unlockProof,
        userId,
    }: { fileIds: string[] | undefined; regenerate: boolean; threadId: string | undefined; unlockProof: string | undefined; userId: string },
): Promise<ThreadAttach> => {
    const ids = (fileIds ?? []).filter((fileId) => isValidDocumentIdFormat(fileId));

    if (threadId === undefined || regenerate || ids.length === 0) {
        return noThreadAttach;
    }

    const requestId = crypto.randomUUID();

    try {
        const claim = await shardCtx.runMutation(internal.agent.file_attach_thread.claimThreadAttach, {
            requestId,
            threadId: threadId as Id<"threads">,
            ...(unlockProof !== undefined && { unlockProof }),
            userId,
        });

        if (claim.outcome === "locked") {
            return { refusal: threadLockedResponse(), release: async () => undefined };
        }

        if (claim.outcome === "denied" || claim.claimedAt === undefined) {
            return { refusal: Response.json({ code: THREAD_NOT_FOUND_CODE, error: "Thread not found" }, { status: 404 }), release: async () => undefined };
        }

        const { claimedAt } = claim;

        return {
            release: async () => {
                await shardCtx
                    .runMutation(internal.agent.file_attach_thread.endThreadAttach, { claimedAt, requestId, threadId: threadId as Id<"threads"> })
                    .catch((error: unknown) => {
                        chatLogger.error("[chat] Could not release a file attach's thread claim; it lapses on its own", error);
                    });
            },
        };
    } catch (error) {
        chatLogger.error("Error claiming the chat for a file attach:", error);

        return { refusal: Response.json({ error: "Could not attach the file" }, { status: 400 }), release: async () => undefined };
    }
};

/**
 * Checks an attach's files on the CALLER's shard and holds the attach's claim there until `release` (`agent/file-attach-claim.ts`).
 *
 * The thread's shard cannot see the caller's passcode rows or file links, so a collaborator's file from their own locked chat
 * would pass there; this check runs where those rows are. The check and the claim are one transaction, so a lock of the
 * caller's chat cannot commit between them and the owner-shard read that attaches the file. A gated file answers as a missing
 * one, as `getFile` does for a file it may not serve. A failed check refuses the attach (fail closed). An id that is not
 * well-formed is left to the attach's own check, which refuses it. `release` never throws: a lost release lapses after its TTL.
 */
const beginFileAttach = async (
    context: HttpActionCtx,
    {
        fileIds,
        threadId,
        unlockProof,
        userId,
    }: { fileIds: string[] | undefined; threadId: string | undefined; unlockProof: string | undefined; userId: string },
): Promise<FileAttach> => {
    // The body is untrusted JSON: a list that is not one is refused here, as a bad attach, before anything is read.
    if (fileIds !== undefined && !Array.isArray(fileIds)) {
        return { ...noFileAttach, refusal: Response.json({ error: "Could not attach the file" }, { status: 400 }) };
    }

    // Each file is read and checked on both shards, so a message's list is capped before any of them is.
    if (fileIds !== undefined && !attachCountWithinCap(fileIds)) {
        return { ...noFileAttach, refusal: Response.json({ error: `A message can attach at most ${MAX_ATTACHED_FILES} files` }, { status: 400 }) };
    }

    const ids = (fileIds ?? []).filter((fileId) => isValidDocumentIdFormat(fileId)) as Id<"chatFiles">[];

    if (ids.length === 0) {
        return noFileAttach;
    }

    const requestId = crypto.randomUUID();
    const caller = context.forShard(userId);

    try {
        const attach = await caller.runMutation(internal.agent.files.beginFileAttach, {
            fileIds: ids,
            requestId,
            ...(threadId && { threadId: threadId as Id<"threads"> }),
            ...(unlockProof !== undefined && { unlockProof }),
            userId,
        });

        if (attach.gated.length > 0) {
            return { ...noFileAttach, refusal: Response.json({ error: "File not found" }, { status: 404 }) };
        }

        const { claimedAt } = attach;

        if (claimedAt === undefined) {
            return { ...noFileAttach, refusal: Response.json({ error: "Could not attach the file" }, { status: 400 }) };
        }

        return {
            assertWindow: () => {
                if (!attachWindowOpen(claimedAt)) {
                    throw new LunoraError("CONFLICT", ATTACH_WINDOW_EXPIRED_MESSAGE);
                }
            },
            release: async () => {
                const pending = caller
                    .runMutation(internal.agent.files.endFileAttach, { claimedAt, requestId, userId })
                    .then(() => undefined)
                    .catch((error: unknown) => {
                        chatLogger.error("[chat] Could not release a file attach's claim; it lapses on its own", error);
                    });

                // The message is saved before the release runs, so the response need not wait for it when the host can keep it alive.
                if (context.waitUntil) {
                    context.waitUntil(pending);

                    return;
                }

                await pending;
            },
        };
    } catch (error) {
        chatLogger.error("Error checking attached files on the caller's shard:", error);

        return { ...noFileAttach, refusal: Response.json({ error: "Could not attach the file" }, { status: 400 }) };
    }
};

/**
 * Everything `/chat/start` does once the caller is trusted: resolve the user
 * from the request identity, apply the daily limit, create or continue the
 * thread and schedule the agent.
 *
 * Split out of `chatStartHttpAction` so the public API (`public-api/router.ts`)
 * runs the SAME path — same limits, same thread creation, same stream — with
 * an API-key identity instead of the gateway's HMAC plus forwarded JWT.
 */
const cleaned = (value: unknown): unknown => (typeof value === "string" ? stripHiddenText(value).text : value);

/**
 * Every text field that reaches the model, with the hidden characters removed. The body is untrusted JSON, so each
 * field is cleaned only when it is a string; a malformed one is left for its own validation to refuse.
 */
const withoutHiddenText = (body: ChatStartBody): ChatStartBody => {
    const { goal, pageContext } = body;
    const cleanGoal = goal !== null && typeof goal === "object" && typeof goal.text === "string" ? { ...goal, text: cleaned(goal.text) as string } : goal;
    const cleanPageContext =
        pageContext !== null && typeof pageContext === "object" && !Array.isArray(pageContext)
            ? Object.fromEntries(Object.entries(pageContext).map(([key, value]) => [key, cleaned(value)]))
            : pageContext;

    return {
        ...body,
        ...(body.prompt !== undefined && { prompt: cleaned(body.prompt) as string }),
        ...(body.customSystemPrompt !== undefined && { customSystemPrompt: cleaned(body.customSystemPrompt) as string }),
        ...(body.negativePrompt !== undefined && { negativePrompt: cleaned(body.negativePrompt) as string }),
        // Stored on a new thread and interpolated into the system prompt; the other strings are model options.
        ...(body.language !== undefined && { language: cleaned(body.language) as string }),
        ...(body.style !== undefined && { style: cleaned(body.style) as string }),
        ...(body.quality !== undefined && { quality: cleaned(body.quality) as string }),
        ...(body.imageSize !== undefined && { imageSize: cleaned(body.imageSize) as string }),
        ...(body.searchMode !== undefined && { searchMode: cleaned(body.searchMode) as string }),
        ...(goal !== undefined && { goal: cleanGoal }),
        ...(pageContext !== undefined && { pageContext: cleanPageContext }),
    };
};

/** A prompt that was only hidden characters is not an omitted prompt (which means "continue"): it is refused. */
const emptyAfterStripping = (prompt: unknown): boolean => {
    if (typeof prompt !== "string") {
        return false;
    }

    const { removed, text } = stripHiddenText(prompt);

    return removed > 0 && text.trim() === "";
};

const hostRunThreadResponse = (): Response =>
    Response.json({ error: "HOST_RUN_THREAD", message: "This thread runs on a paired computer. Send the message from the desktop app." }, { status: 409 });

/** How long a send waits before it tries its failed `afterOwnerMessage` call once more. */
const AFTER_SAVE_RETRY_MS = 5000;

/**
 * Whether this send is a resend of one whose prompt is already saved on the thread's shard. Its files were checked and read by that
 * send, so a resend checks and reads none. Read-only: the send's own claim (`claimChatStart`) still decides the answer.
 */
const isSavedResend = async (
    context: HttpActionCtx,
    shardKey: Awaited<ReturnType<typeof threadShardFor>>,
    {
        clientMessageId,
        fileIds,
        referenceIds,
        userId,
    }: { clientMessageId: string | undefined; fileIds: string[] | undefined; referenceIds: string[] | undefined; userId: string },
): Promise<boolean> => {
    // A send with files, or with media references (which a retry must not check again: the first send did), may be a saved one.
    const hasFiles = Array.isArray(fileIds) && fileIds.length > 0;
    const hasReferences = Array.isArray(referenceIds) && referenceIds.length > 0;

    if (clientMessageId === undefined || (!hasFiles && !hasReferences)) {
        return false;
    }

    const probe = await inShard(
        context,
        shardKey,
        async (shardCtx) => await shardCtx.runQuery(internal.chat.start_claim.peekChatStart, { clientMessageId, userId }),
    );

    return probe.saved;
};

export const runChatStart = async (
    context: HttpActionCtx,
    rawBody: ChatStartBody,
    signingSecret: string,
    {
        freshContext = false,
        origin,
    }: {
        /**
         * Clear the thread's model context, as `/clear` does, as the prompt is saved. A new thread has none to clear. Not part
         * of the body, which is the web client's: the app clears through `chat/context-reset.ts#clearContext`.
         */
        freshContext?: boolean;
        /** `outside_agent` for the public API's key callers; the user's own chat when unset. */
        origin?: "outside_agent";
    } = {},
): Promise<Response> => {
    // Characters that render as nothing (tag block, bidi controls) can carry instructions the person never sees. The
    // composer removes them too; this is the check no client can skip, and it covers the public API.
    if (emptyAfterStripping(rawBody.prompt)) {
        return Response.json({ error: "The prompt is empty after removing hidden characters" }, { status: 400 });
    }

    const body = withoutHiddenText(rawBody);

    // The gateway forwards this field without looking at it, so this is the
    // only place its shape and size are checked.
    const pageContext = parsePageContext(body.pageContext);

    if (pageContext === null) {
        return Response.json({ error: "Invalid pageContext" }, { status: 400 });
    }

    // A held note is a send of its own: never a regeneration, which would answer some other prompt, nor a goal, whose rounds
    // would carry the guest's words as the owner's.
    if (body.guestMessageId !== undefined && (!isValidDocumentIdFormat(body.guestMessageId) || body.regenerate)) {
        return Response.json({ error: "Invalid guestMessageId" }, { status: 400 });
    }

    if (body.clientMessageId !== undefined && (!isValidClientMessageId(body.clientMessageId) || body.regenerate)) {
        return Response.json({ error: "Invalid clientMessageId" }, { status: 400 });
    }

    if (body.guestMessageId !== undefined && body.goal !== undefined) {
        return Response.json({ error: "GUEST_NOTE_AS_GOAL", message: "A guest's message cannot be sent as a goal." }, { status: 400 });
    }

    const draftFrom = parseNotTypedDraft(body.draftFrom);

    if (draftFrom === null) {
        return Response.json({ error: "Invalid draftFrom" }, { status: 400 });
    }

    // Auth: extract user from the forwarded JWT
    let user: BetterAuthUser | undefined;

    try {
        user = await getCurrentUserInternal(context);
    } catch {
        return Response.json({ error: "Not authenticated" }, { status: 401 });
    }

    if (!user) {
        return Response.json({ error: "Not authenticated" }, { status: 401 });
    }

    const userId = user._id;

    if (!userId) {
        return Response.json({ error: "User ID not found" }, { status: 401 });
    }

    // The thread's shard: the caller's own, or — in a thread shared with them —
    // its owner's, where the thread, its messages and this run's stream live.
    // Everything below runs there.
    const shardKey = await threadShardFor(context, userId, body.threadId);

    // A resend of a saved send checks and reads no files again: the first send did, and a retry must not now fail on a file whose
    // chat has since been locked.
    const resend = await isSavedResend(context, shardKey, {
        clientMessageId: body.clientMessageId,
        fileIds: body.fileIds,
        referenceIds: body.referenceIds,
        userId,
    });

    // A file from the caller's own locked chat is refused here, on the caller's shard, before the thread's shard is entered.
    // The attach's claim is held until the send has answered, so a lock of the caller's chat waits for the attach's save.
    const fileAttach = resend
        ? noFileAttach
        : await beginFileAttach(context, {
              fileIds: body.fileIds,
              threadId: body.threadId === "default" ? undefined : body.threadId,
              unlockProof: body.unlockProof,
              userId,
          });

    if (fileAttach.refusal) {
        return fileAttach.refusal;
    }

    try {
        return await inShard(context, shardKey, async (shardCtx) => {
            // The chat's claim is taken before its access check and held until the send has answered, so its lock waits for the save.
            const threadAttach = await beginThreadAttach(shardCtx, {
                fileIds: body.fileIds,
                regenerate: body.regenerate === true,
                threadId: body.threadId === "default" ? undefined : body.threadId,
                unlockProof: body.unlockProof,
                userId,
            });

            if (threadAttach.refusal) {
                return threadAttach.refusal;
            }

            const charge: SendCharge = {};

            try {
                return await runChatStartOnShard(shardCtx, body, signingSecret, {
                    assertAttachWindow: fileAttach.assertWindow,
                    charge,
                    freshContext,
                    origin,
                    pageContext,
                    resend,
                    user,
                    userId,
                });
            } catch (error) {
                // The window closed after the charge: the unit is given back, and the send is answered as a retryable conflict.
                if (isAttachWindowExpired(error)) {
                    await charge.refund?.();

                    return attachWindowExpiredResponse();
                }

                throw error;
            } finally {
                await threadAttach.release();
            }
        });
    } finally {
        await fileAttach.release();
    }
};

/**
 * `/chat/start`'s answer when a held guest note cannot go: each reason its own code, so the owner is told why. A
 * `Record` over the reasons, so a new reason fails the type check until it has its own answer.
 */
const GUEST_NOTE_REFUSALS: Record<"being-sent" | "ended" | "missing" | "sent", { error: string; message: string; status: 400 | 409 }> = {
    "being-sent": { error: "GUEST_NOTE_BEING_SENT", message: "That guest note is being sent.", status: 409 },
    ended: { error: "GUEST_LINK_ENDED", message: "That guest note's link has ended.", status: 400 },
    missing: { error: "GUEST_NOTE_NOT_SENDABLE", message: "That guest note cannot be sent in this chat.", status: 400 },
    sent: { error: "GUEST_NOTE_ALREADY_SENT", message: "That guest note was already sent.", status: 409 },
};

/**
 * The rest of a send's inputs for its `clientMessageId` fingerprint (`chat/start-claim.ts`), listed in a fixed order so
 * the client's key order never matters. Not the id itself, nor `unlockProof`, which a resend may refresh.
 */
const startSettingsOf = (body: ChatStartBody, pageContext: ReturnType<typeof parsePageContext>, freshContext: boolean): ChatStartRequest["settings"] => {
    return {
        autoModel: body.autoModel,
        cinemaSettings: body.cinemaSettings,
        customSystemPrompt: body.customSystemPrompt,
        draftFrom: body.draftFrom,
        duration: body.duration,
        enabledFeatures: body.enabledFeatures,
        // Left out unless set, so the fingerprint of every other send is unchanged.
        freshContext: freshContext || undefined,
        goalMaxRounds: body.goal?.maxRounds,
        imageSize: body.imageSize,
        language: body.language,
        mcpServerNames: body.mcpServerNames,
        mode: body.mode,
        model: body.model,
        negativePrompt: body.negativePrompt,
        numImages: body.numImages,
        pageContext,
        projectId: body.projectId,
        quality: body.quality,
        reasoningEffort: body.reasoningEffort,
        referenceIds: body.referenceIds,
        referenceImages: body.referenceImages,
        researchDepth: body.researchDepth,
        retentionHours: body.retentionHours,
        searchMode: body.searchMode,
        seed: body.seed,
        shouldAutoContinue: body.shouldAutoContinue,
        statelessMode: body.statelessMode,
        style: body.style,
        temporary: body.temporary,
        voiceTranscript: body.voiceTranscript,
    };
};

/** A `clientMessageId` already used for a different send (another thread, prompt or attachment): the client needs a new id. */
const startMismatchResponse = (): Response =>
    Response.json({ error: "CLIENT_MESSAGE_ID_REUSED", message: "This message id was already used for a different message." }, { status: 422 });

/** A send whose `clientMessageId` another request holds and has not saved yet: the client retries shortly. */
const startInProgressResponse = (): Response =>
    Response.json({ error: "CHAT_START_IN_PROGRESS", message: "This message is still being sent." }, { status: 409 });

const guestNoteRefused = (reason: keyof typeof GUEST_NOTE_REFUSALS): Response => {
    const { error, message, status } = GUEST_NOTE_REFUSALS[reason];

    return Response.json({ error, message }, { status });
};

/** What a send to `modelId` makes: an image, a video, or (every other model, music and speech included) a text run. */
const sendContentTypeOf = (modelId: string): "image" | "text" | "video" => {
    const mode = MODEL_LOOKUP.get(modelId)?.mode;

    return mode === "image" || mode === "video" ? mode : "text";
};

const runChatStartOnShard = async (
    context: HttpActionCtx,
    body: ChatStartBody,
    signingSecret: string,
    {
        assertAttachWindow,
        charge,
        freshContext,
        origin,
        pageContext,
        resend,
        user,
        userId,
    }: {
        /** Throws before a save the file attach's claim can no longer cover (`FileAttach.assertWindow`). */
        assertAttachWindow: () => void;
        /** Filled in once the send's text is charged, so a refusal after the charge can give the unit back. */
        charge: SendCharge;
        /** Clear the thread's model context before saving the prompt (`runChatStart`). */
        freshContext: boolean;
        origin: "outside_agent" | undefined;
        pageContext: ReturnType<typeof parsePageContext>;
        /** A resend of a saved send: its files are neither checked nor read again (`isSavedResend`). */
        resend: boolean;
        user: BetterAuthUser;
        userId: NonNullable<BetterAuthUser["_id"]>;
    },
): Promise<Response> => {
    // Force anonymous users onto free model
    const isAnonymous = user.isAnonymous === true;
    // Reassigned below for a bot's thread or a switched one, and for a resend, to the model its prompt was saved with.
    let effectiveModel = isAnonymous ? ANONYMOUS_FREE_MODEL : resolveRetiredModelId(body.model);

    // Determine content type
    const modelDefinition = MODEL_LOOKUP.get(effectiveModel);
    const contentType = sendContentTypeOf(effectiveModel);

    // Music and speech models make no chat reply and no image or video: a text run on one has no agent to build (`getAgent` refuses it), so it is
    // refused here with its reason rather than as a server error.
    if (modelDefinition && contentType === "text" && ["music", "speech-to-text", "text-to-speech"].includes(modelDefinition.mode ?? "")) {
        return Response.json(
            { error: "MODEL_NOT_A_CHAT_MODEL", message: "This model cannot be used to chat. Pick a text, image or video model." },
            { status: 400 },
        );
    }

    // The gateway forwards the body unread, so the goal's shape and size are checked here.
    const goalText = typeof body.goal?.text === "string" ? body.goal.text.trim() : "";

    if (body.goal !== undefined) {
        if (contentType !== "text" || isAnonymous || body.regenerate) {
            return Response.json({ error: "A goal needs a signed-in account and a new text message." }, { status: 400 });
        }

        if (goalText.length === 0 || goalText.length > GOAL_TEXT_MAX) {
            return Response.json({ error: `A goal must be between 1 and ${GOAL_TEXT_MAX} characters.` }, { status: 400 });
        }
    }

    // The sign-in the request comes from: the web app's session (`sid`) or the extension's, desktop's or phone's grant
    // (`gsid`, which never becomes `sessionId`, `src/bearer-identity.ts`). It places the chat in its organization, so a
    // signed-in caller with neither cannot be placed and must not read as the personal space, whose cap is `auto`. A
    // public API key caller has neither; its run is held at `ask` by its origin (`apiKeyOrigin`).
    const identity = await context.auth.getIdentity();
    const signIn = requestSignIn(identity);

    if (signIn === undefined && origin !== "outside_agent") {
        return Response.json({ error: "Your sign-in could not be confirmed. Sign in again, then retry." }, { status: 401 });
    }

    // The caller's active organization, from that sign-in's session row (`user.activeOrganization` is always null here:
    // no session read from an HTTP action), with its membership re-checked. A sign-in whose session is gone, expired or
    // another user's cannot be placed either, so it is refused before anything is spent or saved (below, at the first
    // write), rather than read as the personal space (`getSessionOrganizationForCap`). One that still names an
    // organization its user left is personal. It depends on nothing below, so it is read alongside the rest.
    const placedPromise =
        signIn === undefined
            ? Promise.resolve(undefined)
            : context.runQuery(internal.auth.session_organization.getSessionOrganizationForCap, {
                  sessionId: signIn,
                  userId,
                  viaGrant: requestSignInIsGrant(identity),
              });
    const sessionOrganizationPromise = placedPromise.then((placed) => placed?.organizationId ?? null);

    // A request refused before the first write never awaits these; they are only reads.
    placedPromise.catch(() => undefined);
    sessionOrganizationPromise.catch(() => undefined);

    // Scopes organization-shared skills and goals. Only a text run has one.
    const activeOrganizationPromise = contentType === "text" ? sessionOrganizationPromise : Promise.resolve(null);

    const validThreadId = body.threadId && body.threadId !== "default" ? body.threadId : undefined;
    const isGuestSend = body.guestMessageId !== undefined;

    // As `sendHeldGuestMessage`: an admin acting as the owner sends no guest note on, resend or not.
    const guestSendPlaced = isGuestSend ? await placedPromise : undefined;

    if (guestSendPlaced?.impersonating === true) {
        return Response.json({ error: "GUEST_NOTE_IMPERSONATING", message: "A guest's message cannot be sent while impersonating." }, { status: 403 });
    }

    // A held guest note goes only into its own chat, as text, and its stored text is saved, never the client's prompt.
    const guestLookup = isGuestSend
        ? await context.runQuery(internal.chat.guest_links.getGuestNoteForSend, {
              messageId: body.guestMessageId as Id<"threadGuestMessages">,
              userId,
          })
        : undefined;
    const guestRefusal = guestLookup && "refused" in guestLookup ? guestLookup.refused : undefined;
    // A resend of a send that took the note marked it sent (or holds it), or saved it before its link ended: its claim
    // answers it below, and refuses it only when this id never saved the note. A note gone or not the caller's is refused here.
    const deferredGuestRefusal = body.clientMessageId !== undefined && guestRefusal !== "missing" ? guestRefusal : undefined;

    if (guestRefusal && !deferredGuestRefusal) {
        return guestNoteRefused(guestRefusal);
    }

    const guestNote = guestLookup && !("refused" in guestLookup) ? guestLookup : undefined;

    if (guestNote && (guestNote.threadId !== validThreadId || unsendableGuestText(guestNote.text))) {
        return guestNoteRefused("missing");
    }

    // The chat's model makes images or video: the note can still go once a text model is picked, so this refusal is its own.
    if (guestNote && contentType !== "text") {
        return Response.json({ error: "GUEST_NOTE_NEEDS_TEXT_MODEL", message: "Switch to a text model to send this message." }, { status: 400 });
    }

    const sentTranscript = parseVoiceTranscript(body.voiceTranscript);

    if (sentTranscript === null) {
        return Response.json({ error: "Invalid voiceTranscript" }, { status: 400 });
    }

    // Only beside its recording in a text chat: an image or video prompt is what the person typed.
    const voiceTranscript = contentType === "text" && body.fileIds?.length ? sentTranscript : undefined;

    // Build message content
    const messageContent: any[] = [];

    if (guestNote && body.guestMessageId !== undefined) {
        // The mark carries the note's id, so a send that stored this message but no record is found later (`settleSend`).
        messageContent.push(guestTextPart(guestNote.text, body.guestMessageId));
    } else if (body.prompt) {
        // An outside agent's words are marked, so a regenerate never quotes them as the person's (`execute.ts`).
        messageContent.push(origin === "outside_agent" ? outsideAgentTextPart(body.prompt.trim()) : { text: body.prompt.trim(), type: "text" });
    } else if (voiceTranscript !== undefined) {
        // A note sent alone: its words are the prompt, so no stand-in question is made up for it.
        messageContent.push(voiceTranscriptPart(voiceTranscript));
    } else if (contentType === "image") {
        messageContent.push(origin === "outside_agent" ? outsideAgentTextPart("Generate an image") : imagePromptPart());
    } else {
        messageContent.push(fileOnlyPromptPart());
    }

    // Marked once the sign-in is read, below: the prompt text the owner may not have typed.
    const promptPart = messageContent[0];

    const transcriptPart = voiceTranscript === undefined || isVoiceTranscriptPart(promptPart) ? undefined : voiceTranscriptPart(voiceTranscript);

    if (transcriptPart) {
        messageContent.push(transcriptPart);
    }

    // Page context goes in front of the typed text, like extracted documents,
    // wrapped as untrusted data (see `chat/lib/page-context.ts`). Text runs only:
    // a media model has no use for it.
    if (pageContext && contentType === "text") {
        messageContent.unshift(formatPageContextPart(pageContext));
    }

    // Continuing a thread needs write access to it. Nothing checked this: the
    // continue branch below saved the prompt into whatever thread id it was
    // handed, so a signed-in caller could post into — and trigger replies in —
    // another user's thread. Regenerate has its own owner check further down.
    // Read while the attachments load; answered after them, as before. A regenerate reads it too, but
    // only for the worker check below: its lock and owner checks stay with its own gate.
    const isRegenerate = Boolean(body.regenerate && body.parentId);

    const accessPromise = validThreadId
        ? context.runQuery(internal.chat.functions.gateThreadAction, {
              level: "write",
              threadId: validThreadId as Id<"threads">,
              unlockProof: body.unlockProof,
              userId,
          })
        : undefined;
    // Whether the owner has a request open that a send by this caller would move past; read beside the access gate, used only once it let them in.
    const ownerRequestPromise = validThreadId
        ? context.runQuery(internal.chat.functions.ownerRequestOpenFor, { threadId: validThreadId as Id<"threads">, userId })
        : undefined;

    // A refused attachment answers first and never awaits it; they are only reads.
    accessPromise?.catch(() => undefined);
    ownerRequestPromise?.catch(() => undefined);

    // Process file attachments. Every id must be one the caller may attach
    // (`agent_files.getFileForUser`); one they may not refuses the request —
    // it used to attach any id at all, and even a failed lookup was only
    // logged, so the ids still reached the saved message's `fileIds`.
    // The text of the documents attached to a media send, which the job sends with the prompt: screened below, once they are read.
    const documentTexts: string[] = [];
    const pendingDocuments: PendingDocument[] = [];

    if (!resend && body.fileIds && body.fileIds.length > 0) {
        const attachThreadId = body.threadId && body.threadId !== "default" ? body.threadId : undefined;

        try {
            // A late read is refused as well as a late save: a file read past the claim's window is never used (`FileAttach.assertWindow`).
            assertAttachWindow();

            const fileResults = await Promise.all(
                body.fileIds.map(async (fileId) => {
                    const {
                        extractedChars,
                        extractedText,
                        extractedTextKey,
                        extractionJobId,
                        extractionReason,
                        extractionStatus,
                        file,
                        filePart,
                        imagePart,
                        isTooLargeToSend,
                    } = await getFile(context as HttpActionCtx & { storage: Signer }, fileId, {
                        ...(attachThreadId && { threadId: attachThreadId }),
                        unlockProof: body.unlockProof,
                        userId,
                    });

                    return {
                        columns: { extractedChars, extractedText, extractedTextKey, fileId, filename: file.filename },
                        filename: file.filename,
                        filePart,
                        imagePart,
                        unread: unreadDocumentPart(file.filename, {
                            extractionJobId,
                            extractionReason,
                            extractionStatus,
                            isTooLargeToSend,
                            mediaType: filePart.mediaType,
                        }),
                    };
                }),
            );

            // An image or a raw file goes in now. A document's text, or the note of one that could not be read, waits for the run's final
            // model (`attachDocuments`): the budget it is read under is a share of that model's context.
            for (const result of fileResults) {
                const { filename, filePart, imagePart, unread } = result;
                const chosen = attachmentContentPart({ filename, filePart, imagePart, text: result.columns.extractedText ? "-" : undefined, unread });

                if (chosen?.kind === "text" || chosen?.kind === "unread") {
                    pendingDocuments.push(result);
                } else if (chosen) {
                    messageContent.push(chosen.part as never);
                }
            }
        } catch (error) {
            if (isAttachWindowExpired(error)) {
                return attachWindowExpiredResponse();
            }

            if ((error as { code?: unknown }).code === "NOT_FOUND") {
                return Response.json({ error: "File not found" }, { status: 404 });
            }

            chatLogger.error("Error processing file:", error);

            return Response.json({ error: "Could not attach the file" }, { status: 400 });
        }
    }

    // Reads the documents' text under a budget for the run's final model, and puts it at the front of the message. Once: the first call
    // takes the pending documents. `budgetOptions` is asked only when there is one.
    const attachDocuments = async (
        model: string,
        budgetOptions: () => Promise<DocumentBudgetOptions> = async () => {
            return {};
        },
    ): Promise<Response | undefined> => {
        const pending = [...pendingDocuments];

        pendingDocuments.length = 0;

        if (pending.length === 0) {
            return undefined;
        }

        const options = await budgetOptions();

        try {
            assertAttachWindow();

            // One at a time, under one budget for the message's document text (`lib/extracted-text.ts`).
            const texts = await readDocumentTexts(
                context,
                pending.map(({ columns }) => columns),
                0,
                documentBudgetBytes(model, options),
            );

            for (const [index, { filename, filePart, imagePart, unread }] of pending.entries()) {
                const text = texts[index];
                const chosen = attachmentContentPart({ filename, filePart, imagePart, text, unread });

                if (chosen?.kind === "text" || chosen?.kind === "unread") {
                    messageContent.unshift(chosen.part as never);
                } else if (chosen) {
                    messageContent.push(chosen.part as never);
                }

                if (chosen?.kind === "text" && text) {
                    documentTexts.push(text);
                }
            }
        } catch (error) {
            if (isAttachWindowExpired(error)) {
                return attachWindowExpiredResponse();
            }

            chatLogger.error("Error processing file:", error);

            return Response.json({ error: "Could not attach the file" }, { status: 400 });
        }

        return undefined;
    };

    if (voiceTranscript !== undefined && !resend && messageContent.every((part) => !isRecording(part))) {
        return Response.json({ error: "A voice transcript needs its recording" }, { status: 400 });
    }

    const access = await accessPromise;
    const ownerRequestOpen = access?.outcome === "ok" && (await ownerRequestPromise) === true;

    if (access?.outcome === "locked" && !isRegenerate) {
        return threadLockedResponse();
    }

    if (access && access.outcome !== "ok" && !isRegenerate) {
        return Response.json({ code: THREAD_NOT_FOUND_CODE, error: "Thread not found" }, { status: 404 });
    }

    if (access?.isWorker) {
        return workerThreadResponse();
    }

    // A pull request watch is waking this chat (`source-control/pr-watch-wake-lease.ts`): the reply waits, refused before anything is written,
    // so no half of a reply is saved. Asked only of a caller the access gate let in (a stranger gets the answer any inaccessible thread gets,
    // and learns nothing of a wake), and with the same held-lease check the lock and the delete use.
    if (
        validThreadId &&
        access?.outcome === "ok" &&
        (await context.runQuery(internal.source_control.pr_watch_wake_lease.wakeLeaseHeldFor, { threadId: validThreadId as Id<"threads"> })) === true
    ) {
        return Response.json({ code: "PR_WATCH_WAKING", error: "A pull request watch is replying to this chat. Try again in a moment." }, { status: 409 });
    }

    // A goal spends the owner's budget over several rounds, so an impersonating admin cannot start one: refused here, before
    // the turn is saved and charged. The web app withholds the chat's pin while impersonating, so only an explicit goal lands here.
    const placedForGoal = body.goal === undefined ? undefined : await placedPromise;

    if (placedForGoal?.impersonating === true) {
        return Response.json({ error: "A goal cannot run while impersonating." }, { status: 403 });
    }

    // A goal spends the owner's budget over several rounds: refuse it in a shared thread now, before the turn is saved and charged.
    if (body.goal !== undefined && validThreadId) {
        const goalThread = await context.runQuery(internal.agent.threads.getThreadInternal, { threadId: validThreadId as Id<"threads"> });

        if (goalThread?.userId !== userId) {
            return Response.json({ error: "A goal can only be set in your own chat." }, { status: 403 });
        }
    }

    // A coding agent's thread runs on its paired device, not on a cloud model. This is the one turn-start path
    // every caller shares (the app, the public API, the MCP server), so it is also the refusal they hit.
    if (access?.hostRun) {
        return hostRunThreadResponse();
    }

    // A bot thread always runs on its bot's model, whatever the composer sent. It is
    // set here, before any write, so the stream config and the agent both see it.
    // Bots chat in text only, so a media model is refused rather than swapped.
    // A regenerate's gate answer is used only for the worker check above, so it reads the thread itself.
    let threadBotId: string | undefined = access?.botId;
    // Only a thread that was switched has an agent to look up (`agent/agent-switch.ts`).
    let threadSwitched = access?.activeAgent !== undefined;
    let foreignRegenerate = false;

    if (validThreadId && body.regenerate && body.parentId) {
        const ownThread = await context.runQuery(internal.agent.threads.getThreadInternal, { threadId: validThreadId as Id<"threads"> });

        // The regenerate branch skips the access gate above, so the host-run refusal is repeated here. Only for the
        // owner (the only caller a regenerate admits): a stranger gets the answer any inaccessible thread gets.
        if (ownThread?.userId === userId && isHostRunThread(ownThread)) {
            return hostRunThreadResponse();
        }

        threadBotId ??= ownThread?.botId;
        threadSwitched = ownThread?.activeAgent !== undefined;
        foreignRegenerate = ownThread?.userId !== userId;
    }

    // Nothing new starts for a paused bot or person. Read here, after the access gate (a stranger learns nothing about what the
    // owner paused) and before the media prompt check, itself a model call. Answered after the claim, like the owner's open request
    // below: a resend of a finished send stays a duplicate, while one that would still start its run is refused. A regenerate
    // of someone else's chat is not asked: the owner check further down refuses it, and must be the only answer it gets.
    const pausedRefusal = foreignRegenerate ? undefined : await pausedSendRefusal(context, { botId: threadBotId, threadId: validThreadId, userId });

    // A media send has no budget to share: its documents are read, for the moderation below, on the model it was sent with.
    if (contentType !== "text") {
        const refused = await attachDocuments(effectiveModel);

        if (refused) {
            return refused;
        }
    }

    // An image or video prompt goes to the provider's own client, not through a model call the gateway would check: its text, and
    // the text of the documents attached to it, is checked here, before the send's claim, reference resolve, save or charge
    // (`lib/media-prompt-safety.ts`; a refused send's attach claim is released by the caller). A guest's model is pinned to text and a
    // held guest note was refused for a media model above. A regenerate carries no prompt: `/chat/media` checks the saved one. A paused
    // send is not asked about: it saves nothing, and is refused below unless it repeats one already saved.
    if (!pausedRefusal && body.guestMessageId === undefined && contentType !== "text") {
        const unsafePrompt = await refuseUnsafeMediaPrompt(context, mediaPromptTexts({ negativePrompt: body.negativePrompt, prompt: body.prompt }));

        if (unsafePrompt) {
            return unsafePrompt;
        }

        // One text for all the documents: the check takes few messages.
        const unsafeDocuments = documentTexts.length > 0 ? await refuseUnsafeMediaPrompt(context, [documentTexts.join("\n")]) : undefined;

        if (unsafeDocuments) {
            return unsafeDocuments;
        }
    }

    // A media request's references are judged here too, before anything is saved: `/chat/media` refuses them with the same resolver
    // (the same 404), and by then the prompt is saved with no reply. `/chat/media` stays the authority (a message deleted in between).
    // A new chat has no messages of its own to name; a resend of a saved send is not checked again (its first try was).
    // Either list: ids with no images (or images with no ids) fail the resolver's count check, so neither can skip it.
    if (contentType !== "text" && !resend && ((body.referenceImages?.length ?? 0) > 0 || (body.referenceIds?.length ?? 0) > 0)) {
        const wanted = body.referenceIds ?? [];
        const refused =
            validThreadId === undefined
                ? wanted.some((id) => isMessageReferenceKind(id))
                : access?.outcome === "ok" &&
                  (await resolveMediaReferences(context, {
                      referenceIds: wanted,
                      references: body.referenceImages ?? [],
                      threadId: validThreadId,
                      unlockProof: body.unlockProof,
                      userId,
                  })) === null;

        if (refused) {
            return referenceRefusedResponse();
        }
    }

    // A chat whose bot was deleted is a plain chat again, so the bot rules apply only to a bot that still exists.
    const bot = threadBotId ? await context.runQuery(internal.bots.functions.getBotForRun, { botId: threadBotId, userId }) : null;

    if (bot) {
        if (contentType !== "text") {
            return Response.json({ error: "A bot chats in text only." }, { status: 400 });
        }

        // Anonymous callers stay on the free model, as they always do: the bot's model does not lift that.
        if (!isAnonymous) {
            effectiveModel = bot.model;
        }
    }

    // A switched thread runs on the agent its path ends on, whatever the composer sent: the model a
    // send brings only stands for a thread that was never switched. A regenerate continues from its
    // prompt's path, so it runs on what was recorded THERE (`agent/agent-switch.ts`). A model outside the
    // registry (a custom endpoint) is no switch target, so a send that names one keeps it, and a path
    // that ends on one (the thread's pre-switch model) does not override the send.
    if (validThreadId && threadSwitched && !bot && !isAnonymous && contentType === "text" && MODEL_LOOKUP.has(effectiveModel)) {
        const agentModel = await context.runQuery(internal.agent.agent_switch.getRunAgentModel, {
            ...(body.regenerate && body.parentId && { promptMessageId: body.parentId as Id<"messages"> }),
            threadId: validThreadId as Id<"threads">,
        });

        if (agentModel && MODEL_LOOKUP.has(agentModel)) {
            effectiveModel = agentModel;
        }
    }

    // The run's final model is known: a bot's, a switched agent's. (A resend saves no files, so its saved model never reads any.)
    if (contentType === "text") {
        const refused = await attachDocuments(
            effectiveModel,
            async () =>
                await documentBudgetOptions(context, { auto: body.autoModel === true && !isAnonymous, model: effectiveModel, threadId: validThreadId, userId }),
        );

        if (refused) {
            return refused;
        }
    }

    // Build streaming config
    //
    // The web client now sends the user's chosen ratio as `body.imageSize`, so
    // this is only the fallback for callers that send none. It used to read a
    // `supportedImageSizes` field that `ModelDefinition` does not have (the real
    // one is `aspectRatios`), which made the read inert and "1:1" unconditional.
    const defaultImageSize = contentType === "image" ? "1:1" : undefined;

    const streamingConfig = {
        cinemaSettings: body.cinemaSettings,
        contentType,
        customSystemPrompt: body.customSystemPrompt,
        duration: body.duration,
        enabledFeatures: body.enabledFeatures,
        imageSize: body.imageSize || defaultImageSize,
        mcpServerNames: body.mcpServerNames,
        model: effectiveModel,
        negativePrompt: body.negativePrompt,
        numImages: body.numImages,
        quality: body.quality,
        reasoningEffort: body.reasoningEffort,
        referenceIds: body.referenceIds,
        referenceImages: body.referenceImages,
        researchDepth: body.researchDepth,
        searchMode: body.searchMode,
        seed: body.seed,
        // A goal runs Deep Work.
        shouldAutoContinue: body.shouldAutoContinue === true || body.goal !== undefined,
        statelessMode: body.statelessMode,
        style: body.style,
    };

    // The config every round of a goal runs with, checked against what `startGoal` accepts BEFORE the turn is charged
    // and saved: an ordinary send tolerates any `researchDepth` and longer lists, a goal does not.
    // A held guest note never selects a skill, whatever prompt the client sent alongside it.
    const goalSkill = body.goal === undefined || !body.prompt || guestNote ? null : parseSkillCommand(body.prompt);
    const goalConfig =
        body.goal === undefined
            ? undefined
            : vGoalRunConfig.safeParse({
                  ...(streamingConfig.customSystemPrompt !== undefined && { customSystemPrompt: streamingConfig.customSystemPrompt }),
                  ...(streamingConfig.enabledFeatures !== undefined && { enabledFeatures: streamingConfig.enabledFeatures }),
                  ...(streamingConfig.mcpServerNames !== undefined && { mcpServerNames: streamingConfig.mcpServerNames }),
                  model: streamingConfig.model,
                  ...(streamingConfig.reasoningEffort !== undefined && { reasoningEffort: clampGoalEffort(streamingConfig.reasoningEffort) }),
                  ...(streamingConfig.researchDepth !== undefined && { researchDepth: streamingConfig.researchDepth }),
                  ...(streamingConfig.searchMode !== undefined && { searchMode: streamingConfig.searchMode }),
                  ...(streamingConfig.statelessMode !== undefined && { statelessMode: streamingConfig.statelessMode }),
                  // Every round runs as this one does: an API key's tool limits and the invoked skill carry through.
                  ...(origin && { origin }),
                  ...(goalSkill && { skill: goalSkill }),
              });

    if (goalConfig && !goalConfig.ok) {
        return Response.json({ error: "These chat settings cannot be used with a goal." }, { status: 400 });
    }

    // The sign-in check, read alongside the rest: an unconfirmed sign-in is refused here, before the first write.
    const placed = await placedPromise;

    if (placed === null) {
        return Response.json({ error: "Your sign-in could not be confirmed. Sign in again, then retry." }, { status: 401 });
    }

    // Text the owner did not type is saved marked: a draft from outside, anything an admin acting as them sends, and
    // whatever a browser extension's grant sends (`auth/lib/sign-in-standing.ts`, from the session row, never the request).
    // `draftFrom` was checked by `runChatStart`: only a known source reaches here.
    const draftFrom = parseNotTypedDraft(body.draftFrom) ?? undefined;
    const notTyped: NotTypedMarks = mergeNotTypedMarks(
        placed?.extension === true ? { draft: "extension" } : {},
        notTypedMarksOfDraftFrom(draftFrom),
        placed?.impersonating === true ? { impersonated: true } : {},
    );

    // Only the owner's own apps have drafts: what an admin acting as them or an extension's grant sends ends none of theirs.
    const sentDraft = placed !== undefined && placed.impersonating !== true && placed.extension !== true ? parseSentDraft(body.draft) : undefined;

    const promptIndex = messageContent.indexOf(promptPart);

    // The part was only ever moved by an unshift or a push, so it is there; were it not, the send must not go out unmarked.
    if (promptIndex === -1) {
        throw new Error("The prompt part was not found to mark");
    }

    // "Run it again" of what nobody typed, on a cloud model: the person's own act, and what sent it first stays with its words.
    const rerunOrigin = isRerunId(body.clientMessageId)
        ? await context.runQuery(internal.acp.usage_limit_offer.rerunOrigin, { requestId: body.clientMessageId, userId })
        : null;

    messageContent[promptIndex] = rerunOrigin === null ? withNotTypedMarks(promptPart, notTyped) : withOrigin(promptPart, rerunOrigin, notTyped);

    if (transcriptPart) {
        messageContent[messageContent.indexOf(transcriptPart)] = withNotTypedMarks(transcriptPart, notTyped);
    }

    // Rate limiting. Media prompts are charged where the paid generation actually
    // runs — `/chat/media`, which the client calls next with this prompt's id —
    // because that route can be called again for the same prompt; a charge here
    // would count the prompt, not the generations.
    // A send with a client id is taken before the charge too: a resend is answered with the first send's ids, uncharged.
    // Its fingerprint binds the id to this thread and prompt, so a duplicate's thread is the one gated above (or the
    // caller's own new chat), and the same id on another send is refused.
    const startFingerprint =
        body.clientMessageId === undefined
            ? undefined
            : await chatStartFingerprint({
                  contentType,
                  ...(body.fileIds !== undefined && { fileIds: body.fileIds }),
                  ...(body.goal !== undefined && { goal: goalText }),
                  ...(body.guestMessageId !== undefined && { guestMessageId: body.guestMessageId }),
                  ...(body.parentId !== undefined && { parentId: body.parentId }),
                  ...(body.prompt !== undefined && { prompt: body.prompt }),
                  settings: startSettingsOf(body, pageContext, freshContext),
                  ...(validThreadId !== undefined && { threadId: validThreadId }),
              });
    const startOutcome =
        body.clientMessageId === undefined || startFingerprint === undefined
            ? undefined
            : await context.runMutation(internal.chat.start_claim.claimChatStart, {
                  clientMessageId: body.clientMessageId,
                  fingerprint: startFingerprint,
                  streams: contentType === "text",
                  ...(body.unlockProof !== undefined && { unlockProof: body.unlockProof }),
                  userId,
                  ...(validThreadId === undefined && { withoutThread: true }),
              });

    // A saved send of a new chat (it named no thread) whose chat no longer takes the sender's write: nothing was taken over.
    if (startOutcome?.outcome === "locked") {
        return threadLockedResponse();
    }

    if (startOutcome?.outcome === "denied") {
        return Response.json({ code: THREAD_NOT_FOUND_CODE, error: "Thread not found" }, { status: 404 });
    }

    if (startOutcome?.outcome === "mismatch") {
        return startMismatchResponse();
    }

    if (startOutcome?.outcome === "in_progress") {
        return startInProgressResponse();
    }

    // The first send's goal was refused after its prompt was saved: the same answer, and no run.
    if (startOutcome?.outcome === "refused") {
        return Response.json({ error: startOutcome.error }, { status: 400 });
    }

    // The owner has a request open that only they can answer (a tool approval, a question, a usage-limit wait) and a collaborator's
    // message would move the conversation past it. Refused after the claim, so a resend of a send already saved is still answered as
    // a duplicate or resumed, and before anything is saved or charged, so no orphan prompt is left; a claim this send took is given
    // back. The owner's card stays answerable, and `createStreamWithMessage` keeps a race with this check from closing the request.
    if (ownerRequestOpen && startOutcome?.outcome !== "duplicate" && startOutcome?.outcome !== "resume") {
        if (startOutcome?.outcome === "claimed") {
            await context
                .runMutation(internal.chat.start_claim.releaseChatStart, { claim: startOutcome.claim })
                .catch((error: unknown) => chatLogger.error("[chat] Could not release a refused send's claim; it lapses on its own", error));
        }

        return Response.json(
            {
                code: OWNER_REQUEST_OPEN_CODE,
                error: OWNER_REQUEST_OPEN_CODE,
                message: "The owner has a request open in this chat that only they can answer. Try again after they have.",
            },
            { status: 409 },
        );
    }

    if (pausedRefusal && startOutcome?.outcome !== "duplicate") {
        if (startOutcome?.outcome === "claimed") {
            await context
                .runMutation(internal.chat.start_claim.releaseChatStart, { claim: startOutcome.claim })
                .catch((error: unknown) => chatLogger.error("[chat] Could not release a refused send's claim; it lapses on its own", error));
        }

        return pausedRefusal;
    }

    // A resend whose saved record is gone (its claim lapsed between the read and this claim) is a new send to the claim, with
    // nothing to compare: its files were never checked. It gives the claim back and asks for the send again, which checks them.
    if (resend && startOutcome?.outcome === "claimed") {
        await context
            .runMutation(internal.chat.start_claim.releaseChatStart, { claim: startOutcome.claim })
            .catch((error: unknown) => chatLogger.error("[chat] Could not release a resend's claim; it lapses on its own", error));

        return Response.json({ error: "CHAT_START_RETRY", message: "This message must be sent again." }, { status: 409 });
    }

    // A resend runs on the model its first try saved the prompt with: the thread's agent may have been switched since.
    const savedModel = startOutcome?.outcome === "duplicate" || startOutcome?.outcome === "resume" ? startOutcome.model : undefined;

    if (savedModel !== undefined) {
        effectiveModel = savedModel;
        streamingConfig.model = savedModel;
    }

    // The run of a text turn, on the jobs queue. A queue redelivery, or a second submission, is harmless: the run claims its stream first.
    const enqueueRun = async (run: { messageId: string; streamId: string; threadId: string }): Promise<void> => {
        const activeOrganizationId = await activeOrganizationPromise;

        await enqueueJob(internal.chat.execute.runStreamingAgent, {
            // From the session read above, never the body: the saved-login verdict refuses an admin's turn by it, and a browser
            // extension's (its prompt is marked too). A send with no sign-in session to read (an API key) records nothing,
            // which is no answer and refuses too.
            ...(placed !== undefined && { impersonated: placed.impersonating === true || placed.extension === true }),
            isAnonymous,
            messageId: run.messageId,
            ...(activeOrganizationId && { organizationId: activeOrganizationId }),
            ...(origin && { origin }),
            // The typed text, for skill-command detection. Not on regenerate: that
            // replies to an existing prompt, which the run reads from the message.
            // A guest note's text is not the owner's, so it is never handed over for skill detection.
            ...(!body.regenerate && !isGuestSend && body.prompt && { userPrompt: body.prompt }),
            streamId: run.streamId,
            streamingConfig: {
                ...streamingConfig,
                mcpServerNames: streamingConfig.mcpServerNames,
                researchDepth: streamingConfig.researchDepth,
                shouldAutoContinue: streamingConfig.shouldAutoContinue,
            },
            threadId: run.threadId,
            userId,
        });
    };

    // Title/category jobs, scheduled only once the agent run is enqueued. Text
    // prompts only: they are LLM calls, and only text was charged above
    // (`chat/lib/start-title-jobs.ts`).
    const titleJobs: { job: StartTitleJob; schedule: () => Promise<unknown> }[] = [];
    const scheduleTitleJobs = (titleThreadId: string, promptId: string, jobs: StartTitleJob[]): void => {
        // Capped where it is sent: the title is generated from the first characters of the prompt only.
        const prompt = capTitlePrompt(body.prompt || (voiceTranscript ?? " "));

        for (const job of jobs) {
            if (job === "title") {
                // A fresh id per scheduled title job: its retries carry the same id (and so the same billing key), a later message's job does not.
                // A send with a client id is keyed by its prompt, so a resend that schedules the title again shares the first one's charge.
                const jobId = body.clientMessageId === undefined ? crypto.randomUUID() : promptId;

                // The prompt's id: the job refuses to title from a prompt deleted before it runs.
                titleJobs.push({
                    job,
                    schedule: async () => {
                        // The space the send came from: a chat with none of its own is read under it, as the reply is.
                        const organizationId = await activeOrganizationPromise;

                        return await httpScheduler(context).runAfter(0, internal.chat.functions.createTitleChat, {
                            jobId,
                            ...(organizationId && { organizationId }),
                            prompt,
                            promptId,
                            threadId: titleThreadId,
                        });
                    },
                });
            } else {
                // Keyed by the prompt too: one delivery per prompt calls the model, however often the job was scheduled.
                titleJobs.push({
                    job,
                    schedule: async () => {
                        const organizationId = await activeOrganizationPromise;

                        return await httpScheduler(context).runAfter(0, internal.chat.functions.createCategoryChat, {
                            ...(organizationId && { organizationId }),
                            prompt,
                            promptId,
                            threadId: titleThreadId,
                        });
                    },
                });
            }
        }
    };

    // Titles and categories last: they are LLM calls on the one-at-a-time
    // scheduler, and the reply must not queue behind them. Scheduled together —
    // neither waits on the other, and the response waits on both.
    // The turn is already saved, charged and queued: a title job that cannot be scheduled must not fail the
    // request, or a retry (and an idempotency key) would run the turn a second time.
    // The jobs that were scheduled.
    const runTitleJobs = async (): Promise<StartTitleJob[]> => {
        const titled = await Promise.allSettled(titleJobs.map(async ({ schedule }) => await schedule()));
        const scheduled: StartTitleJob[] = [];

        for (const [index, outcome] of titled.entries()) {
            if (outcome.status === "rejected") {
                chatLogger.warn("Failed to schedule a title job after the turn was queued:", outcome.reason);
            } else if (titleJobs[index]) {
                scheduled.push(titleJobs[index].job);
            }
        }

        return scheduled;
    };

    // A claimed send's title jobs that were scheduled, each on its own: a resend schedules only the others (`claimChatStart`).
    // Never throws: a job a resend schedules again is charged once anyway, as both are keyed by the prompt.
    const recordTitlesScheduled = async (claim: StartClaim, promptId: string, jobs: StartTitleJob[]): Promise<void> => {
        if (jobs.length === 0) {
            return;
        }

        await context.runMutation(internal.chat.start_claim.recordStartTitlesScheduled, { claim, jobs, messageId: promptId }).catch((error: unknown) => {
            chatLogger.warn("Could not record a send's title jobs as scheduled:", error);
        });
    };

    /**
     * The message is saved, whatever its content: a sub-agent waiting on this thread ends its wait, and a result held for
     * the owner's own request here is released (`afterOwnerMessage`, idempotent). Its own transaction, after the save and
     * its claim: a failure is logged and never fails this send, whose prompt is saved and charged. A new thread can be
     * neither a sub-agent's child nor hold a request, so it costs nothing. Once per send, whichever path reaches it.
     */
    let afterSaveDone = false;
    const afterSave = async (savedThreadId: string): Promise<void> => {
        if (validThreadId === undefined || afterSaveDone) {
            return;
        }

        afterSaveDone = true;

        // A failed call is logged and tried once more shortly (it is idempotent); a failed retry schedule is logged too.
        await context.runMutation(internal.sub_agents.functions.afterOwnerMessage, { threadId: savedThreadId }).catch(async (error: unknown) => {
            chatLogger.warn("[chat] Could not end a sub-agent's wait or release its held results; retrying shortly", error);
            await httpScheduler(context)
                .runAfter(AFTER_SAVE_RETRY_MS, internal.sub_agents.functions.afterOwnerMessage, { threadId: savedThreadId })
                .catch((error_: unknown) => {
                    chatLogger.error("[chat] Could not end a sub-agent's wait or release its held results, nor schedule a retry", error_);
                });
        });
    };

    if (startOutcome?.outcome === "duplicate") {
        // The stream token attaches to the first send's run as a reconnect does; a run that ended reads from the thread.
        const { messageId, streamId: duplicateStreamId, threadId } = startOutcome;

        // The first send recorded its stream but its run never started (its queue submission failed, or is still in flight):
        // submitted again, so the reply is not lost.
        try {
            if (duplicateStreamId !== undefined && startOutcome.streamUnclaimed === true) {
                await enqueueRun({ messageId, streamId: duplicateStreamId, threadId });
            }
        } finally {
            // The first try may have died before its own call: a resend makes it, whether or not its run's submission
            // succeeds (it is idempotent and catches its own errors).
            await afterSave(threadId);

            // Title jobs no try recorded scheduled: they follow the run, so a failed submission skipped them, or one was refused.
            // Each is recorded once scheduled; one this resend fails to schedule, or dies before, is left to the next.
            // A guest note's text never reaches the title model.
            const pending = startOutcome.titleJobs;

            if (pending !== undefined && !isGuestSend) {
                scheduleTitleJobs(threadId, messageId, pending.jobs);
                await recordTitlesScheduled(pending.claim, messageId, await runTitleJobs());
            }
        }

        return Response.json(
            {
                contentType,
                duplicate: true,
                messageId,
                streamId: duplicateStreamId ?? null,
                streaming: duplicateStreamId !== undefined,
                ...(duplicateStreamId !== undefined && { streamToken: await createStreamToken(duplicateStreamId, userId, threadId, signingSecret) }),
                ...(contentType !== "text" && { streamingConfig }),
                threadId,
            },
            { status: 200 },
        );
    }

    const startClaim = startOutcome?.claim;
    // A text turn whose first send saved its prompt and died before its stream: this request makes the stream and run only.
    const resumed = startOutcome?.outcome === "resume" ? startOutcome : undefined;

    // Never throws, like the guest send's release: kept when the save recorded its ids. `false` when a claim was not given back.
    const releaseStartClaim = async (): Promise<boolean> => {
        if (startClaim === undefined) {
            return true;
        }

        try {
            return await context.runMutation(internal.chat.start_claim.releaseChatStart, { claim: startClaim });
        } catch (releaseError) {
            chatLogger.error("Could not release a chat send's claim:", releaseError);

            return false;
        }
    };

    // The note was sent, or is being sent, by another send than this id's, or its link ended before this id saved it:
    // refused as without an id. Nothing was saved, so the `messageContent` built without the note's text is never used.
    if (deferredGuestRefusal && !resumed) {
        await releaseStartClaim();

        return guestNoteRefused(deferredGuestRefusal);
    }

    // A held note's send is taken before the charge, so one concurrent send wins and only it is charged (`settleSend` after).
    const guestClaim =
        guestNote && !resumed
            ? await context
                  .runMutation(internal.chat.guest_links.claimGuestNoteSend, {
                      messageId: body.guestMessageId as Id<"threadGuestMessages">,
                      userId,
                  })
                  .catch(async (error: unknown) => {
                      await releaseStartClaim();

                      throw error;
                  })
            : undefined;

    if (guestClaim && "refused" in guestClaim) {
        await releaseStartClaim();

        return guestNoteRefused(guestClaim.refused);
    }

    const guestSend = guestClaim?.fence;

    // Never throws: a failed release must not hide why the send failed. The lease settles the send later.
    // Answers as `releaseStartClaim`.
    const releaseGuestSend = async (): Promise<boolean> => {
        const released = await releaseStartClaim();

        if (guestSend === undefined) {
            return released;
        }

        try {
            await context.runMutation(internal.chat.guest_links.releaseGuestNoteSend, {
                claimedAt: guestSend,
                messageId: body.guestMessageId as Id<"threadGuestMessages">,
            });
        } catch (releaseError) {
            chatLogger.error("[GuestLink] Could not release a guest send:", releaseError);
        }

        return released;
    };

    // A resumed send was charged by its first try.
    if (contentType === "text" && !resumed) {
        // Before the charge, not only before the save: a send out of its file window is refused without taking quota.
        try {
            assertAttachWindow();
        } catch (error) {
            await releaseGuestSend();

            throw error;
        }

        // A keyed send is charged once per send: a retry after a failed save, which gave its claim back, is not charged again.
        const chargeKey =
            body.clientMessageId === undefined || startFingerprint === undefined ? undefined : startChargeKey(userId, body.clientMessageId, startFingerprint);
        const dailyLimit = await chargeDailyLimit(context, user, "Text", 1, { ...(chargeKey !== undefined && { chargeKey }) }).catch(async (error: unknown) => {
            await releaseGuestSend();

            throw error;
        });

        if (!dailyLimit.ok) {
            await releaseGuestSend();

            return Response.json(
                {
                    error: "DAILY_MESSAGE_LIMIT_REACHED",
                    message: "You've reached your daily message limit.",
                    retryAfter: dailyLimit.retryAfter,
                },
                { status: 403 },
            );
        }

        const { windowStart } = dailyLimit;

        charge.refund = async () => {
            await refundDailyLimit(context, user, "Text", {
                ...(chargeKey !== undefined && { chargeKey }),
                ...(windowStart !== undefined && { windowStart }),
            });
        };
    }

    // Create or continue thread
    let threadId: string;
    let messageId: string;

    if (resumed) {
        threadId = resumed.threadId;
        messageId = resumed.messageId;

        if (isGuestSend) {
            // The dead send saved the note but may not have marked it sent; a failure is logged and settled later (`settleSend`).
            try {
                await context.runMutation(internal.chat.guest_links.recordResumedGuestNoteSent, {
                    messageId: body.guestMessageId as Id<"threadGuestMessages">,
                    savedMessageId: messageId,
                    userId,
                });
            } catch (error) {
                chatLogger.error("[GuestLink] Could not record a resumed send's note:", error);
            }
        } else {
            // The dead send's title jobs were to be scheduled after its run, which it never queued.
            scheduleTitleJobs(threadId, messageId, startTitleJobs(contentType, resumed.newThread === true));
        }
    } else if (validThreadId && body.regenerate && body.parentId) {
        // Regenerate: a SIBLING reply to the same prompt row (see
        // `agent/branch-tree.ts`). This used to save a copy of the prompt, which
        // appended a duplicate turn at the end and left the old reply behind it.
        // A regenerate writes a sibling reply, so a locked chat needs its proof here.
        // The gate runs first: with a valid proof the prompt read below passes the lock filter.
        const regenerateGate = await context.runQuery(internal.chat.functions.gateThreadAction, {
            level: "write",
            threadId: validThreadId as Id<"threads">,
            unlockProof: body.unlockProof,
            userId,
        });

        if (regenerateGate.outcome === "locked") {
            return threadLockedResponse();
        }

        const [[prompt], regenerateThread] = await Promise.all([
            context.runQuery(internal.agent.messages.getMessagesByIds, {
                messageIds: [body.parentId as Id<"messages">],
                threadId: validThreadId as Id<"threads">,
                unlockProof: body.unlockProof,
            }),
            context.runQuery(internal.agent.threads.getThreadInternal, { threadId: validThreadId as Id<"threads"> }),
        ]);

        if (!prompt || prompt.threadId !== validThreadId || prompt.message?.role !== "user" || regenerateThread?.userId !== userId) {
            return Response.json({ error: "Invalid regenerate target" }, { status: 400 });
        }

        // The new reply will be the prompt's latest child, so pointing the
        // thread at the prompt puts it on the displayed path once it exists.
        await context.runMutation(internal.agent.branches.setActiveLeaf, {
            messageId: prompt._id as Id<"messages">,
            // A regenerate saves no prompt to carry the session's mark, and the reply follows what it sent (a system prompt): an admin acting
            // as the owner, an extension's grant or a sign-in that could not be placed marks the chat (`agent/others-words.ts`).
            ...((placed === undefined || placed.impersonating === true || placed.extension === true) && { notOwn: true }),
            runModel: effectiveModel,
            threadId: validThreadId as Id<"threads">,
        });

        threadId = validThreadId;
        messageId = prompt._id;
    } else if (validThreadId) {
        // Existing thread: use agent to continue and save message
        // An HTTP action has no `ctx.services`: this agent only SAVES the user's
        // message. The reply is generated by `runStreamingAgent` on the jobs queue.
        // Save message. `metadata.fileIds` is the attachment channel `saveMessages` reads
        // (see `SaveMessagesArgs.metadata` -> `base?.fileIds`), so it is typed, not `any`.
        const attachmentFileIds = body.fileIds && body.fileIds.length > 0 ? body.fileIds : undefined;
        // A send with a client id saves in the mutation that checks its claim and records the ids on it. A fresh send saves there too,
        // with or without one, so its context reset and its prompt commit together, as does one that ends its draft:
        // here, past every refusal and the charge, so a
        // send that is refused, fails or repeats a saved one never clears.
        const savePrompt = async (): Promise<{ messageId: string }> => {
            // The attachments are saved below: refused rather than saved once the file's claim can no longer hold a lock back.
            assertAttachWindow();

            if (startClaim !== undefined || freshContext || sentDraft !== undefined) {
                // A shared thread's prompt is stored masked with the sender's terms (the mutation cannot read another shard's terms).
                const shared = await sharedBatchMaskFor(context, validThreadId as Id<"threads">, userId);

                return await context.runMutation(internal.chat.start_claim.saveStartPrompt, {
                    ...(startClaim !== undefined && { claim: startClaim }),
                    ...(freshContext && {
                        clearContext: {
                            clientId: startClaim?.key ?? crypto.randomUUID(),
                            ...(body.unlockProof !== undefined && { unlockProof: body.unlockProof }),
                        },
                    }),
                    ...(attachmentFileIds && { fileIds: attachmentFileIds }),
                    ...(shared && { maskOwner: shared.owner }),
                    messageContent: shared ? maskContentParts(shared.mask, messageContent) : messageContent,
                    model: effectiveModel,
                    ...(body.parentId !== undefined && { parentId: body.parentId }),
                    ...(sentDraft !== undefined && { sentDraft }),
                    threadId: validThreadId,
                    userId,
                });
            }

            // An HTTP action has no `ctx.services`: this agent only SAVES the user's
            // message. The reply is generated by `runStreamingAgent` on the jobs queue.
            // A media prompt's agent only saves the message: an image or video model has no chat model to refuse it for.
            const agent = await getAgent(effectiveModel, { gateway: NO_SERVICE_FETCH, media: contentType !== "text", userId });

            return await agent.saveMessage(context, {
                fromUser: true,
                message: { content: messageContent, role: "user" },
                ...(attachmentFileIds && { metadata: { fileIds: attachmentFileIds } }),
                promptMessageId: body.parentId,
                threadId: validThreadId,
                // The sender, not the thread's owner: a collaborator's prompt in a shared chat names them.
                userId,
            });
        };

        const result = await savePrompt().catch(async (error: unknown) => {
            // Released, or marked sent if the save committed after all.
            const released = await releaseGuestSend();

            if (freshContext) {
                // A refused reset or a failed save left nothing behind: the charge goes back. Not when the claim was not given back:
                // a retry that holds it, or the save itself, relies on the same charge. An expired file window is `runChatStart`'s.
                if (released && !isAttachWindowExpired(error)) {
                    await charge.refund?.();
                }

                // A chat locked or unshared since the gate reads as not found, as for the stream below.
                const refusal = startRefusalOf(error);

                if (refusal !== undefined) {
                    return refusal;
                }
            }

            throw error;
        });

        if (result instanceof Response) {
            return result;
        }

        threadId = validThreadId;
        messageId = result.messageId;

        // One write records the saved message and marks the note sent; a failed one is logged and settled later (`settleSend`).
        if (guestSend !== undefined) {
            try {
                const recorded = await context.runMutation(internal.chat.guest_links.recordGuestNoteSent, {
                    claimedAt: guestSend,
                    messageId: body.guestMessageId as Id<"threadGuestMessages">,
                    savedMessageId: messageId,
                });

                if (!recorded) {
                    chatLogger.warn("[GuestLink] A sent note's record found its send taken over", { savedMessageId: messageId });
                }
            } catch (error) {
                chatLogger.error("[GuestLink] Could not record a sent note:", error);
            }
        }

        // Title generation for existing threads too — scheduled after the agent run below.
        // A guest note's text never reaches the title model.
        if (!isGuestSend) {
            scheduleTitleJobs(threadId, messageId, startTitleJobs(contentType, false));
        }
    } else {
        // The organization goes in with the insert, so no chat exists without it. Read first: a failed lookup refuses the
        // request before anything is saved, rather than leaving a chat a later run would cap by a broader space.
        const threadOrganizationId = await sessionOrganizationPromise;

        // New thread: batched creation. Its attachments are saved with it, so the file's claim must still cover the save.
        try {
            assertAttachWindow();
        } catch (error) {
            await releaseStartClaim();

            throw error;
        }

        const result = await context
            .runMutation(internal.chat.functions.createThreadWithInitialMessage, {
                // A plain hosted text thread only: a guest, a media thread and a custom endpoint have nothing to route.
                ...(body.autoModel === true && contentType === "text" && !isAnonymous && MODEL_LOOKUP.has(effectiveModel) && { autoModel: true }),
                customSystemPrompt: body.customSystemPrompt,
                enabledFeatures: body.enabledFeatures,
                fileIds: body.fileIds,
                language: body.language,
                messageContent,
                mode: body.mode,
                model: effectiveModel,
                ...(threadOrganizationId && { organizationId: threadOrganizationId }),
                // An impersonating admin's or a grant session's new chat never takes the owner's `full` default: a grant (the browser
                // extension relays page text into a chat) would otherwise run unasked (`callerRestrictsFull`).
                ...((placed?.impersonating === true || placed?.extension === true || requestSignInIsGrant(identity)) && { impersonated: true }),
                // The owner's own sign-in, the desktop and phone apps included: only then is the chat stamped as holding their words alone.
                ...(placed !== undefined && placed.impersonating !== true && placed.extension !== true && { typedByOwner: true }),
                reasoningEffort: body.reasoningEffort,
                statelessMode: body.statelessMode,
                // Temporary only when the client asked for it; the composer applies the user's default itself.
                ...(body.projectId && body.temporary !== true && { projectId: body.projectId }),
                ...(body.temporary === true && { retentionHours: body.retentionHours, temporary: true }),
                ...(sentDraft !== undefined && { sentDraft }),
                ...(startClaim !== undefined && { startClaim }),
                // A media thread is titled from its prompt, with no model call.
                ...(contentType !== "text" && { title: mediaThreadTitle(body.prompt) }),
                userId,
            })
            .catch(async (error: unknown) => {
                await releaseStartClaim();

                throw error;
            });

        threadId = result.threadId;
        messageId = result.messageId;

        // Title + category generation — scheduled after the agent run below.
        scheduleTitleJobs(threadId, messageId, startTitleJobs(contentType, true));
    }

    // Create persistent stream + schedule agent (text content only)
    let streamId: string | null = null;
    let streamToken: string | undefined;

    // The prompt is saved from here on: a stream or run that fails still ends a sub-agent's wait (`afterSave`, once).
    try {
        if (contentType === "text") {
            const activeOrganizationId = await activeOrganizationPromise;
            let goalId: Id<"threadGoals"> | undefined;

            if (body.goal !== undefined && goalConfig?.ok) {
                const started = await context.runMutation(internal.chat.goals.internal.startGoal, {
                    // The goal's config was checked with the resolved model; a resumed send runs on its saved one.
                    config: { ...goalConfig.value, model: effectiveModel },
                    ...(typeof body.goal.maxRounds === "number" && { maxRounds: body.goal.maxRounds }),
                    ...(activeOrganizationId && { organizationId: activeOrganizationId }),
                    promptMessageId: messageId,
                    ...(startClaim !== undefined && { startClaim }),
                    // The trimmed text the length check above passed, so a padded goal cannot fail validation after the charge.
                    text: goalText,
                    threadId: threadId as Id<"threads">,
                    userId,
                });

                if (!started.ok) {
                    // The prompt is saved though its goal is refused: it moved the thread past what it waited on all the same.
                    await afterSave(threadId);

                    return Response.json({ error: started.error }, { status: 400 });
                }

                goalId = started.goalId;
            }

            const startRefusalByGate = async (): Promise<Response | undefined> => {
                const gate = await context
                    .runQuery(internal.chat.functions.gateThreadAction, {
                        level: "write",
                        threadId: threadId as Id<"threads">,
                        unlockProof: body.unlockProof,
                        userId,
                    })
                    .catch(() => undefined);

                if (gate?.outcome === "locked") {
                    return threadLockedResponse();
                }

                return gate?.outcome === "denied" ? Response.json({ code: THREAD_NOT_FOUND_CODE, error: "Thread not found" }, { status: 404 }) : undefined;
            };

            try {
                streamId = await context.runMutation(internal.chat.streaming.createStreamWithMessage, {
                    ...(goalId && { goalId }),
                    messageId,
                    ...(startClaim !== undefined && { startClaim }),
                    streamingConfig,
                    threadId,
                    ...(body.unlockProof !== undefined && { unlockProof: body.unlockProof }),
                    userId,
                });
            } catch (error) {
                // A lock or a revoked share that landed after the send's gate passed: the stream's own check refused it.
                // The worker may rebuild the error without its `data`, so the code is not the only way to know: the chat's own gate says.
                const refusal = startRefusalOf(error) ?? (await startRefusalByGate());

                if (refusal !== undefined) {
                    await releaseStartClaim();
                    // The prompt is saved (and a goal may have started): what waits on a new message in this chat is settled as for any save.
                    await afterSave(threadId);

                    return refusal;
                }

                throw error;
            }

            streamToken = await createStreamToken(streamId!, userId, threadId, signingSecret);

            // On the jobs queue, not the scheduler: the SchedulerDO runs jobs one at a
            // time, so a scheduled run waited behind every other user's run and
            // behind this request's own title jobs (`lib/job-queue.ts`).
            await enqueueRun({ messageId, streamId: streamId!, threadId });

            // The thread's `running` status was set with the stream, in
            // `createStreamWithMessage`.
        }
    } catch (error) {
        await afterSave(threadId);

        throw error;
    }

    // A claimed send records each title job it scheduled, so a resend schedules only one it could not.
    const [, scheduledTitleJobs] = await Promise.all([afterSave(threadId), runTitleJobs()]);

    if (startClaim !== undefined) {
        await recordTitlesScheduled(startClaim, messageId, scheduledTitleJobs);
    }

    return Response.json(
        {
            contentType,
            messageId,
            streamId,
            streaming: contentType === "text",
            streamToken,
            ...(contentType !== "text" && { streamingConfig }),
            threadId,
        },
        { status: 200 },
    );
};

/**
 * `/chat/edit`. The attach's claim is taken after the thread's gate, inside `editMessageAttached`, and released here once the
 * edit has answered, so the claim covers the file reads and the save.
 */

export const editMessageHttpAction = async (context: HttpActionCtx, request: Request) => {
    const holder: { attach?: FileAttach; refundCharge?: () => Promise<void>; threadAttach?: ThreadAttach } = {};

    try {
        return await editMessageAttached(context, request, holder);
    } finally {
        await holder.attach?.release();
        await holder.threadAttach?.release();
    }
};

const editMessageAttached = async (
    context: HttpActionCtx,
    request: Request,
    holder: { attach?: FileAttach; refundCharge?: () => Promise<void>; threadAttach?: ThreadAttach },
) => {
    const {
        content,
        draftFrom: rawDraftFrom,
        fileIds,
        messageId,
        unlockProof,
        voiceTranscript: rawVoiceTranscript,
    } = (await request.json()) as {
        content: ({ text: string; type: "text" } | { image: string; type: "image" } | { data: string; filename?: string; mimeType?: string; type: "file" })[];
        /** As `/chat/start`'s: the edit's text holds a draft the owner did not type. */
        draftFrom?: string;
        /** The files the edited message is to have. Absent, it keeps everything that was attached to it: a client that edits the text names no files. */
        fileIds?: string[];
        messageId: string;
        unlockProof?: string;
        /** As `/chat/start`'s: the words of the voice note the edited message keeps. */
        voiceTranscript?: string;
    };
    const voiceTranscript = parseVoiceTranscript(rawVoiceTranscript);

    if (voiceTranscript === null) {
        return Response.json({ error: "Invalid voiceTranscript" }, { headers: { "Content-Type": "application/json" }, status: 400 });
    }

    const draftFrom = parseNotTypedDraft(rawDraftFrom);

    if (draftFrom === null) {
        return Response.json({ error: "Invalid draftFrom" }, { headers: { "Content-Type": "application/json" }, status: 400 });
    }

    // Validate messageId format
    if (!messageId || !isValidDocumentIdFormat(messageId)) {
        return Response.json({ error: "Invalid message ID format" }, { headers: { "Content-Type": "application/json" }, status: 400 });
    }

    // The body is untrusted JSON: a file list that is not a list is refused before anything iterates it.
    if (fileIds !== undefined && !Array.isArray(fileIds)) {
        return Response.json({ error: "Could not attach the file" }, { headers: { "Content-Type": "application/json" }, status: 400 });
    }

    // Validate fileIds format if provided
    if (fileIds && fileIds.length > 0) {
        for (const fileId of fileIds) {
            if (!isValidDocumentIdFormat(fileId)) {
                return Response.json({ error: `Invalid file ID format: ${fileId}` }, { headers: { "Content-Type": "application/json" }, status: 400 });
            }
        }
    }

    let user: BetterAuthUser | undefined;

    try {
        user = await getCurrentUserInternal(context);
    } catch (error) {
        // Handle OIDC token verification errors - might be stale session
        if (isStaleSessionError(error)) {
            return Response.json(
                {
                    error: "SESSION_EXPIRED",
                    message: "Your session has expired. Please refresh the page and try again.",
                },
                { headers: { "Content-Type": "application/json" }, status: 401 },
            );
        }

        // Re-throw other errors
        throw error;
    }

    if (!user) {
        return Response.json({ error: "Not authenticated", message: "User not found" }, { headers: { "Content-Type": "application/json" }, status: 401 });
    }

    const userId = user._id;

    if (!userId) {
        return Response.json(
            { error: "User ID is required", message: "User ID not found in session" },
            { headers: { "Content-Type": "application/json" }, status: 401 },
        );
    }

    // Read alongside the rest: whether an admin acting as the owner or a browser extension sends the edit, which marks it as not typed.
    const signInMarksPromise = signInMarks(context, userId);

    try {
        // Get the message to find its thread. The thread is not known yet, so the raw row is read and the gate below decides.
        const messages = await context.runQuery(internal.agent.messages.getMessagesByIdsUnfiltered, { messageIds: [messageId as Id<"messages">] });

        if (!messages || messages.length === 0) {
            return Response.json({ error: "Message not found" }, { headers: { "Content-Type": "application/json" }, status: 404 });
        }

        const message = messages[0];

        if (!message) {
            return Response.json({ error: "Message not found" }, { headers: { "Content-Type": "application/json" }, status: 404 });
        }

        const { threadId } = message;

        // Get thread to determine model
        const thread = await context.runQuery(internal.agent.threads.getThreadInternal, { threadId: threadId as Id<"threads"> });

        // A message in a thread the caller does not own answers exactly like a message that does not exist,
        // so a message id cannot be probed (a locked chat's included).
        if (!thread || thread.userId !== userId) {
            return Response.json({ error: "Message not found" }, { headers: { "Content-Type": "application/json" }, status: 404 });
        }

        // The chat's claim is taken with its access check, so the chat's lock waits for the edit's save (`beginThreadAttach`).
        // An edit starts a new reply, so it waits like a send while a pull request watch is waking this chat: refused before anything is
        // written (`source-control/pr-watch-wake-lease.ts`), the same thread-keyed check.
        if ((await context.runQuery(internal.source_control.pr_watch_wake_lease.wakeLeaseHeldFor, { threadId: threadId as Id<"threads"> })) === true) {
            return Response.json({ code: "PR_WATCH_WAKING", error: "A pull request watch is replying to this chat. Try again in a moment." }, { status: 409 });
        }

        const threadAttach = await beginThreadAttach(context, { fileIds, regenerate: false, threadId, unlockProof, userId });

        holder.threadAttach = threadAttach;

        if (threadAttach.refusal) {
            return threadAttach.refusal;
        }

        // An edit writes a sibling prompt and a reply into the thread: a locked chat needs its proof.
        const gateResult = await context.runQuery(internal.chat.functions.gateThreadAction, {
            level: "write",
            threadId: threadId as Id<"threads">,
            unlockProof,
            userId,
        });

        if (gateResult.outcome === "locked") {
            return threadLockedResponse();
        }

        if (gateResult.isWorker) {
            return workerThreadResponse();
        }

        // The reply would come from a cloud model, in a thread the desktop owns.
        if (gateResult.hostRun) {
            return hostRunThreadResponse();
        }

        const pausedRefusal = await pausedSendRefusal(context, { threadId, userId });

        if (pausedRefusal) {
            return pausedRefusal;
        }

        // The edit's files are checked on the caller's own shard too: this route runs on the thread owner's (`onThreadShard`).
        // The claim is held from here until the outer handler answers.
        const fileAttach = await beginFileAttach(context, { fileIds, threadId, unlockProof, userId });

        if (fileAttach.refusal) {
            return fileAttach.refusal;
        }

        holder.attach = fileAttach;

        // An edit of a guest's note the owner sent on is still the guest's words: it keeps the mark and the note's id.
        const guestNoteId = guestNoteIdOfMessage(message.message as Parameters<typeof guestNoteIdOfMessage>[0]);
        // An edit of what nobody typed keeps what sent it.
        const origin = promptOriginOf(message.message as Parameters<typeof promptOriginOf>[0]);
        // So does text the owner did not type (`lib/not-typed-text.ts`), and an admin acting as the owner marks the edit.
        const notTyped = mergeNotTypedMarks(
            notTypedMarksOfMessage(message.message as Parameters<typeof notTypedMarksOfMessage>[0]),
            notTypedMarksOfDraftFrom(draftFrom),
            await signInMarksPromise,
        );

        // A stateless reply saves its prompt again from the plain text (`streamAsync`), an untagged copy of the guest's words
        // under the tagged edit: refused there, before anything is saved or charged.
        if (guestNoteId !== undefined && thread.statelessMode === true) {
            return Response.json(
                { error: "A guest's message cannot be edited in a chat without memory." },
                { headers: { "Content-Type": "application/json" }, status: 400 },
            );
        }

        // The reply is generated by `streamAsync`, which builds its own agent;
        // this handler only saves the edit.
        // A switched thread's reply runs on what the path above the edited prompt ends on.
        const model =
            (await context.runQuery(internal.agent.agent_switch.getRunAgentModel, {
                replacedMessageId: messageId as Id<"messages">,
                threadId: threadId as Id<"threads">,
            })) ??
            ((thread.model as string) || "openrouter/anthropic/claude-3.5-sonnet");

        // The path's model may have been picked before a plan lapsed (or by a collaborator, against their plan):
        // the edit's reply runs under the owner's plan, so a paid model it can no longer run is refused here, as a
        // send would be, before the edit is saved.
        const pathModel = enabledModelOf(model, { mode: "text" });

        if (pathModel) {
            try {
                await assertPaidModel(context, userId, pathModel);
            } catch (error) {
                if (error instanceof LunoraError) {
                    return Response.json(
                        { error: "MODEL_REQUIRES_PLAN", message: error.message },
                        { headers: { "Content-Type": "application/json" }, status: 403 },
                    );
                }

                throw error;
            }
        }

        // Convert content to message format. What was attached stays as it was saved, not read again: it is in this chat already, and a file
        // whose text could be read once is not lost for being gone or changed since. The transcript of a recording is added with it, below.
        const kept =
            fileIds === undefined ? splitAttachedParts<{ type: string }>(message.message?.content).attached.filter((part) => !isVoiceTranscriptPart(part)) : [];
        const messageContent: any[] = [];
        let keepsRecording = kept.some((part) => isRecording(part));
        const savedFileIds = (fileIds ?? message.fileIds) as Id<"chatFiles">[] | undefined;

        messageContent.push(...kept);

        // Add file parts if fileIds are provided
        if (fileIds && fileIds.length > 0) {
            try {
                // A late read is refused as well as a late save (`FileAttach.assertWindow`).
                holder.attach?.assertWindow();

                // Process files in parallel for better performance
                const fileResults = await Promise.all(
                    fileIds.map(async (fileId) => {
                        // Same check as `/chat/start`: the caller stored it, or it is
                        // already on a message in this thread.
                        const {
                            extractedChars,
                            extractedText,
                            extractedTextKey,
                            extractionJobId,
                            extractionReason,
                            extractionStatus,
                            file,
                            filePart,
                            imagePart,
                            isTooLargeToSend,
                        } = await getFile(context as HttpActionCtx & { storage: Signer }, fileId, {
                            threadId: threadId as string,
                            unlockProof,
                            userId,
                        });

                        return {
                            columns: { extractedChars, extractedText, extractedTextKey, fileId, filename: file.filename },
                            fileId,
                            filename: file.filename,
                            filePart,
                            imagePart,
                            unread: unreadDocumentPart(file.filename, {
                                extractionJobId,
                                extractionReason,
                                extractionStatus,
                                isTooLargeToSend,
                                mediaType: filePart.mediaType,
                            }),
                        };
                    }),
                );

                keepsRecording = fileResults.some(({ fileId, filePart }) => isRecording(filePart) && message.fileIds?.includes(fileId as Id<"chatFiles">));

                // One at a time, under one budget for the message's document text (`lib/extracted-text.ts`).
                const texts = await readDocumentTexts(
                    context,
                    fileResults.map(({ columns }) => columns),
                    0,
                    documentBudgetBytes(model, await documentBudgetOptions(context, { auto: false, model, threadId: threadId as string, userId })),
                );

                for (const [index, { filename, filePart, imagePart, unread }] of fileResults.entries()) {
                    const chosen = attachmentContentPart({ filename, filePart, imagePart, text: texts[index], unread });

                    if (chosen) {
                        messageContent.push(chosen.part as never);
                    }
                }
            } catch (error) {
                if (isAttachWindowExpired(error)) {
                    return attachWindowExpiredResponse();
                }

                if ((error as { code?: unknown }).code === "NOT_FOUND") {
                    return Response.json({ error: "File not found" }, { headers: { "Content-Type": "application/json" }, status: 404 });
                }

                chatLogger.error("Error processing file:", error);

                return Response.json({ error: "Could not attach the file" }, { headers: { "Content-Type": "application/json" }, status: 400 });
            }
        }

        // Add text and other content parts
        let droppedHiddenOnlyText = false;

        for (const part of content) {
            switch (part.type) {
                case "file": {
                    // The wire field is `mimeType`; every consumer downstream — the ai-sdk
                    // `FilePart` and `vMessage`'s `file-data` variant — spells it `mediaType`.
                    // Emitting `mimeType` here produced a part no serializer would accept.
                    messageContent.push({
                        data: part.data,
                        filename: part.filename,
                        mediaType: part.mimeType,
                        type: "file",
                    });

                    break;
                }
                case "image": {
                    messageContent.push({ image: part.image, type: "image" });

                    break;
                }
                case "text": {
                    if (typeof part.text !== "string") {
                        return Response.json({ error: "A text part needs a text string" }, { headers: { "Content-Type": "application/json" }, status: 400 });
                    }

                    // The edit is a prompt like any other: the composer strips, and this is the check no client can skip.
                    const { removed, text } = stripHiddenText(part.text);

                    // A text part that was only hidden characters is dropped; the edit is refused below only when nothing else is left.
                    if (removed > 0 && text.trim() === "") {
                        droppedHiddenOnlyText = true;

                        break;
                    }

                    const edited = guestNoteId === undefined ? { text, type: "text" as const } : guestTextPart(text, guestNoteId);

                    messageContent.push(origin === undefined ? withNotTypedMarks(edited, notTyped) : withOrigin(edited, origin, notTyped));

                    break;
                }
                // No default
                default: {
                    break;
                }
            }
        }

        // After the typed text, which the run below reads as the prompt. An edit that keeps the recording keeps its words, sent again or
        // not; another recording never takes them over.
        const storedTranscript = keepsRecording ? storedTranscriptOf(message.message?.content) : undefined;
        const keptTranscript = messageContent.some((part) => isRecording(part)) ? (voiceTranscript ?? storedTranscript) : undefined;

        if (keptTranscript !== undefined) {
            const part = withNotTypedMarks(voiceTranscriptPart(keptTranscript), notTyped);

            messageContent.push(
                guestNoteId === undefined ? part : { ...part, providerOptions: { neore: { ...part.providerOptions.neore, guestText: guestNoteId } } },
            );
        }

        if (droppedHiddenOnlyText && messageContent.length === 0) {
            return Response.json(
                { error: "The prompt is empty after removing hidden characters" },
                { headers: { "Content-Type": "application/json" }, status: 400 },
            );
        }

        // Only a prompt can be edited. The edit is saved as a SIBLING of the
        // original (see `agent/branch-tree.ts`): the original and every reply
        // after it stay in the thread, one switch away. This used to delete them.
        if (message.message?.role !== "user") {
            return Response.json({ error: "Only user messages can be edited" }, { headers: { "Content-Type": "application/json" }, status: 400 });
        }

        // A shared chat's rows are stored masked with the owner's terms, an edit as a send. Read before the charge: a list that cannot be read refuses the edit.
        const shared = await sharedBatchMaskFor(context, threadId as Id<"threads">, userId);
        // Kept parts of a masked row are masked already; a second pass would break their placeholders.
        const editedRow =
            shared && kept.length > 0 ? await context.runQuery(internal.agent.messages.typedPromptRow, { messageId: messageId as Id<"messages"> }) : null;
        const isKeptMasked = editedRow?.masked === true;

        // An edit regenerates the reply, so it spends the same daily message quota
        // as `/chat/start` — it used to be an uncounted way to generate.
        // Charged after every refusal above (hidden-only text, a missing file, a non-prompt), so a refused edit costs nothing.
        // Before the charge, not only before the save: an edit out of its file window is refused without taking quota.
        holder.attach?.assertWindow();

        const editLimit = await chargeDailyLimit(context, user, "Text");

        if (!editLimit.ok) {
            return Response.json(
                { error: "DAILY_MESSAGE_LIMIT_REACHED", message: "You've reached your daily message limit.", retryAfter: editLimit.retryAfter },
                { headers: { "Content-Type": "application/json" }, status: 403 },
            );
        }

        // Given back if the window closes before the save (the catch below).
        const { windowStart } = editLimit;

        holder.refundCharge = async () => {
            await refundDailyLimit(context, user, "Text", { ...(windowStart !== undefined && { windowStart }) });
        };

        // The edit's attachments are saved with it: refused rather than saved once the file's claim can no longer hold a lock back.
        holder.attach?.assertWindow();

        const editedMessageId = await context.runMutation(internal.agent.branches.saveEditedSibling, {
            fileIds: savedFileIds,
            ...(shared && { maskOwner: shared.owner }),
            message: {
                content: shared
                    ? [...(isKeptMasked ? kept : maskContentParts(shared.mask, kept)), ...maskContentParts(shared.mask, messageContent.slice(kept.length))]
                    : messageContent,
                role: "user",
            },
            // The marks ride on the text parts alone: an edit left with only files would save no mark of who sent it.
            ...(hasNotTypedMarks(notTyped) && { notOwn: true }),
            originalMessageId: messageId as Id<"messages">,
            userId,
        });

        // Get thread settings for generation
        const appThread = await context.runQuery(internal.chat.functions.getThreadSettings, {
            threadId,
        });

        // All of it, as a first send's prompt: a document's text comes first, and the typed words after it.
        const editedTextContent = textBesideNote(messageContent);
        const noteText = voiceNoteTextOf(messageContent);

        // Trigger a new generation after editing, on the jobs queue like
        // `/chat/start`'s run (a long run must not hold a scheduler lane).
        // `streamAsync` has no row to claim, so `once` claims the delivery for
        // it — a redelivery must not generate a second reply. A delivery that
        // dies mid-run leaves an error under the edit (`chat/edit-abandon.ts`).
        await enqueueJob(
            internal.chat.functions.streamAsync,
            {
                customSystemPrompt: appThread?.customSystemPrompt,
                enabledFeatures: appThread?.enabledFeatures,
                ...(savedFileIds && savedFileIds.length > 0 && { fileIds: savedFileIds.slice(0, MAX_ATTACHED_FILES) }),
                messageId: editedMessageId,
                model: model as string,
                parentId: editedMessageId, // Use the edited message as parent
                ...(hasNotTypedMarks(notTyped) && { notTyped }),
                // From the sign-in, never from the body: the space of a chat with none of its own, whose model list holds for the reply.
                ...sessionOrganizationArgs(await readSessionOrganization(context, userId)),
                prompt: editedTextContent,
                reasoningEffort: appThread?.reasoningEffort,
                statelessMode: appThread?.statelessMode,
                threadId,
                ...(noteText !== undefined && { voiceNoteText: noteText }),
            },
            {
                once: {
                    onLapse: { args: { promptMessageId: editedMessageId, threadId }, ref: internal.chat.edit_abandon.failAbandonedEditReply },
                    userId,
                },
            },
        );

        return Response.json(
            {
                messageId: editedMessageId,
                streaming: true,
                success: true,
                threadId,
            },
            {
                headers: { "Content-Type": "application/json" },
                status: 200,
            },
        );
    } catch (error) {
        if (isAttachWindowExpired(error)) {
            await holder.refundCharge?.();

            return attachWindowExpiredResponse();
        }

        chatLogger.error("Error editing message:", error);

        const errorMessage = userFacingError(error)?.message ?? "Failed to edit message";

        return Response.json(
            { error: errorMessage },
            {
                headers: { "Content-Type": "application/json" },
                status: 500,
            },
        );
    }
};

/** The answer to a media request whose reference the server refuses (`/chat/start` and `/chat/media` alike): the web shows `message`. */
const referenceRefusedResponse = (): Response =>
    Response.json(
        { error: "File not found", message: "A reference image is no longer available. Remove it and try again." },
        { headers: { "Content-Type": "application/json" }, status: 404 },
    );

/** Upper bound on images per `/chat/media` call — each one is a parallel paid generation. */
const MAX_IMAGES_PER_REQUEST = MEDIA_RUN_STAMP_MAX_IMAGES;

/** What a refused run's failed reply calls the run (`chat/media-refusal.ts`). */
const MEDIA_LABEL: Record<string, string> = { audio: "Audio", image: "Image", video: "Video" };

/** The daily quota each media content type is charged to. */
const MEDIA_LIMIT_KIND: Partial<Record<string, Exclude<DailyLimitKind, "Text">>> = { audio: "Audio", image: "Image", video: "Video" };

/**
 * Whether any chat a media reference sits in is refused to the caller. Each chat is read on its OWNER's shard
 * (`threadShardFor`), where its passcode rows and messages live; the unlock proof applies to the target chat only.
 */
const referenceChatsRefused = async (
    context: HttpActionCtx,
    { chatIds, threadId, unlockProof, userId }: { chatIds: string[]; threadId: string; unlockProof: string | undefined; userId: string },
): Promise<boolean> => {
    for (const chatId of chatIds) {
        const shardKey = await threadShardFor(context, userId, chatId);
        const { readable } = await inShard(
            context,
            shardKey,
            async (shardCtx) =>
                await shardCtx.runQuery(internal.chat.reference_gate.threadReadableOnShard, {
                    threadId: chatId,
                    unlockProof: chatId === threadId ? unlockProof : undefined,
                    userId,
                }),
        );

        if (!readable) {
            return true;
        }
    }

    return false;
};

/**
 * The URLs a media job receives for the request's references, or `null` when any reference is refused. A `msg:` reference
 * (`chat/reference-message.ts`) gets a URL the server signs from the stored key of the image it names, whatever the client sent; the
 * others keep their URL, which `chat/reference-gate.ts` has checked against the caller's row. The total is capped before any read.
 */
export const resolveMediaReferences = async (
    context: HttpActionCtx,
    {
        referenceIds,
        references,
        threadId,
        unlockProof,
        userId,
    }: { referenceIds: string[]; references: string[]; threadId: string; unlockProof: string | undefined; userId: string },
): Promise<string[] | null> => {
    if (
        referenceIds.length !== references.length ||
        referenceIds.length > REFERENCE_MEDIA_CAPS.images ||
        referenceIds.some((id) => typeof id !== "string") ||
        references.some((url) => typeof url !== "string")
    ) {
        return null;
    }

    const split = splitReferences(referenceIds, references);

    if (split === null) {
        return null;
    }

    let signed: string[] = [];

    if (split.messages.length > 0) {
        const { keys, refused } = await context.runQuery(internal.chat.reference_message.messageReferenceKeys, {
            references: split.messages.map(({ reference }) => reference),
            threadId,
        });

        if (refused) {
            return null;
        }

        signed = await Promise.all(keys.map(async (key) => await signedReadUrl((context as HttpActionCtx & { storage: Signer }).storage, key)));
    }

    if (split.others.length > 0) {
        const rows = await context.forShard(userId).runQuery(internal.chat.reference_gate.gateReferenceRowsOnCallerShard, {
            referenceIds: split.others.map(({ id }) => id),
            referenceImages: split.others.map(({ url }) => url),
            userId,
        });

        if (rows.refused || (await referenceChatsRefused(context, { chatIds: rows.chatIds, threadId, unlockProof, userId }))) {
            return null;
        }
    }

    // A `msg:` reference carries the URL the server signed; the others keep the one the vault check matched to their row.
    return mergeReferences(
        split,
        signed,
        split.others.map(({ url }) => url),
        "",
    );
};

/**
 * Media Generation HTTP Action
 *
 * Handles media generation (image, audio, video) with streamingConfig passed from client.
 * The setup (auth, thread, message, rate limit) is already done by /chat/stream.
 * Client receives streamingConfig from /chat/stream response and passes it here.
 */
export const mediaGenerationHttpAction = async (context: HttpActionCtx, request: Request) => {
    const traceId = request.headers.get("x-request-id") || crypto.randomUUID();

    const {
        messageId,
        streamingConfig,
        threadId: bodyThreadId,
        unlockProof,
    } = (await request.json()) as {
        messageId: string;
        streamingConfig?: {
            cinemaSettings?: CinemaSettings;
            contentType: string;
            duration?: number;
            imageSize?: string;
            model: string;
            negativePrompt?: string;
            numImages?: number;
            quality?: "standard" | "hd";
            /** One per reference image, in order: the picker's id for it (`chat/reference-gate.ts`). */
            referenceIds?: string[];
            referenceImages?: string[];
            seed?: number;
            style?: string;
        };
        /** Routes the request to the thread owner's shard (`onThreadShard`); must name the message's thread. */
        threadId?: string;
        unlockProof?: string;
    };

    // Validate messageId
    if (!messageId) {
        return Response.json({ error: "Missing required parameter: messageId" }, { headers: { "Content-Type": "application/json" }, status: 400 });
    }

    if (!isValidDocumentIdFormat(messageId)) {
        return Response.json({ error: "Invalid message ID format" }, { headers: { "Content-Type": "application/json" }, status: 400 });
    }

    // Validate streamingConfig
    if (!streamingConfig) {
        return Response.json({ error: "Missing required parameter: streamingConfig" }, { headers: { "Content-Type": "application/json" }, status: 400 });
    }

    // Authenticate user
    let user: BetterAuthUser | undefined;

    try {
        user = await getCurrentUserInternal(context);
    } catch (error) {
        if (isStaleSessionError(error)) {
            return Response.json(
                { error: "SESSION_EXPIRED", message: "Your session has expired.", traceId },
                { headers: { "Content-Type": "application/json" }, status: 401 },
            );
        }

        throw error;
    }

    if (!user) {
        return Response.json({ error: "Not authenticated" }, { headers: { "Content-Type": "application/json" }, status: 401 });
    }

    const authenticatedUserId = user._id;

    if (!authenticatedUserId) {
        return Response.json({ error: "User ID not found" }, { headers: { "Content-Type": "application/json" }, status: 401 });
    }

    // Get message to retrieve threadId and prompt content. The gate below refuses a locked thread without its proof.
    const messages = await context.runQuery(internal.agent.messages.getMessagesByIdsUnfiltered, { messageIds: [messageId as Id<"messages">] });
    const message = messages?.[0];

    if (!message) {
        return Response.json({ error: "Message not found" }, { headers: { "Content-Type": "application/json" }, status: 404 });
    }

    const { threadId } = message;

    if (!threadId || !isValidDocumentIdFormat(threadId)) {
        return Response.json({ error: "Invalid thread ID" }, { headers: { "Content-Type": "application/json" }, status: 400 });
    }

    // The body's `threadId` chose the shard; it must be the message's own thread.
    if (bodyThreadId !== undefined && bodyThreadId !== threadId) {
        return Response.json({ error: "Message does not belong to this thread" }, { headers: { "Content-Type": "application/json" }, status: 400 });
    }

    // Only a caller who may still WRITE to the thread may generate: authorship outlives a
    // grant, so a collaborator downgraded to view (or revoked) must not start paid
    // generations that land as replies in the owner's thread. As `/chat/start`.
    const access = await context.runQuery(internal.chat.functions.gateThreadAction, {
        level: "write",
        threadId: threadId as Id<"threads">,
        unlockProof,
        userId: authenticatedUserId,
    });

    if (access.outcome === "locked") {
        return threadLockedResponse();
    }

    if (access.outcome !== "ok") {
        return Response.json({ error: "Forbidden" }, { headers: { "Content-Type": "application/json" }, status: 403 });
    }

    // ...and only the message's author or the thread's owner: a collaborator's prompt row names the
    // collaborator, and the owner regenerates it (`/chat/start` allows only the owner to regenerate).
    if (message.userId !== authenticatedUserId && access.ownerId !== authenticatedUserId) {
        return Response.json({ error: "Forbidden" }, { headers: { "Content-Type": "application/json" }, status: 403 });
    }

    if (access.isWorker) {
        return workerThreadResponse();
    }

    // The reply would come from a cloud model, in a thread the desktop owns.
    if (access.hostRun) {
        return hostRunThreadResponse();
    }

    // The negative prompt is the client's: a string or nothing, cleaned of hidden characters as `/chat/start` cleans its own, and that
    // cleaned value is what is screened AND what the job gets. The prompt is the saved message's text, cleaned the same way.
    if (streamingConfig.negativePrompt !== undefined && typeof streamingConfig.negativePrompt !== "string") {
        return Response.json(
            { error: "Invalid negativePrompt", message: "The negative prompt must be text." },
            { headers: { "Content-Type": "application/json" }, status: 400 },
        );
    }

    const negativePrompt = streamingConfig.negativePrompt === undefined ? undefined : stripHiddenText(streamingConfig.negativePrompt).text;
    const prompt = stripHiddenText(message.text || "").text;

    // From here a refusal answers a run whose prompt `/chat/start` already saved (the write gate and the author check above passed): it also
    // leaves the failed reply a job would have left, so a reload does not show a prompt nothing answered (`chat/media-refusal.ts`), and
    // says so (`replySaved`), so the web shows that reply rather than its own error beside it. Nothing is charged or queued for it.
    const refuse = async (response: Response): Promise<Response> => {
        const body = (await response
            .clone()
            .json()
            .catch(() => {
                return {};
            })) as { error?: unknown; message?: unknown };
        let reason = "The run could not start.";

        if (typeof body.message === "string") {
            reason = body.message;
        } else if (typeof body.error === "string") {
            reason = body.error;
        }

        try {
            const written = await context.runMutation(internal.chat.media_refusal.failMediaPrompt, {
                error: reason.slice(0, 500),
                label: MEDIA_LABEL[streamingConfig.contentType] ?? "Media",
                model: typeof streamingConfig.model === "string" ? streamingConfig.model.slice(0, 500) : "",
                promptMessageId: messageId as Id<"messages">,
                threadId: threadId as Id<"threads">,
            });

            return written ? Response.json({ ...body, replySaved: true }, { headers: response.headers, status: response.status }) : response;
        } catch (error) {
            chatLogger.error("[chat/media] Could not record a refused run as a failed reply:", error);

            return response;
        }
    };

    // After the access gate, so a stranger learns nothing about what the owner paused. Before the prompt check, itself a model call.
    const pausedRefusal = await pausedSendRefusal(context, { threadId, userId: authenticatedUserId });

    if (pausedRefusal) {
        return await refuse(pausedRefusal);
    }

    // The prompt the job will give the provider is the saved message's, and the negative prompt is this request's. Checked before the
    // references are resolved (their claims) and before the charge: a refused prompt costs nothing and queues nothing. A guest never
    // reaches a paid call (refused below), so it is not asked about either. What is read is what is sent: every text of the saved message
    // but the image placeholder, an attached document's included.
    if (user.isAnonymous !== true) {
        const unsafe = await refuseUnsafeMediaPrompt(context, mediaPromptTexts({ negativePrompt, prompt: stripHiddenText(savedPromptText(message)).text }));

        if (unsafe) {
            return await refuse(unsafe);
        }
    }

    // Every reference is one of two kinds, each checked before any job is queued. A `msg:` id names an image of THIS chat's own
    // messages and is resolved by the server (`chat/reference-message.ts`); any other must be the caller's own row, under its own URL,
    // in a chat the caller may read here, checked on the caller's shard (`chat/reference-gate.ts`). A reference without its id, or with
    // a count that differs, is refused the same way.
    const references = streamingConfig.referenceImages ?? [];
    const referenceIds = streamingConfig.referenceIds ?? [];
    // Taken before the check: a lock applied after this instant refuses the job's own recheck.
    const referenceCheckedAt = Date.now();
    // When the request was taken: a Stop (`chat/media-stop.ts`) at or after it ends the job, an earlier one (an older run's) does not.
    const requestedAt = referenceCheckedAt;
    let referenceUrls = references;

    if (references.length > 0 || referenceIds.length > 0) {
        const resolved = await resolveMediaReferences(context, { referenceIds, references, threadId, unlockProof, userId: authenticatedUserId });

        if (resolved === null) {
            return await refuse(referenceRefusedResponse());
        }

        referenceUrls = resolved;
    }

    // Extract config from request body (already validated above)
    const { cinemaSettings, contentType, duration, imageSize, model, seed } = streamingConfig;

    // Every call here is a paid provider generation, and the route takes the model
    // and count from the body — so it carries its own gates rather than trusting
    // that `/chat/start` ran first:
    //  - guests never reach media (`/chat/start` pins them to a text model);
    //  - the count is clamped (it fans out into that many parallel generations);
    //  - each call is charged to the per-kind daily limit, which `/chat/start`
    //    no longer charges for media prompts.
    if (user.isAnonymous === true) {
        return await refuse(
            Response.json({ error: "Forbidden", message: "Sign in to generate media." }, { headers: { "Content-Type": "application/json" }, status: 403 }),
        );
    }

    const numberImages = Math.min(MAX_IMAGES_PER_REQUEST, Math.max(1, Math.trunc(Number(streamingConfig.numImages ?? 1)) || 1));
    const mediaLimitKind = MEDIA_LIMIT_KIND[contentType];
    // What this call charged, so a Stop before the provider's call gives it back (`chat/lib/media-stop-job.ts`). None for an admin or a tier with no limit.
    let charge: ChargeReceipt | undefined;

    if (mediaLimitKind) {
        const mediaLimit = await chargeDailyLimit(context, user, mediaLimitKind, contentType === "image" ? numberImages : 1);

        if (!mediaLimit.ok) {
            return await refuse(
                Response.json(
                    {
                        error: `DAILY_${mediaLimitKind.toUpperCase()}_LIMIT_REACHED`,
                        message: `You've reached your daily ${mediaLimitKind.toLowerCase()} generation limit.`,
                        retryAfter: mediaLimit.retryAfter,
                    },
                    { headers: { "Content-Type": "application/json" }, status: 403 },
                ),
            );
        }

        charge = mediaLimit.receipt;
    }

    // The organization the sign-in is in, read by the server: the media model is held to its model list on a chat with none of its own.
    // A sign-in that cannot be placed is carried on too: a chat with no organization of its own is then refused by the job, never judged personal.
    const { organizationId: policyOrganizationId, sessionOrganizationUnknown: policyOrganizationUnknown } = sessionOrganizationArgs(
        await readSessionOrganization(context, authenticatedUserId),
    );

    // Claimed once on the jobs queue (`lib/job-queue.ts`); if a delivery dies
    // mid-run, its pending row is failed rather than left spinning.
    // The lapse handler gets what it needs to give the charge back when the delivery died or never came (`chat/media-refund.ts`); the
    // receipt stays in these args (the claim row), never on a message row.
    // The job's id is made here, so a charge given back for a queue that failed to take the job (below) takes the same refund claim the job
    // checks before it calls the provider: a message the queue kept after all finds the refund taken and makes no call.
    const jobId = crypto.randomUUID();
    const mediaJobOptions = {
        once: {
            jobId,
            onLapse: {
                args: { threadId, ...(charge !== undefined && { charge, userId: authenticatedUserId }) },
                ref: internal.chat.media_abandon.failAbandonedMediaJob,
            },
            userId: authenticatedUserId,
        },
    };

    // The queue took no job: what was charged goes back at once (the lapse handler only knows a job that was delivered), and the prompt
    // gets its failed reply like any refused run.
    const queueFailed = async (error: unknown): Promise<Response> => {
        chatLogger.error("[chat/media] Could not queue a media job:", error);

        if (charge !== undefined) {
            await refundMediaCharge(context, { charge, jobId, userId: authenticatedUserId });
        }

        return await refuse(
            Response.json(
                { error: "MEDIA_QUEUE_UNAVAILABLE", message: "The generation could not be queued. Please try again." },
                { headers: { "Content-Type": "application/json", "Retry-After": "5" }, status: 503 },
            ),
        );
    };

    // Handle based on content type
    if (contentType === "image") {
        // Schedule image generation
        try {
            await enqueueJob(
                internal.chat.functions.generateImage,
                {
                    charge,
                    cinemaSettings,
                    imageSize: imageSize || "1:1",
                    model,
                    negativePrompt,
                    numImages: numberImages,
                    prompt,
                    // A reply to this prompt: a regenerate lands beside the earlier reply.
                    promptMessageId: messageId as Id<"messages">,
                    // Checked again when the job runs (`chat/reference-recheck.ts`): the ids pair with the URLs by position.
                    referenceCheckedAt: references.length > 0 ? referenceCheckedAt : undefined,
                    referenceIds: references.length > 0 ? referenceIds : undefined,
                    // A `msg:` reference carries the URL the server signed, never the client's.
                    referenceImages: streamingConfig.referenceImages === undefined ? undefined : referenceUrls,
                    requestedAt,
                    seed,
                    ...(policyOrganizationId && { policyOrganizationId }),
                    ...(policyOrganizationUnknown && { policyOrganizationUnknown }),
                    threadId,
                    userId: authenticatedUserId,
                    // Note: quality and style are provider-specific and would need to be handled
                    // in the generateImage function based on the provider being used
                },
                mediaJobOptions,
            );
        } catch (error) {
            return await queueFailed(error);
        }

        return Response.json(
            {
                contentType,
                messageId,
                success: true,
                threadId,
            },
            { headers: { "Content-Type": "application/json" }, status: 200 },
        );
    }

    // Handle audio generation
    if (contentType === "audio") {
        try {
            await enqueueJob(
                internal.chat.functions.generateAudio,
                {
                    charge,
                    model,
                    prompt,
                    // A reply to this prompt: a regenerate lands beside the earlier reply.
                    promptMessageId: messageId as Id<"messages">,
                    requestedAt,
                    ...(policyOrganizationId && { policyOrganizationId }),
                    ...(policyOrganizationUnknown && { policyOrganizationUnknown }),
                    threadId,
                    userId: authenticatedUserId,
                },
                mediaJobOptions,
            );
        } catch (error) {
            return await queueFailed(error);
        }

        return Response.json(
            {
                contentType,
                messageId,
                success: true,
                threadId,
            },
            { headers: { "Content-Type": "application/json" }, status: 200 },
        );
    }

    // Handle video generation
    if (contentType === "video") {
        try {
            await enqueueJob(
                internal.chat.functions.generateVideo,
                {
                    aspectRatio: imageSize, // Video uses aspectRatio instead of imageSize
                    charge,
                    cinemaSettings,
                    duration,
                    model,
                    prompt,
                    // A reply to this prompt: a regenerate lands beside the earlier reply.
                    promptMessageId: messageId as Id<"messages">,
                    requestedAt,
                    ...(policyOrganizationId && { policyOrganizationId }),
                    ...(policyOrganizationUnknown && { policyOrganizationUnknown }),
                    threadId,
                    userId: authenticatedUserId,
                },
                mediaJobOptions,
            );
        } catch (error) {
            return await queueFailed(error);
        }

        return Response.json(
            {
                contentType,
                messageId,
                success: true,
                threadId,
            },
            { headers: { "Content-Type": "application/json" }, status: 200 },
        );
    }

    return await refuse(
        Response.json(
            { error: "Invalid content type for media endpoint", message: "This kind of media cannot be generated here." },
            { headers: { "Content-Type": "application/json" }, status: 400 },
        ),
    );
};
