import type { ImageModelV2, JSONValue, LanguageModelV3 } from "@ai-sdk/provider";
import { getUser } from "../auth/lib/better-auth-queries";
import { isHostRunThread, refuseHostThread } from "../acp/lib/host-thread";
import { stampWordsMark } from "../agent/others-words";
import { callerSessionNotOwn } from "../auth/lib/caller-session";
import { signInMarks } from "./lib/sign-in-marks";
import { rowsAfterContextReset } from "../agent/context-reset";
import { type AgentRef, vAgentRef } from "../agent/agent-switch-validators";
import { withoutSwitchIds } from "../agent/agent-switch-logic";
import { MAX_ATTACHED_FILES } from "../agent/file-attach-claim";
import { forkEndByPaging } from "../agent/fork-end-paged";
import { FOLLOWUP_DISPATCH_TTL_MS, FOLLOWUP_PATH_LIMIT, followupModelRows, replyAnchorRow, suggestionTexts, withDeadline } from "../agent/followup-suggestions";
import { withoutSearchVectors } from "../agent/thread-search-plan";
import { callOnShard } from "../lib/cross-shard";
import { CLEANUP_RETRY } from "../agent/thread-search-triggers";
import { runAfterWithRetry } from "../lib/shard-scheduler";
import { isSearchIndexBuilding } from "../lib/search-index";
import { signDocsForDisplay } from "../agent/display-media";
import { rowsForViewer } from "../agent/connector-state-shape";
import { orgReaderMessageRow, orgReaderRowsBeforeUi, orgReaderUiMessage } from "../agent/org-reader-projection";
import { isOwnerOnlyPart, withholdOwnerOnlyParts, withholdPrivateToolPartFromReader } from "./lib/private-tool-results";
import {
    DEFAULT_FOLLOWUP_SUGGESTIONS_MODEL,
    DEFAULT_PROMPT_IMPROVEMENT_MODEL,
    DEFAULT_PROMPT_ITERATION_MODEL,
    DEFAULT_SUMMARIZATION_MODEL,
    DEFAULT_SYSTEM_PROMPT_OPTIMIZATION_MODEL,
    DEFAULT_THREAD_TITLE,
    DEFAULT_TITLE_GENERATION_MODEL,
    DEFAULT_USER_PROMPT_OPTIMIZATION_MODEL,
} from "@neore/ai/constants";
import type { ImageSize, ModelDefinition } from "@neore/ai/models";
import { effortForRun, exceedsFreePlanCap, FAL_IMAGE, MODEL_LOOKUP, REFERENCE_MEDIA_CAPS, resolveWorkflowModel, WORKFLOW_KIND_ACCEPTS } from "@neore/ai/models";
import { getFollowupSuggestionsPrompt, getThreadTitlePrompt } from "@neore/ai/prompts";
import { buildCinemaPrompt } from "@neore/ai/prompts/cinema";
import { markAiGeneratedImage, sniffImageMediaType, withPngOutput } from "@neore/ai/provenance";
import { stripHiddenText } from "@neore/ai/utils";
import {
    buildIteratePrompt,
    buildSystemOptimizerPrompt,
    buildUserOptimizerPrompt,
    isSystemOptimizerStyle,
    isUserOptimizerStyle,
    type SystemOptimizerStyle,
    type UserOptimizerStyle,
} from "@neore/ai/prompts/optimizer";
import type { LanguageModel, ModelMessage, SpeechModel } from "ai";
import { experimental_generateSpeech, generateImage as aiGenerateImage, generateText, Output, wrapLanguageModel } from "ai";
import type { PaginationResult } from "lunorash/server";
import { parseCustomModelId } from "@neore/ai/models";
import { LunoraError } from "lunorash/server";
import { v } from "lunorash/server";
import z from "zod/v4";

import { api } from "../_generated/api";
import { internal } from "../_generated/internal";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx as ActionContext, QueryCtx as QueryContext } from "../_generated/server";
import type { MutationCtx } from "../_generated/server";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
// Types from their declaring modules rather than the `agent/client` barrel —
// see the note in `chat/composite.ts` (since fixed; kept because it decouples
// generated output from the barrel's re-exports).
import type { MessageDoc, ThreadDoc } from "../agent/validators";
import { restoreOwnTexts, viewRowsFor } from "./sensitive-terms-store";
import type { UIMessage } from "../agent/ui-messages";
import { docsToModelMessages, listMessagesByThreadIdHandler, storeFile, toUIMessages } from "../agent/client";
import { publicMessage } from "../agent/messages";
import { discardUnsavedFiles } from "../agent/client/tool-approval";
import { autoRepairJsonMiddleware } from "../agent/client/middleware";
import { listActivePathPage, withBranchInfo } from "../agent/branches";
import { asTitle, dispatchStillHeld, TITLE_CHARGE_SCOPE, titleRequestDeadline } from "../agent/thread-title";
import { candidatesOnActivePath } from "../agent/branch-rows";
import {
    redactThreadForPublicViewer,
    requireOwnedThread,
    requireThreadPermissionInAction,
    resolveThreadReadAccess,
    type ThreadPermission,
} from "../agent/thread-read-access";
import { insertTemporaryThread, publicThread, threadForViewer } from "../agent/threads";
import { insertThread, patchThread } from "../agent/table-writes";
import { NEW_CHAT_SLOT } from "../drafts/rules";
import { endSentDraft } from "../drafts/store";
import { vSentDraft } from "../drafts/validators";
import { withoutUndefined } from "../lib/patch";
import { isThreadLocked, throwThreadLocked } from "../lib/thread-lock";
import { viaAdminOf } from "../sharing-history/record";
import { GOAL_CONTINUATION_AGENT } from "./goals/shared";
import { readChildThreads } from "./lib/child-threads";
import { withoutQuotes } from "./lib/search-phrases";
import { MAX_SITE_ENTRIES, siteEntry } from "./tools/utilities";
import { capSearchTerms, hasCjkPair, matchesPhrases, matchesQueryTerms, phraseTermsOf, queryTerms } from "./lib/search-terms";
import { callerRestrictsFull, ownerNewChatMode } from "./lib/new-chat-mode";
import { gateOutcomeOf, lockedAfterCreation, threadGateOutcome, threadRowForList, throwUnlessGranted, type ThreadGateOutcome } from "./lib/thread-gate";
import { type TypedPromptRow, vMessageDoc, vThreadDoc, vThreadDocFields as vThreadDocumentFields } from "../agent/validators";
import { type DraftFrom, draftFromOfMarks, hasNotTypedMarks, notTypedMarksOfMessage } from "../lib/not-typed-text";
import { vDraftFrom, vNotTypedMarks } from "../lib/not-typed-text-validator";
import { paginatedOf } from "../lib/output-validators";
import { getAuthUserIdentity } from "../auth";
import { readableProject } from "../projects/functions";
import { loadTeamNotes, NO_TEAM_NOTES } from "../project-notes/load";
import { assertOwnOrganizationId } from "../auth/lib/organization-helpers";
import { headersForConnectionTest } from "../auth/lib/mcp-secret-headers";
import { saveAiUserPreferences } from "../auth/lib/preference-writes";
import { patchBrowserSession } from "../browser/session-writes";
import { authAction, authMutation, authQuery, liteAuthQuery, optionalAuthQuery, publicQuery, rateLimit } from "../lib/crpc";
import { throwBadRequest, throwForbidden, throwThreadNotFound, throwUnauthorized } from "../lib/error-helpers";
import { paginationOptionsValidator, MAX_LENGTH } from "../lib/validators";
import { keepOwnerRunCode, ownerRequestOpen, protectedOwnerOf } from "./lib/owner-run-guard";
import { cancelSubAgentRunsForStop, isWorkerThread } from "../sub-agents/functions";
import { storedRetentionHours } from "../lib/temporary-retention";
import type { ServerKeep } from "../connectors/lib/user-mcp-servers";
import { chatLogger, streamLogger } from "../lib/logger";
import type { RateLimitContext } from "../lib/rate-limiter";
import { checkRateLimit, createRatelimit, getRateLimitKey, getUserTier } from "../lib/rate-limiter";
import { threadsLinkedToReference } from "../source-control/pr-threads";
import { vChargeReceipt } from "./lib/charge-receipt";
import { isStoppedMedia, runStampFor, withoutRunBy, withRunRecord } from "./lib/media-run-stamp";
import type { MediaRun } from "./lib/media-stop-job";
import { mediaRunRefund, watchMediaStop } from "./lib/media-stop-job";
import { mediaJobStamp } from "./media-abandon";
import { hasLiveStream } from "./streaming/persistent/library";
import { readRunStopOutcome } from "./streaming/persistent/run-outcome";
import type { FalAudioResponse } from "./lib/fal-media-parsing";
import { extractFalAudioUrl, resolveFalVideoUrl } from "./lib/fal-media-parsing";
import { canRunPaidModel, INTERNAL_PREFIX_RE, readRunPlan, setRunOrganizationId, setRunSessionOrganizationUnknown } from "./lib/agent-run";
import { sharedServerKeys } from "../projects/tool-choice-rules";
import { readRunProjectToolChoice } from "./lib/project-tool-choice";
import { readSessionOrganization, sessionOrganizationArgs } from "./lib/session-organization";
import { loadOptimizerModel } from "./lib/optimizer-model-rules";
import type { PolicySpace } from "./lib/policy-space";
import { spaceOfSession, spaceOfThread } from "./lib/policy-space";
import { assertOrganizationAllowsModel } from "./lib/organization-model-list";
import { loadModelFilterRules, organizationModelListApplies } from "./lib/model-filter-rules";
import { ORGANIZATION_ENDPOINT_MESSAGE } from "./lib/custom-providers";
import { resolveBackgroundModel } from "./lib/background-model";
import { byokPaysFor, paidModelRefusal } from "./lib/paid-model";
import { TEXT_TO_VIDEO_PROVIDERS } from "./lib/video-providers";
import { viewText } from "./lib/sensitive-terms";
import { callModelFor, holdsSensitiveTerm, mediaMaskFor } from "./lib/sensitive-terms-read";
import { gatewayFetch, type ServiceFetch } from "../lib/services";
import { assertPaidModel, requireEnabledModel } from "./lib/enabled-model";
import getAgent from "./lib/get-agent";
import { claimFence, claimRow, holdTtlFrom, recordClaimResult } from "../lib/claim-once";
import { sha256Hex } from "../lib/crypto";
import { capTitlePrompt } from "./lib/first-user-prompt";
import { getMessageFileIds, redactUIMessagesForPublicViewer } from "./lib/public-thread";
import type { ReferenceRow } from "./lib/message-reference-ids";
import { loadChatFiles, referenceFileIds, stampReferenceIds } from "./lib/message-reference-ids";
import { toolResultRowIds, trimToolOutputs } from "./tool-output-trim";
import { buildReasoningProviderOptions } from "./lib/reasoning-options";
import {
    buildFalReferenceImageInput,
    buildFalReferenceVideoInput,
    controlNetImageField,
    falAcceptsAspectRatio,
    falDurationInput,
    falMaskField,
    falVideoOptionInput,
} from "./lib/fal-reference-mapping";
import { getAgentForUser } from "./lib/thread-helpers";
import { isChildRunThread, ownChatsFirst } from "./lib/typed-chat-kind";
import { assertStartClaimHeld, recordStartSaved, vStartClaim } from "./start-claim";
import { savePromptInTransaction } from "./lib/save-prompt";
import { statelessPromptWithNote } from "./lib/voice-note";
import { type ReferenceClaim, referenceBytesForProvider, referencesStillHeld, releaseReferenceClaims } from "./reference-recheck";
import { FETCH_TIMEOUT_LONG_MS, fetchOk, fetchWithDeadline } from "../lib/fetch-timeout";
import { systemDb } from "../lib/rls/scope";
import { deleteThreadShardRoutes } from "../lib/shard-routes";
import { retryClipStore } from "../workflow/clip-store-retry";

const DATA_URL_BASE64_RE = /^data:[^;]+;base64,/;
const DATA_URL_IMAGE_RE = /^data:image\/(\w+);base64,(.+)$/;
const MIN_SUGGESTION_COUNT = 3;
const MAX_SUGGESTION_COUNT = 5;
const MAX_CHARACTERS_PER_SUGGESTION = 80;

// Pagination limits to keep each query small
// These values are tuned aggressively for worst-case scenarios
// Note: Better UX achieved by fetching fewer messages quickly, then loading more on demand
const MAX_MESSAGES_PER_PAGE = 20; // Conservative page size

/**
 * Extracts plain data from generateText Output API result, stripping any $schema metadata.
 * This is necessary because the runtime cannot serialize objects with $ prefixed keys.
 */
const extractPlainSuggestions = (object: unknown): string[] => {
    if (typeof object === "object" && object !== null) {
        const replacer = (key: string, value: unknown): unknown => {
            if (key.startsWith("$")) {
                return undefined;
            }

            return value;
        };

        const cleaned = JSON.parse(JSON.stringify(object, replacer)) as { suggestions?: unknown };

        if (Array.isArray(cleaned.suggestions)) {
            return cleaned.suggestions.filter((item): item is string => typeof item === "string");
        }
    }

    return [];
};

/**
 * Formats conversation history into a prompt string for the AI model.
 */
const formatConversationHistory = (messages: ModelMessage[]): string =>
    messages
        .map((message) => {
            const content =
                typeof message.content === "string" ? message.content : message.content.map((part) => (part.type === "text" ? part.text : "")).join("");

            return `${message.role}: ${content}`;
        })
        .join("\n\n");

/**
 * Internal helper function to generate follow-up suggestions from model messages.
 * Uses AI SDK's generateObject directly to avoid serialization issues with $schema metadata.
 * Wraps the model with autoRepairJsonMiddleware to handle malformed JSON responses.
 */
const generateFollowupSuggestionsInternal = async (
    modelMessages: ModelMessage[],
    model: LanguageModel,
    language?: string,
    timezone?: string,
    location?: string,
    timeoutMs = FOLLOWUP_DISPATCH_TTL_MS / 2,
): Promise<{
    suggestions: string[];
}> => {
    const conversationHistory = formatConversationHistory(modelMessages);
    const prompt = getFollowupSuggestionsPrompt(
        conversationHistory,
        MIN_SUGGESTION_COUNT,
        MAX_SUGGESTION_COUNT,
        MAX_CHARACTERS_PER_SUGGESTION,
        timezone,
        location,
        language,
    );

    // Wrap model with JSON repair middleware to handle malformed responses
    // Cast to LanguageModelV3 for AI SDK v6 compatibility
    const wrappedModel = wrapLanguageModel({
        middleware: [autoRepairJsonMiddleware],
        model: model as LanguageModelV3,
    });

    // The call is cut off before the dispatch claim lapses, so a lock that waited for it cannot commit while the request is still live (`agent/thread-lock.ts`).
    const result = await withDeadline(timeoutMs, (abortSignal) =>
        generateText({
            abortSignal,
            model: wrappedModel,
            output: Output.object({
                schema: z
                    .object({
                        suggestions: z.array(z.string()).max(MAX_SUGGESTION_COUNT),
                    })
                    .strict(),
            }),
            prompt,
        }),
    );

    // Handle case where model doesn't generate valid output
    if (!result.output) {
        chatLogger.warn("[generateFollowupSuggestionsInternal] No output generated by model");

        return {
            suggestions: [],
        };
    }

    return {
        suggestions: extractPlainSuggestions(result.output),
    };
};

interface ContentTypeLimit {
    capacity: number;
    remaining: number;
    /** When the used units come back, epoch ms: the windows turn at midnight UTC. Absent while none are used. */
    resetsAt?: number;
}

interface ContentTypeLimits {
    audio: ContentTypeLimit;
    image: ContentTypeLimit;
    text: ContentTypeLimit;
    tier: "anonymous" | "free" | "premium";
    video: ContentTypeLimit;
}

// Content type capacities per tier
const CONTENT_CAPACITIES = {
    anonymous: { audio: 1, image: 1, text: 10, video: 0 },
    free: { audio: 5, image: 5, text: 20, video: 5 },
    premium: { audio: 100, image: 100, text: 1000, video: 100 },
} as const;

/**
 * Generate an image using an image model and store it in R2.
 * Returns the image URL and saves it as an assistant message.
 */
const normalizeImageSize = (imageSize: string, modelDefinition: ModelDefinition): ImageSize => {
    // `supportedImageSizes` is NOT part of `ModelDefinition` and no registry row
    // declares it, so this clamp is inert today (every requested size passes
    // through). Read it structurally so the guard starts working the moment the
    // field is reintroduced, rather than asserting a shape that does not exist.
    const supportedSizes = (modelDefinition as { supportedImageSizes?: ImageSize[] }).supportedImageSizes;
    const requestedSize = imageSize as ImageSize;

    if (!supportedSizes || supportedSizes.includes(requestedSize)) {
        return requestedSize;
    }

    const fallbackSize = supportedSizes[0];

    if (!fallbackSize) {
        throw new LunoraError("BAD_REQUEST", `Model ${modelDefinition.id} has no supported image sizes configured`);
    }

    return fallbackSize;
};

const parseImageSizeParams = (imageSize: ImageSize): { aspectRatio?: `${number}:${number}`; size?: `${number}x${number}` } => {
    if (imageSize.includes("x")) {
        return { size: imageSize as `${number}x${number}` };
    }

    const aspectRatio = imageSize.replace("-hd", "") as `${number}:${number}`;

    return { aspectRatio };
};

const extractBase64Data = (data: string): string => (data.startsWith("data:") ? data.replace(DATA_URL_BASE64_RE, "") : data);

const decodeBase64ToUint8Array = (base64Data: string): Uint8Array => Uint8Array.from(atob(base64Data), (c) => c.codePointAt(0) ?? 0);

const convertToUint8Array = (data: string | ArrayBuffer | Uint8Array, mimeType: string): { mimeType: string; uint8Array: Uint8Array } => {
    if (typeof data === "string") {
        const base64Data = extractBase64Data(data);
        const uint8Array = decodeBase64ToUint8Array(base64Data);

        return { mimeType, uint8Array };
    }

    if (data instanceof ArrayBuffer) {
        return { mimeType, uint8Array: new Uint8Array(data) };
    }

    return { mimeType, uint8Array: data };
};

const extractImagesFromOpenRouterResponse = (assistantContent: unknown): { mimeType: string; uint8Array: Uint8Array }[] => {
    const images: { mimeType: string; uint8Array: Uint8Array }[] = [];

    if (!Array.isArray(assistantContent)) {
        chatLogger.debug("[image_extraction] Content is not an array:", typeof assistantContent);

        return images;
    }

    chatLogger.debug("[image_extraction] Processing", assistantContent.length, "content parts");

    for (const part of assistantContent) {
        chatLogger.debug("[image_extraction] Part type:", part?.type, "keys:", part ? Object.keys(part) : "null");

        // Handle type: "file" format (OpenRouter/some models)
        if (part?.type === "file" && part?.data) {
            const mimeType = part.mimeType || "image/png";
            const imageData = convertToUint8Array(part.data, mimeType);

            images.push(imageData);
            chatLogger.debug("[image_extraction] Extracted file type image");
        }
        // Handle type: "image" with data URL format
        else if (part?.type === "image" && part?.image && typeof part.image === "string") {
            const base64Match = part.image.match(DATA_URL_IMAGE_RE);

            if (base64Match) {
                const mimeType = `image/${base64Match[1]}`;
                const base64Data = base64Match[2];
                const uint8Array = decodeBase64ToUint8Array(base64Data);

                images.push({ mimeType, uint8Array });
                chatLogger.debug("[image_extraction] Extracted image type with data URL");
            }
        }
        // Handle inline_data format (Gemini)
        else if (part?.type === "inline_data" || part?.inlineData) {
            const inlineData = part.inlineData || part;
            const mimeType = inlineData.mimeType || inlineData.mime_type || "image/png";
            const base64Data = inlineData.data;

            if (base64Data && typeof base64Data === "string") {
                const uint8Array = decodeBase64ToUint8Array(base64Data);

                images.push({ mimeType, uint8Array });
                chatLogger.debug("[image_extraction] Extracted inline_data image");
            }
        }
        // Handle direct base64 data in the part
        else if (part?.data && part.mimeType && part.mimeType.startsWith("image/")) {
            const imageData = convertToUint8Array(part.data, part.mimeType);

            images.push(imageData);
            chatLogger.debug("[image_extraction] Extracted direct data image");
        }
    }

    chatLogger.debug("[image_extraction] Total images extracted:", images.length);

    return images;
};

const bytesToBlob = (imageData: Uint8Array, mimeType: string): Blob => {
    const buffer = new ArrayBuffer(imageData.byteLength);

    new Uint8Array(buffer).set(imageData);

    return new Blob([buffer], { type: mimeType });
};

/**
 * Stores an AI-generated still: marks it (Art. 50(2)), stores it, and queues the
 * NSFW check. Every generated image goes through here, so no path can skip the
 * marker or the check. Edits of a user's own photo are included: that is the
 * path that can turn a real person into an explicit image.
 */
const storeGeneratedImage = async (
    context: ActionContext,
    bytes: Uint8Array,
    mimeType: string,
    scope: { threadId?: string; userId?: string },
): Promise<Awaited<ReturnType<typeof storeFile>> & { mediaType: string }> => {
    // The bytes say what they are; the declared type can be a CDN's generic octet-stream,
    // which the NSFW check would skip as "not an image".
    const mediaType = sniffImageMediaType(bytes) ?? (mimeType.startsWith("image/") ? mimeType : "image/png");
    const stored = await storeFile(context, new Blob([markAiGeneratedImage(bytes)], { type: mediaType }), scope);
    const fileId = stored.file.fileId as Id<"chatFiles">;

    try {
        await context.scheduler.runAfter(0, internal.agent.nsfw_check.checkImageNsfwForChatFile, {
            fileId,
            mediaType,
            storageId: String(stored.file.storageId),
        });
    } catch (error) {
        // Fail closed: a stored image whose check never queued must not show as cleared.
        console.error(`[image] NSFW check could not be scheduled for chat file ${fileId}:`, error);
        await context.runMutation(internal.agent.files.markNsfwFailed, { fileId });
    }

    return { ...stored, mediaType };
};

/**
 * `CinemaSettings` from `@neore/ai`, as a Lunora validator.
 *
 * It was `v.optional(v.any())`, so `cinemaSettings` reached
 * `buildCinemaPrompt(prompt, cinemaSettings)` as `unknown` — the argument the
 * function exists to read. Spelled out here rather than imported because the
 * validator has to be a runtime value in this module and `@neore/ai` ships the
 * TYPE only; the two are pinned together by the compile error that appears here
 * the moment they diverge.
 */
/** Flux Pro Redux mode per reference mode; anything else composes. */
const REDUX_MODE_BY_REFERENCE_MODE: Record<string, "composition" | "high_fidelity" | "style_transfer"> = {
    face: "high_fidelity",
    style: "style_transfer",
};

/**
 * A JSON request body for one of FAL's REST endpoints.
 *
 * The KEYS are per-endpoint (`image_url`, `seconds_total`, `controlnet_type`, …)
 * and are chosen a few lines above each call, so there is no single key set to
 * name here. What every one of them has in common is the VALUE type: these
 * objects go straight into `JSON.stringify`, so anything JSON can carry is
 * valid and anything else is a bug. `undefined` is allowed because
 * `JSON.stringify` drops those keys.
 */
type FalRequestInput = Record<string, JSONValue | undefined>;

const vCinemaSettings = v.object({
    aperture: v.optional(v.union(v.literal(1.4), v.literal(2), v.literal(2.8), v.literal(4), v.literal(5.6), v.literal(8), v.literal(11), v.literal(16))),
    camera: v.optional(
        v.union(
            v.literal("red-v-raptor"),
            v.literal("sony-venice"),
            v.literal("imax"),
            v.literal("arriflex-16sr"),
            v.literal("panavision-dxl2"),
            v.literal("arri-alexa"),
            v.literal("blackmagic"),
            v.literal("red-epic"),
            v.literal("70mm-film"),
            v.literal("8k-digital"),
        ),
    ),
    enabled: v.boolean(),
    focalLength: v.optional(
        v.union(v.literal(8), v.literal(14), v.literal(24), v.literal(35), v.literal(50), v.literal(85), v.literal(100), v.literal(135), v.literal(200)),
    ),
    lens: v.optional(
        v.union(
            v.literal("cooke-s4"),
            v.literal("panavision-anamorphic"),
            v.literal("canon-k35"),
            v.literal("hawk-anamorphic"),
            v.literal("lensbaby"),
            v.literal("petzval"),
            v.literal("zeiss-ultra"),
            v.literal("anamorphic"),
            v.literal("prime"),
            v.literal("vintage-lens"),
            v.literal("zoom"),
            v.literal("macro"),
            v.literal("wide-angle"),
            v.literal("telephoto"),
            v.literal("fisheye"),
            v.literal("tilt-shift"),
            v.literal("cine-lens"),
            v.literal("bokeh-master"),
        ),
    ),
});

export const createThread = authMutation
    .use(rateLimit("chat/create"))
    .input({
        botId: v.optional(v.string().max(MAX_LENGTH.id)),
        branchName: v.optional(v.string().max(MAX_LENGTH.short)),
        customSystemPrompt: v.optional(v.string().max(MAX_LENGTH.document)),
        enabledFeatures: v.optional(v.array(v.string().max(MAX_LENGTH.short))),
        language: v.optional(v.string().max(MAX_LENGTH.short)),
        model: v.string().max(MAX_LENGTH.short),
        multiChat: v.optional(v.boolean()),
        organizationId: v.optional(v.union(v.string().max(MAX_LENGTH.id), v.null())),
        projectId: v.optional(v.id("projects")),
        reasoningEffort: v.optional(v.number()),
        retentionHours: v.optional(v.number()),
        statelessMode: v.optional(v.boolean()),
        teamId: v.optional(v.string().max(MAX_LENGTH.id)),
        temporary: v.optional(v.boolean()),
        title: v.optional(v.string().max(MAX_LENGTH.long)),
    })
    .output(v.string())
    .mutation(
        async ({
            args: {
                botId,
                branchName,
                customSystemPrompt,
                enabledFeatures,
                language,
                model,
                multiChat,
                organizationId,
                projectId,
                reasoningEffort,
                retentionHours,
                statelessMode,
                teamId,
                temporary,
                title,
            },
            ctx: context,
        }) => {
            const { userId } = context.user;

            // The org tag lands on the thread and its audit rows — the caller's own
            // active organization or none.
            assertOwnOrganizationId(context.user, organizationId);

            // A bot chat runs on the bot's model. A bot the caller does not own is a
            // refusal here, not a silent plain chat.
            const bot = botId ? await context.runQuery(internal.bots.functions.getBotForRun, { botId, userId }) : null;

            if (botId && !bot) {
                throw new LunoraError("NOT_FOUND", "Bot not found");
            }

            let projectDefaults: {
                defaultEnabledFeatures?: string[];
                defaultModel?: string;
                defaultReasoningEffort?: number;
            } = {};
            let threadProjectId = projectId;

            if (projectId) {
                // A project id from the client is stored on the thread: refuse one the caller cannot read, a missing one alike.
                const project = await readableProject(context, projectId as Id<"projects">, userId);

                if (!project) {
                    throw new LunoraError("FORBIDDEN", "Project not found or access denied");
                }

                projectDefaults = {
                    defaultEnabledFeatures: project.defaultEnabledFeatures,
                    defaultModel: project.defaultModel,
                    defaultReasoningEffort: project.defaultReasoningEffort,
                };
            } else if (bot?.homeProjectId && !temporary) {
                // A new chat with the bot starts in its home project, unless the caller picked one or can no longer read it. An
                // organization's project is filed only on a chat of that organization: its rules and the chat's policy must agree.
                const home = await readableProject(context, bot.homeProjectId as Id<"projects">, userId, { primary: true });

                if (home && (!home.organizationId || home.organizationId === organizationId)) {
                    threadProjectId = home._id;
                    projectDefaults = {
                        defaultEnabledFeatures: home.defaultEnabledFeatures,
                        defaultModel: home.defaultModel,
                        defaultReasoningEffort: home.defaultReasoningEffort,
                    };
                }
            }

            const effectiveModel = bot?.model || model || projectDefaults.defaultModel || "gemini-1.5-flash";
            const effectiveReasoningEffort = reasoningEffort ?? projectDefaults.defaultReasoningEffort;
            const effectiveEnabledFeatures = enabledFeatures || projectDefaults.defaultEnabledFeatures || [];

            // Only creates the thread: a chat may start on an image or video model, which has no chat model to refuse it for.
            const agent = await getAgentForUser(context, userId, effectiveModel, undefined, undefined, undefined, { media: true });

            const threadTitle = title || branchName || DEFAULT_THREAD_TITLE;

            // Validate team membership BEFORE creating thread to prevent orphaned records on failure
            if (teamId && organizationId) {
                const teamMembership = await context.db.teamMember.findFirst({ where: { teamId, userId } });

                if (!teamMembership) {
                    throw new LunoraError("FORBIDDEN", "You are not a member of this team");
                }
            }

            // The mode is read before the thread exists, so a failed read writes nothing. A bot's own mode wins; a bot with none starts in
            // the owner's default, as any new chat does. An admin acting as the owner, or any grant, never takes `full` from the bot or the
            // default. A grant is the browser extension, the desktop app or the phone app, so a Full bot started from one of those apps
            // takes the owner's default instead, and keeps `full` only in the web app. The session is read only where it can change the
            // mode: a bot's `full`, or the owner's `full` default.
            const restrictsFull = () => callerRestrictsFull(context);
            const botMode = bot?.permissionMode && !(bot.permissionMode === "full" && (await restrictsFull())) ? bot.permissionMode : undefined;
            const startMode = botMode ?? (await ownerNewChatMode(context, userId, restrictsFull));

            const { threadId } = await agent.createThread(context, {
                title: threadTitle,
                userId,
            });

            if (startMode) {
                try {
                    await context.runMutation(internal.chat.thread_state.copyThreadPermissionMode, { mode: startMode, threadId });
                } catch (error) {
                    // Nothing else is written yet. Without this the chat would stay as an empty chat the user never asked for (as a branch does).
                    await context.runMutation(internal.agent.threads.deleteAllForThreadIdAsync, { threadId: threadId as Id<"threads"> });

                    throw error;
                }
            }

            await context.runMutation(internal.agent.threads.updateThread, {
                patch: {
                    botId: botId && bot ? botId : undefined,
                    createdBy: userId,
                    customSystemPrompt: temporary ? undefined : customSystemPrompt,
                    enabledFeatures: temporary ? [] : effectiveEnabledFeatures,
                    language,
                    model: effectiveModel,
                    multiChat: multiChat ?? undefined,
                    organizationId: temporary ? undefined : (organizationId ?? undefined),
                    projectId: temporary ? undefined : threadProjectId,
                    reasoningEffort: temporary ? undefined : effectiveReasoningEffort,
                    statelessMode: temporary ? undefined : statelessMode,
                    tags: ["chat"],
                    teamId: temporary ? undefined : (teamId ?? undefined),
                    updatedAt: context.now,
                },
                threadId: threadId as Id<"threads">,
            });

            // A chat the person starts here and types into: it holds only their words until a writer marks it. One an admin acting as them, or a
            // browser extension's grant, made (its system prompt among them) is never stamped.
            if (!(await callerSessionNotOwn(context))) {
                await stampWordsMark(context, threadId as Id<"threads">);
            }

            // Create temporary thread record if requested
            if (temporary) {
                let retentionHoursToUse = retentionHours;

                if (retentionHoursToUse === undefined) {
                    const userSettings = await context.db
                        .query("userSettings")
                        .withIndex("by_userId", (q) => q.eq("userId", userId))
                        .unique();

                    retentionHoursToUse = storedRetentionHours(userSettings?.temporaryChatRetentionHours);
                }

                const expiresAt = context.now + retentionHoursToUse! * 60 * 60 * 1000;

                await context.runMutation(internal.agent.threads.createTemporaryThread, {
                    // Not filed under it, but capped by it (`threads.capOrganizationId`).
                    ...(organizationId && { capOrganizationId: organizationId }),
                    expiresAt,
                    retentionHours: retentionHoursToUse!,
                    threadId: threadId as Id<"threads">,
                });
            }

            // Record audit history for thread creation (component tables need manual tracking)
            const createdThread = await context.runQuery(internal.agent.threads.getThreadInternal, { threadId: threadId as Id<"threads"> });

            if (createdThread) {
                await context.runMutation(internal.lib.document_history.recordHistory, {
                    attribution: { action: "insert", source: "manual" },
                    doc: createdThread,
                    documentId: threadId,
                    isDeleted: false,
                    organizationId: createdThread.organizationId ?? undefined,
                    tableName: "threads",
                    userId,
                });
            }

            context.log.event("chat.create_thread", {
                enabledFeatureCount: effectiveEnabledFeatures.length,
                model: effectiveModel,
                projectScoped: !temporary && threadProjectId !== undefined,
                statelessMode: statelessMode === true,
                teamScoped: Boolean(teamId && organizationId),
                temporary: temporary === true,
            });

            return threadId;
        },
    );

export const createThreadWithInitialMessage = internalMutation
    .input({
        autoModel: v.optional(v.boolean()),
        customSystemPrompt: v.optional(v.string()),
        enabledFeatures: v.optional(v.array(v.string())),
        fileIds: v.optional(v.array(v.string())),
        /** An admin acting as the owner, or a session `/chat/start` saw impersonating: the owner's default never gives such a chat `full`. */
        impersonated: v.optional(v.boolean()),
        language: v.optional(v.string()),
        messageContent: v.array(v.record(v.string(), v.any())),
        mode: v.optional(v.union(v.literal("text"), v.literal("image"), v.literal("video"))),
        model: v.string(),
        /**
         * The caller's verified active organization (`/chat/start` reads it from the session). Written with the insert, so a
         * chat started in an organization is never left without it and later capped by a broader space.
         */
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        /** The composer chip's project, filed with the thread from its first run. A project the caller cannot read is refused. */
        projectId: v.optional(v.string().max(MAX_LENGTH.id)),
        reasoningEffort: v.optional(v.number()),
        /** Hours until expiry when `temporary`; the client sends a preset from the temporary-chat control. */
        retentionHours: v.optional(v.number().check((value) => value >= 1 && value <= 168, { message: "Invalid retention" })),
        /** The draft the message was written from (`drafts/store.ts#endSentDraft`): ended with the save, or not at all. */
        sentDraft: v.optional(vSentDraft),
        /** A send with a `clientMessageId` (`chat/start-claim.ts`): checked before anything is written, its ids recorded with the save. */
        startClaim: v.optional(vStartClaim),
        statelessMode: v.optional(v.boolean()),
        temporary: v.optional(v.boolean()),
        /** A title known up front (a media prompt's); otherwise the default, replaced by `createTitleChat`. */
        title: v.optional(v.string()),
        /** The sign-in is the owner's own (not an admin acting as them, an extension's grant or one that could not be placed): the chat is stamped (`agent/others-words.ts`). */
        typedByOwner: v.optional(v.boolean()),
        userId: v.string(),
    })
    .mutation(
        async ({
            args: {
                autoModel,
                customSystemPrompt,
                enabledFeatures,
                fileIds,
                impersonated,
                language,
                messageContent,
                mode,
                model,
                organizationId,
                projectId,
                reasoningEffort,
                retentionHours,
                sentDraft,
                startClaim,
                statelessMode,
                temporary,
                title,
                typedByOwner,
                userId,
            },
            ctx: context,
        }) => {
            if (startClaim) {
                await assertStartClaimHeld(context, startClaim);
            }

            // The pick is filed only when the caller may file threads in it: the owner rule of `moveThreadToProject`, read on the
            // primary so a revoked project is not admitted from a lagging replica. Another pick is left out rather than refused,
            // so a stale chip never blocks the send.
            let filedProjectId: Id<"projects"> | undefined;

            if (projectId && !temporary) {
                const project = await readableProject(context, projectId as Id<"projects">, userId, { primary: true });

                if (project && (!project.userId || project.userId === userId)) {
                    filedProjectId = projectId as Id<"projects">;
                }
            }

            // Every write below is in THIS transaction, with no nested mutation (each would commit on its own): a send with
            // a `clientMessageId` must leave either the thread, its prompt and the claim's record, or none of them.
            // The owner's default mode for a new chat, read here and written with the insert: the claim's invariant allows no nested
            // mutation, so the default cannot be copied on afterwards.
            const startMode = await ownerNewChatMode(context, userId, async () => impersonated === true);

            const threadId = await insertThread(
                context.db,
                {
                    ...withoutUndefined({ customSystemPrompt, enabledFeatures, language, mode, reasoningEffort, statelessMode }),
                    ...(autoModel === true && { autoModel }),
                    ...(startMode && { permissionMode: startMode }),
                    createdAt: context.now,
                    model,
                    // A temporary chat stays untagged, as `createThread` leaves it.
                    ...(organizationId && !temporary && { organizationId }),
                    ...(filedProjectId && { projectId: filedProjectId }),
                    status: "running", // Running from the start: no separate status write
                    tags: ["chat"],
                    title: title ?? DEFAULT_THREAD_TITLE,
                    updatedAt: context.now,
                    userId,
                },
                // A chat an admin acting as the owner, or an extension's grant, started is never stamped as holding the owner's words alone.
                { typedByOwner: typedByOwner === true },
            );

            // A composer chat created as temporary gets the same record as the temporary-chat control writes.
            if (temporary) {
                const userSettings = await context.db
                    .query("userSettings")
                    .withIndex("by_userId", (q) => q.eq("userId", userId))
                    .unique();
                const hours = retentionHours ?? storedRetentionHours(userSettings?.temporaryChatRetentionHours);

                await insertTemporaryThread(context, {
                    // Not filed under it, but capped by it (`threads.capOrganizationId`).
                    ...(organizationId && { capOrganizationId: organizationId }),
                    expiresAt: context.now + hours * 60 * 60 * 1000,
                    retentionHours: hours,
                    threadId,
                });
            }

            const messageId = await savePromptInTransaction(context, {
                // Wire boundary: `messageContent` is declared as untyped records, the AI SDK content parts the validator cannot express.
                content: messageContent as unknown as Parameters<typeof savePromptInTransaction>[1]["content"],
                ...(fileIds && fileIds.length > 0 && { fileIds }),
                linkIssues: true,
                model,
                threadId,
            });

            if (startClaim) {
                await recordStartSaved(context, startClaim, { messageId, model, newThread: true, threadId });
            }

            if (sentDraft) {
                await endSentDraft(context, userId, NEW_CHAT_SLOT, sentDraft);
            }

            return { messageId, threadId };
        },
    );

/**
 * The lock-aware access answer for an ACTION, which has no `ctx.db`. Actions
 * ask this, then throw through `throwUnlessGranted` (so the error reaches the
 * client as THREAD_LOCKED and not as the runQuery wrapper of it).
 */
export const gateThreadActionHandler = async (
    context: Pick<QueryContext, "db">,
    args: { allowOrganization?: boolean; level: ThreadPermission; threadId: Id<"threads">; unlockProof: string | null | undefined; userId: string },
): Promise<{ activeAgent?: AgentRef; botId?: Id<"bots">; hostRun?: boolean; isWorker?: boolean; outcome: ThreadGateOutcome; ownerId?: string }> => {
    const access = await resolveThreadReadAccess(context, args.threadId, args.userId, args.unlockProof);
    const outcome = gateOutcomeOf(access, args.level, args.allowOrganization === true);

    if (outcome !== "ok") {
        return { outcome };
    }

    // A bot thread runs on its bot's model, so a granted caller also learns which bot, if any. A host-run thread
    // runs on a paired device, never on a cloud model: `runChatStart` refuses it. A switched thread runs on its
    // path's agent (`agent/agent-switch.ts`); the send only looks that up for one that was.
    const thread = access?.kind === "full" ? access.thread : undefined;

    // A worker's thread takes a turn only through `dispatchToWorker`; the chat entry points refuse it.
    return {
        activeAgent: thread?.activeAgent,
        botId: thread?.botId,
        ...(args.level === "write" && { isWorker: await isWorkerThread(context, args.threadId) }),
        outcome,
        ...(thread && { ownerId: thread.userId }),
        ...(isHostRunThread(thread) && { hostRun: true }),
    };
};

export const gateThreadAction = internalQuery
    .input({
        /** Admits an organization reader. Only a read-only caller that projects nothing of the chat to the person sets it (`readerPolicySpace`). */
        allowOrganization: v.optional(v.boolean()),
        level: v.union(v.literal("read"), v.literal("write"), v.literal("admin")),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
        userId: v.string(),
    })
    .output(
        v.object({
            activeAgent: v.optional(vAgentRef),
            botId: v.optional(v.id("bots")),
            hostRun: v.optional(v.boolean()),
            isWorker: v.optional(v.boolean()),
            outcome: v.union(v.literal("denied"), v.literal("locked"), v.literal("ok")),
            ownerId: v.optional(v.string()),
        }),
    )
    .query(async ({ args, ctx: context }) => await gateThreadActionHandler(context, { ...args, unlockProof: args.unlockProof }));

/**
 * Whether `userId`, who is not the thread's owner, would send past a request the owner has open that only they can answer (see
 * `ownerRequestOpen`). Asked by `/chat/start` beside the access gate, which decides whether the caller may send at all; false for
 * the owner themself, whose own message moves past their request, and for a thread that is gone.
 */
export const ownerRequestOpenFor = internalQuery
    .input({ threadId: v.id("threads"), userId: v.string() })
    .output(v.boolean())
    .query(async ({ args, ctx: context }) => {
        const thread = await context.db.get("threads", args.threadId);

        return thread !== null && protectedOwnerOf(thread, args.userId) !== undefined && (await ownerRequestOpen(context, thread, Date.now()));
    });

export const getThreadTemporaryStatus = liteAuthQuery
    .input({
        threadId: v.id("threads"),
    })
    .output(v.union(v.object({ expiresAt: v.number(), isTemporary: v.literal(true), retentionHours: v.number() }), v.null()))
    .query(async ({ args: { threadId }, ctx: context }) => {
        const { userId } = context.user;

        // Direct DB access - bypasses runQuery validator overhead (200ms+ savings)
        const [thread, temporaryThread] = await Promise.all([
            context.db.get("threads", threadId as Id<"threads">),
            context.db
                .query("temporaryThreads")
                .withIndex("by_thread", (q: any) => q.eq("threadId", threadId as Id<"threads">))
                .first(),
        ]);

        if (!thread || thread.userId !== userId || !temporaryThread) {
            return null;
        }

        return {
            expiresAt: temporaryThread.expiresAt,
            isTemporary: true as const,
            retentionHours: temporaryThread.retentionHours ?? 24,
        };
    });

export const makeThreadTemporary = authMutation
    .use(rateLimit("chat/update"))
    .input({
        retentionHours: v.optional(v.number()),
        threadId: v.id("threads"),
    })
    .output(v.object({ expiresAt: v.number(), retentionHours: v.number(), updated: v.boolean() }))
    .mutation(async ({ args: { retentionHours, threadId }, ctx: context }) => {
        const { userId } = context.user;

        const thread = await context.runQuery(internal.agent.threads.getThreadInternal, { threadId: threadId as Id<"threads"> });

        if (!thread) {
            return throwThreadNotFound();
        }

        if (thread.userId !== userId) {
            throwForbidden("Cannot modify another user's thread");
        }

        // Check if already temporary
        const existingTemporaryThread = await context.runQuery(api.agent.threads.getTemporaryThread, {
            threadId: threadId as Id<"threads">,
        });

        if (existingTemporaryThread) {
            // Update the expiration time if already temporary
            const retentionHoursToUse = retentionHours ?? existingTemporaryThread.retentionHours ?? 24;
            const expiresAt = context.now + retentionHoursToUse * 60 * 60 * 1000;

            await context.runMutation(internal.agent.threads.updateTemporaryThread, {
                expiresAt,
                retentionHours: retentionHoursToUse,
                threadId: threadId as Id<"threads">,
            });

            context.log.event("chat.make_thread_temporary", { created: false, retentionHours: retentionHoursToUse });

            return { expiresAt, retentionHours: retentionHoursToUse, updated: true };
        }

        // Get retention hours from user settings if not provided
        let retentionHoursToUse = retentionHours;

        if (retentionHoursToUse === undefined) {
            const userSettings = await context.db
                .query("userSettings")
                .withIndex("by_userId", (q) => q.eq("userId", userId))
                .unique();

            retentionHoursToUse = storedRetentionHours(userSettings?.temporaryChatRetentionHours);
        }

        const expiresAt = context.now + retentionHoursToUse! * 60 * 60 * 1000;

        await context.runMutation(internal.agent.threads.createTemporaryThread, {
            expiresAt,
            retentionHours: retentionHoursToUse!,
            threadId: threadId as Id<"threads">,
        });

        context.log.event("chat.make_thread_temporary", { created: true, retentionHours: retentionHoursToUse! });

        return { expiresAt, retentionHours: retentionHoursToUse!, updated: false };
    });

export const getThreadMessages = authQuery
    .input({
        model: v.string().max(MAX_LENGTH.short),
        paginationOpts: v.object({
            cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()),
            endCursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())),
            id: v.optional(v.number()),
            numItems: v.number(),
        }),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(paginatedOf(vMessageDoc))
    .query(async ({ args: { model, paginationOpts, threadId, unlockProof }, ctx: context }): Promise<PaginationResult<MessageDoc>> => {
        const { userId } = context.user;

        // Gate first: nothing below may read the thread's messages before it passes. ONE access decision admits the read and decides
        // what the caller is sent of it, so a grant ending in between cannot admit a read and project it as another kind of reader.
        const access = await resolveThreadReadAccess(context, threadId, userId, unlockProof);

        throwUnlessGranted(gateOutcomeOf(access, "read", true), "Access denied to this thread");

        const thread = access?.kind === "full" ? access.thread : null;
        const threadLanguage = thread?.language;
        // Only lists: an image or video chat's own model is no reason to refuse its messages.
        const agent = await getAgentForUser(context, userId, model, threadLanguage, undefined, undefined, { media: true });

        // Fetch messages directly from the thread (branch messages are copied on branch creation)
        const messages = await agent.listMessages(context, {
            paginationOpts,
            threadId,
            // The gate above admitted this proof.
            unlockProof,
        });

        // The note about a connector to sign in to again is for the person the reply was written for (`rowsForViewer`).
        const own = { ...messages, page: rowsForViewer(messages.page, userId) };

        // A divider's computer ids and handoff are the owner's alone (`agentSwitchForWire`). An organization reader is also sent no author
        // id, provider configuration, usage or cost (`org-reader-projection.ts`).
        if (thread?.userId === userId) {
            return own;
        }

        const organization = access?.kind === "full" && access.via === "organization";

        const readable = await withholdOwnerOnlyParts(context, userId, own.page);

        return {
            ...own,
            page: readable.map((message) => (organization ? orgReaderMessageRow(withoutSwitchIds(message)) : withoutSwitchIds(message))),
        };
    });

/**
 * Get thread messages as UIMessages (for use with the useUIMessages hook)
 * Returns UIMessage[] instead of MessageDoc[] for better compatibility with assistant-ui
 *
 * Performance: Uses lightweight auth (JWT-only, zero DB reads) + inlines access check
 * (direct DB reads) instead of sub-query, fast-paths for thread owner (skips threadAccess lookup).
 * Stream syncing removed to avoid timeout - handle streaming separately on the app side.
 */
export const getThreadUIMessages = liteAuthQuery
    .input({
        /** Keep every tool output in the page. The public API asks for it; the app leaves large ones to `getToolOutput`. */
        fullToolOutputs: v.optional(v.boolean()),
        model: v.optional(v.string().max(MAX_LENGTH.short)),
        paginationOpts: v.object({
            cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()),
            endCursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())),
            id: v.optional(v.number()),
            numItems: v.number(),
        }),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
        /** Leave the patches of a coding agent's replies out of the page. The phone app asks for it and reads one with `getAgentPatch`. */
        withoutPatches: v.optional(v.boolean()),
    })
    .query(async ({ args: { fullToolOutputs, paginationOpts, threadId, unlockProof, withoutPatches }, ctx: context }): Promise<PaginationResult<UIMessage>> => {
        const { userId } = context.user;

        // Cap numItems to prevent large fetches, ensure at least 1 (paginate rejects 0)
        const cappedNumberItems = Math.max(1, Math.min(paginationOpts.numItems, MAX_MESSAGES_PER_PAGE));

        // Owner or live grantee: the full messages. A PUBLIC thread without a
        // grant: the share page's allow-list (`chat/lib/public-thread.ts`).
        const access = await resolveThreadReadAccess(context, threadId, userId, unlockProof);

        if (!access) {
            // Existence only — past row-level security, which hides it either way.
            const exists = await systemDb(context).get("threads", threadId);

            return exists ? throwUnauthorized("Access denied to this thread") : throwThreadNotFound(threadId);
        }

        // Owner without a valid proof: nothing of the messages, not even the redacted view.
        if (access.kind === "locked") {
            return throwThreadLocked();
        }

        const { thread } = access;

        // A branched thread lists only its active path (`agent/branches.ts`);
        // `null` keeps every other thread on the direct index scan below.
        // `usePaginatedQuery` sends `endCursor: null` for an unbounded first page.
        const pathPage = await listActivePathPage(
            context,
            thread,
            {
                ...paginationOpts,
                endCursor: paginationOpts.endCursor ?? undefined,
                numItems: cappedNumberItems,
            },
            unlockProof,
        );

        // Fetch messages directly (bypasses all runQuery validator overhead)
        const listedMessages = pathPage
            ? { continueCursor: pathPage.continueCursor, isDone: pathPage.isDone, page: pathPage.page }
            : await listMessagesByThreadIdHandler(context, {
                  order: "desc" as const,
                  paginationOpts: { ...paginationOpts, numItems: cappedNumberItems },
                  statuses: ["success", "pending", "failed"],
                  threadId: threadId as Id<"threads">,
                  unlockProof,
              });
        // A row masked in a shared thread (`maskOwner`) is restored for its own author, and read as the label by anyone else. An
        // impersonating session reads no person's terms. A collaborator's own row is returned as stored: the web restores it
        // with `restoreOwnText`, since their terms are on their own shard.
        const rawMessages = {
            ...listedMessages,
            page: rowsForViewer(await viewRowsFor(context, context.user.impersonatedBy ? null : userId, listedMessages.page), userId),
        };

        // Transform to UIMessages (same as listUIMessages but without runQuery overhead)
        // `listMessagesByThreadIdHandler` returns raw `Doc<"messages">` rows, whose
        // `message`/`usage`/`sources` columns are `unknown` in the generated data
        // model; `MessageDoc` is the same row with those columns typed by the agent
        // validators. Same runtime value, so re-brand rather than re-validate.
        // Stored media is persisted as references; sign it for display now.
        const organization = access.kind === "full" && access.via === "organization";
        // An organization reader's private-tool parts are withheld on the stored rows, before the conversion that could derive text from them.
        const sourceRows = organization ? orgReaderRowsBeforeUi(rawMessages.page) : rawMessages.page;
        const displayDocs = await signDocsForDisplay(context, sourceRows as unknown as MessageDoc[], organization ? { chatOnly: threadId } : {});
        const branchedMessages = withBranchInfo(toUIMessages(displayDocs, { withoutPatches }), pathPage?.branches);
        // A large tool result the page does not paint is fetched on expand (`getToolOutput`). A redacted view drops tool parts anyway.
        const uiMessages =
            access.kind === "full" && !fullToolOutputs ? trimToolOutputs(branchedMessages, threadId, toolResultRowIds(rawMessages.page)) : branchedMessages;

        // One read of the chat files of the page: the merged messages' own (their metadata names the first row's files only) and every
        // stored row's, which the reference ids are decided by.
        const referenceRows = sourceRows as unknown as ReferenceRow[];
        const chatFiles = await loadChatFiles(context, [...uiMessages.flatMap((message) => getMessageFileIds(message)), ...referenceFileIds(referenceRows)]);
        const fileMap = new Map(Array.from(chatFiles, ([fileId, file]) => [fileId, file.nsfwStatus ?? undefined] as const));

        if (access.kind === "redacted") {
            return { ...rawMessages, page: redactUIMessagesForPublicViewer(uiMessages, fileMap) };
        }

        // Attach nsfwStatus to file/image parts in messages that have fileIds
        if (fileMap.size > 0) {
            for (const message of uiMessages) {
                const fileIds = getMessageFileIds(message);

                if (fileIds.length === 0) {
                    continue;
                }

                // Get a combined nsfwStatus: if any file in this message is blocked, mark all parts
                // (messages with multiple images share the same fileIds array)
                let fileIndex = 0;

                for (const part of message.parts) {
                    // The AI SDK's UI part union has no `"image"` member and no
                    // `nsfwStatus` field — both are this app's own extensions carried
                    // on file parts for the client to render a block state.
                    const mediaPart = part as { nsfwStatus?: string; type: string };

                    if ((mediaPart.type === "file" || mediaPart.type === "image") && fileIndex < fileIds.length) {
                        const status = fileMap.get(fileIds[fileIndex]!);

                        if (status) {
                            mediaPart.nsfwStatus = status;
                        }

                        fileIndex += 1;
                    }
                }
            }
        }

        // Full access only (the redacted view returned above): each image gets the id a media request names it by.
        stampReferenceIds(uiMessages, referenceRows, chatFiles);

        return {
            ...rawMessages,
            // An organization reader is sent the content, not its owner's author ids, usage, cost or memory count.
            page: organization ? uiMessages.map((message) => orgReaderUiMessage(message)) : uiMessages,
        };
    });

/**
 * The output of one tool result that `getThreadUIMessages` left out of the page. Full access
 * only: a redacted view never gets it, a locked thread needs its proof, and the row must belong
 * to this thread and hold a result for this tool call.
 */
export const getToolOutput = liteAuthQuery
    .input({
        messageId: v.id("messages"),
        threadId: v.id("threads"),
        toolCallId: v.string().max(MAX_LENGTH.short),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.object({ output: v.optional(v.any()) }))
    .query(async ({ args: { messageId, threadId, toolCallId, unlockProof }, ctx: context }) => {
        const { userId } = context.user;
        const access = await resolveThreadReadAccess(context, threadId, userId, unlockProof);

        if (access?.kind === "locked") {
            return throwThreadLocked();
        }

        if (access?.kind !== "full") {
            return access ? throwUnauthorized("Access denied to this thread") : throwThreadNotFound(threadId);
        }

        const row = await context.db.get("messages", messageId);

        if (!row || row.threadId !== threadId || !Array.isArray((row.message as { content?: unknown } | undefined)?.content)) {
            return throwThreadNotFound(threadId);
        }

        // Signed the way the page signs its rows, so a storage reference in this output resolves the same way.
        // An organization reader is signed only the chat's own files, not whatever else of its owner's the output names.
        const [signed] = await signDocsForDisplay(context, [row as unknown as MessageDoc], access.via === "organization" ? { chatOnly: threadId } : {});
        const content = (signed?.message as { content?: unknown } | undefined)?.content;
        const found = (content as { output?: unknown; toolCallId?: unknown; type?: unknown }[] | undefined)?.find(
            (part) => part?.type === "tool-result" && part.toolCallId === toolCallId,
        );
        // A private-chat-only tool's result (memory, past chats) is the owner's: an organization reader is sent the tool's refusal in its place.
        // A proposed agent's text is its owner's alone, so a grantee gets the refusal for that tool too.
        const isWithheld = access.via === "organization" || (access.thread.userId !== userId && isOwnerOnlyPart(found));
        const result = isWithheld ? withholdPrivateToolPartFromReader(found) : found;

        if (!result) {
            return {};
        }

        // Unwrapped the way `toUIMessages` unwraps a result, so the page and this read agree.
        const raw = result.output;
        const output =
            raw !== null && typeof raw === "object" && typeof (raw as { type?: unknown }).type === "string" ? (raw as { value?: unknown }).value : raw;

        return { output };
    });

export const getThreads = authQuery
    .input({
        excludeTemporary: v.optional(v.boolean()),
        organizationId: v.optional(v.union(v.string().max(MAX_LENGTH.id), v.null())),
        paginationOpts: v.object({
            cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()),
            endCursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())),
            id: v.optional(v.number()),
            numItems: v.number(),
        }),
        status: v.optional(v.union(v.literal("active"), v.literal("archived"))),
        teamId: v.optional(v.string().max(MAX_LENGTH.id)),
    })
    .output(paginatedOf(vThreadDoc))
    .query(
        async ({ args: { excludeTemporary = true, organizationId, paginationOpts, status, teamId }, ctx: context }): Promise<PaginationResult<ThreadDoc>> => {
            const { userId } = context.user;

            try {
                // Use consolidated internal query to get threads and filter temporary threads in one call
                const results = await context.runQuery(internal.chat.functions.getThreadsWithTemporaryFilter, {
                    excludeTemporary,
                    organizationId,
                    paginationOpts,
                    status,
                    teamId,
                    userId,
                });

                return results as PaginationResult<ThreadDoc>;
            } catch (error: any) {
                if (error.message?.includes("does not export")) {
                    chatLogger.error("Component API not available yet - component needs rebuild");

                    return { continueCursor: "", isDone: true, page: [] };
                }

                throw error;
            }
        },
    );

export const getTemporaryThreads = authQuery
    .input({
        now: v.number(),
        paginationOpts: v.object({
            cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()),
            endCursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())),
            id: v.optional(v.number()),
            numItems: v.number(),
        }),
    })
    .output(paginatedOf(v.object({ ...vThreadDocumentFields, expiresAt: v.optional(v.number()) })))
    .query(async ({ args: { now, paginationOpts }, ctx: context }): Promise<PaginationResult<ThreadDoc & { expiresAt?: number }>> => {
        const { userId } = context.user;

        try {
            const results = await context.runQuery(api.agent.threads.getTemporaryThreads, {
                now,
                paginationOpts,
                userId,
            });

            // Batch fetch expiresAt for all threads
            const threadIds = results.page.map((thread) => thread._id as Id<"threads">);
            const expiresAtRecord = await context.runQuery(api.agent.threads.getTemporaryThreadsByThreadIds, {
                threadIds,
            });
            const expiresAtMap = new Map<string, number>(Object.entries(expiresAtRecord));

            const threadsWithExpiresAt: (ThreadDoc & { expiresAt?: number })[] = results.page.map((thread) => {
                const expiresAt = expiresAtMap.get(thread._id);

                return {
                    ...threadRowForList(thread),
                    expiresAt,
                };
            });

            return {
                ...results,
                page: threadsWithExpiresAt,
            };
        } catch (error: any) {
            if (error.message?.includes("does not export")) {
                chatLogger.error("Component API not available yet - component needs rebuild");

                return { continueCursor: "", isDone: true, page: [] };
            }

            throw error;
        }
    });

/**
 * Get a thread by ID.
 * This is a public query that doesn't require authentication, allowing it to work during auth initialization.
 * Returns null if the thread doesn't exist or the user doesn't have access.
 * Public threads are accessible without authentication.
 * Inlined access check logic - bypasses runQuery validator overhead (200ms+ savings).
 * Uses lightweight auth to avoid session lookup overhead (200-400ms savings).
 */
export const getThread = optionalAuthQuery
    .input({
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    // `vThreadDoc` already carries every field but `_id`/`_creationTime`/`status`
    // as optional, so the redacted shape below fits it without a cast — and its
    // missing `userId` is what the thread page reads as "send this viewer to
    // /thread/$token".
    .output(v.from(v.union(vThreadDoc, v.null())))
    .query(async ({ args: { threadId, unlockProof }, ctx: context }) => {
        const access = await resolveThreadReadAccess(context, threadId, context.user?.userId, unlockProof);

        if (!access || access.thread.deleted) {
            return null;
        }

        // A locked thread without its proof is shown as the stub: the title is content.
        if (access.kind === "locked") {
            return threadRowForList(publicThread(access.thread));
        }

        // Anyone but the owner or a grantee sees a public thread only redacted —
        // no owner id, system prompt or org/team ids.
        return access.kind === "full" ? threadForViewer(access.thread, context.user?.userId) : redactThreadForPublicViewer(publicThread(access.thread));
    });

export const getThreadsWithTemporaryFilter = internalQuery
    .input({
        excludeTemporary: v.boolean(),
        organizationId: v.optional(v.union(v.string(), v.null())), // null = personal space, undefined = all
        paginationOpts: v.optional(paginationOptionsValidator),
        status: v.optional(v.string()),
        teamId: v.optional(v.string()), // Filter by team within organization
        userId: v.string(),
    })
    .output(paginatedOf(vThreadDoc))
    .query(async ({ args, ctx: context }) => {
        // Pass excludeTemporary directly — listThreadsByUserId now filters
        // isTemporary in its JS filter, eliminating the second runQuery call
        const result = await context.runQuery(api.agent.threads.listThreadsByUserId, {
            excludeTemporary: args.excludeTemporary || undefined,
            organizationId: args.organizationId,
            paginationOpts: args.paginationOpts,
            status: args.status as "error" | "abort" | "active" | "archived" | "running" | "finish" | undefined,
            teamId: args.teamId,
            userId: args.userId,
        });

        // Every list shows a locked row as its stub: metadata only, never the title.
        return { ...result, page: result.page.map((row) => threadRowForList(row)) };
    });

/**
 * Get all threads that currently have active streams
 * Returns an array of thread IDs that are currently streaming
 * Now checks thread.status directly instead of querying streams
 */
export const getStreamingThreadIds = authQuery
    .input({})
    .output(v.array(v.string()))
    .query(async ({ ctx: context }): Promise<string[]> => {
        const { userId } = context.user;

        const runningThreads = await context.runQuery(api.agent.threads.listThreadsByUserId, {
            paginationOpts: { cursor: null, numItems: 50 },
            status: "running",
            userId,
        });

        return runningThreads.page.map((t) => t._id);
    });

export const getThreadSettings = internalQuery
    .input({ threadId: v.string() })
    .output(
        v.union(
            v.object({
                botId: v.optional(v.string()),
                customSystemPrompt: v.optional(v.string()),
                dictationLanguage: v.optional(v.string()),
                enabledFeatures: v.optional(v.array(v.string())),
                language: v.optional(v.string()),
                mode: v.optional(v.string()),
                model: v.optional(v.string()),
                projectId: v.optional(v.string()),
                reasoningEffort: v.optional(v.number()),
                statelessMode: v.optional(v.boolean()),
            }),
            v.null(),
        ),
    )
    .query(async ({ args: { threadId }, ctx: context }) => {
        const thread = await context.runQuery(internal.agent.threads.getThreadInternal, {
            threadId: threadId as Id<"threads">,
        });

        if (!thread) {
            return null;
        }

        return {
            botId: thread.botId,
            customSystemPrompt: thread.customSystemPrompt,
            dictationLanguage: thread.dictationLanguage,
            enabledFeatures: thread.enabledFeatures,
            language: thread.language,
            mode: thread.mode,
            model: thread.model,
            projectId: thread.projectId,
            reasoningEffort: thread.reasoningEffort,
            statelessMode: thread.statelessMode,
        };
    });

export const updateThreadModel = internalMutation
    .input({
        autoModel: v.optional(v.boolean()),
        customSystemPrompt: v.optional(v.string()),
        /** The caller's sign-in is not the owner's own (`signInMarks`): a system prompt it writes is not the owner's words (`agent/others-words.ts`). */
        customSystemPromptNotOwn: v.optional(v.boolean()),
        dictationLanguage: v.optional(v.string()),
        enabledFeatures: v.optional(v.array(v.string())),
        model: v.string(),
        order: v.optional(v.number()),
        reasoningEffort: v.optional(v.number()),
        statelessMode: v.optional(v.boolean()),
        threadId: v.string(),
        userId: v.string(),
    })
    .output(v.null())
    .mutation(
        async ({
            args: {
                autoModel,
                customSystemPrompt,
                customSystemPromptNotOwn,
                dictationLanguage,
                enabledFeatures,
                model,
                order,
                reasoningEffort,
                statelessMode,
                threadId,
                userId,
            },
            ctx: context,
        }) => {
            const thread = await context.runQuery(internal.agent.threads.getThreadInternal, {
                threadId: threadId as Id<"threads">,
            });

            if (!thread) {
                throwThreadNotFound(`Thread ${threadId} not found`);
            }

            // Committed on its own before the prompt is written: the settings write below is a transaction of its own and stays when this one rolls back.
            if (customSystemPrompt !== undefined && customSystemPromptNotOwn === true) {
                await context.runMutation(internal.agent.others_words_mark.markOthersWordsOfRun, { threadId: threadId as Id<"threads">, userId });
            }

            // Update settings (model, enabledFeatures, reasoningEffort, statelessMode, customSystemPrompt)
            // Note: We call updateThreadSettings first, then updateThreadOrder if order is provided.
            // These run in separate transactions, but since they're component functions we can't combine them.
            // The operations are logically independent (settings vs order), so this is acceptable.
            await context.runMutation(internal.agent.threads.updateThreadSettings, {
                patch: {
                    autoModel,
                    customSystemPrompt,
                    dictationLanguage,
                    enabledFeatures,
                    model,
                    reasoningEffort,
                    statelessMode,
                } as never,
                threadId: threadId as Id<"threads">,
            });

            // Update order separately if provided
            if (order !== undefined) {
                await context.runMutation(internal.agent.threads.updateThreadOrder, {
                    order,
                    threadId: threadId as Id<"threads">,
                });
            }

            return null;
        },
    );

/**
 * The pattern of `setThreadPermissionMode` and the guest-link writes: an admin acting as the owner archives, restores, trashes
 * or deletes no chat. Each of those also withdraws the chat's guest link and held notes. Undoing one is refused too: it is a write
 * to the owner's chats all the same.
 */
const refuseImpersonation = (impersonatedBy: string | null | undefined, refused: string): void => {
    if (impersonatedBy) {
        throw new LunoraError("FORBIDDEN", `${refused} while impersonating`);
    }
};

export const updateThread = authAction
    .use(rateLimit("chat/update"))
    .input({
        autoModel: v.optional(v.boolean()),
        customSystemPrompt: v.optional(v.string().max(MAX_LENGTH.document)),
        enabledFeatures: v.optional(v.array(v.string().max(MAX_LENGTH.short))),
        model: v.optional(v.string().max(MAX_LENGTH.short)),
        order: v.optional(v.number()),
        reasoningEffort: v.optional(v.number()),
        statelessMode: v.optional(v.boolean()),
        status: v.optional(v.union(v.literal("active"), v.literal("archived"))),
        summary: v.optional(v.string().max(MAX_LENGTH.text)),
        threadId: v.id("threads"),
        title: v.optional(v.string().max(MAX_LENGTH.long)),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.string())
    .action(
        async ({
            args: {
                autoModel,
                customSystemPrompt,
                enabledFeatures,
                model,
                order,
                reasoningEffort,
                statelessMode,
                status,
                summary,
                threadId,
                title,
                unlockProof,
            },
            ctx: context,
        }) => {
            const { impersonatedBy, userId } = context.user;

            if (status !== undefined) {
                refuseImpersonation(impersonatedBy, status === "archived" ? "A chat cannot be archived" : "A chat cannot be unarchived");
            }

            const gateResult = await context.runQuery(internal.chat.functions.gateThreadAction, { level: "admin", threadId, unlockProof, userId });

            throwUnlessGranted(gateResult.outcome, "Admin access denied to this thread");

            const threadData = await context.runQuery(internal.agent.threads.getThreadInternal, { threadId: threadId as Id<"threads"> });

            // A switched thread's stored `model` is where the paths before its first switch recover their agent: only
            // a switch changes what it runs on, so the argument is ignored there (the palette's archive passes the model of
            // whichever thread is open).
            if (autoModel === true && threadData?.groupChat) {
                throw new LunoraError("BAD_REQUEST", "Auto is not available in a group chat");
            }

            const threadLanguage = threadData?.language;

            // An archive or restore sends whichever model the caller has open, often another thread's (the palette's rows, a
            // shortcut), so with a status the argument is no pick and the thread keeps its own model.
            const pickedModel = status === undefined ? model : undefined;
            // Use provided model or fall back to thread's existing model
            const effectiveModel = (threadData?.activeAgent ? undefined : pickedModel) ?? threadData?.model;

            // Only a change that reads or writes the model needs one: a thread whose model was never set can still be renamed,
            // archived or restored.
            const modelChange = [autoModel, customSystemPrompt, enabledFeatures, pickedModel, order, reasoningEffort, statelessMode].some(
                (value) => value !== undefined,
            );

            if (!effectiveModel && modelChange) {
                throw new LunoraError("BAD_REQUEST", "Model is required when thread has no existing model");
            }

            if (effectiveModel) {
                // A custom endpoint or a bot's chat never routes (`shouldRouteAuto`), so Auto cannot be saved on one.
                if (autoModel === true && (threadData?.botId || parseCustomModelId(effectiveModel) !== null)) {
                    throw new LunoraError("BAD_REQUEST", "Auto is not available for this chat");
                }

                // Only saves the thread's settings (a rename, an archive): the header sends the chat's own model, an image or video one in such a chat.
                const agent = await getAgentForUser(context, userId, effectiveModel, threadLanguage, undefined, undefined, { media: true });

                await agent.continueThread(context, {
                    threadId,
                    userId,
                });
            }

            // Update status using archive/unarchive functions if status is being changed
            if (status === "archived") {
                await context.runMutation(internal.agent.threads.archiveThread, {
                    threadId: threadId as Id<"threads">,
                });
            } else if (status === "active") {
                await context.runMutation(internal.agent.threads.unarchiveThread, {
                    threadId: threadId as Id<"threads">,
                });
            }

            // Auto stands for no switch: a switched thread keeps the agent its path derives, and a host thread has no cloud
            // model to route. A concrete model that differs from the stored one is a pick, and a pick ends Auto unless the
            // caller says otherwise.
            const pickEndsAuto = pickedModel !== undefined && pickedModel !== threadData?.model;
            const pickFallback = pickEndsAuto ? false : undefined;
            const stays = !(threadData?.activeAgent || threadData?.runner === "host");
            const autoModelForWrite = stays ? (autoModel ?? pickFallback) : undefined;

            if (effectiveModel) {
                await context.runMutation(internal.chat.functions.updateThreadModel, {
                    autoModel: autoModelForWrite,
                    customSystemPrompt,
                    // A system prompt from an admin acting as the owner, a browser extension's grant or a sign-in that cannot be confirmed is not
                    // the owner's words; read only when one is written, as `/chat/start` reads it (`signInMarks`).
                    ...(customSystemPrompt !== undefined && hasNotTypedMarks(await signInMarks(context, userId)) && { customSystemPromptNotOwn: true }),
                    enabledFeatures,
                    model: effectiveModel,
                    order,
                    reasoningEffort,
                    statelessMode,
                    threadId,
                    userId,
                });
            }

            // The title is the last write that can fail this action: once it is stored, a failure afterwards would tell the caller
            // the rename failed while the title stays. Everything before it can still fail with nothing written.
            if (title !== undefined || summary !== undefined) {
                // A title or summary written by an admin acting as the owner, a browser extension's grant or a sign-in that cannot be confirmed
                // is not the owner's words, and the tools that list titles hand it on (`agent/others-words.ts`): marked first, so a failed mark
                // writes nothing.
                if (hasNotTypedMarks(await signInMarks(context, userId))) {
                    await context.runMutation(internal.agent.others_words_mark.markOthersWordsOfRun, { threadId, userId });
                }

                await context.runMutation(internal.agent.threads.updateThread, {
                    patch: {
                        ...(title !== undefined && { title }),
                        ...(summary !== undefined && { summary }),
                    },
                    threadId: threadId as Id<"threads">,
                });
            }

            // Record audit history for thread update (component tables need manual tracking). The title is stored by now, so a
            // failure here is logged and does not fail the rename.
            try {
                const updatedThread = await context.runQuery(internal.agent.threads.getThreadInternal, { threadId: threadId as Id<"threads"> });

                if (updatedThread) {
                    await context.runMutation(internal.lib.document_history.recordHistory, {
                        attribution: { action: "update", source: "manual" },
                        doc: updatedThread,
                        documentId: threadId,
                        isDeleted: false,
                        oldDoc: threadData,
                        organizationId: updatedThread.organizationId ?? undefined,
                        tableName: "threads",
                        userId,
                    });
                }
            } catch (error) {
                console.error("Failed to record the thread's history:", error);
            }

            context.log.event("chat.update_thread", {
                // The model actually applied: an archive or restore carries the caller's open model but keeps the thread's own.
                modelChanged: pickedModel !== undefined && !threadData?.activeAgent && pickedModel !== threadData?.model,
                statusChanged: status ?? null,
                summaryChanged: summary !== undefined,
                titleChanged: title !== undefined,
            });

            return threadId;
        },
    );

export const convertTemporaryToPermanent = authMutation
    .use(rateLimit("chat/update"))
    .input({
        threadId: v.id("threads"),
    })
    .output(v.string())
    .mutation(async ({ args: { threadId }, ctx: context }) => {
        const { userId } = context.user;

        const thread = await context.runQuery(internal.agent.threads.getThreadInternal, {
            threadId: threadId as Id<"threads">,
        });

        if (!thread) {
            return throwThreadNotFound();
        }

        if (thread.userId !== userId) {
            throwForbidden("Cannot convert another user's thread");
        }

        const temporaryThread = await context.runQuery(api.agent.threads.getTemporaryThread, {
            threadId: threadId as Id<"threads">,
        });

        if (!temporaryThread) {
            throw new LunoraError("BAD_REQUEST", "Thread is not temporary");
        }

        await context.runMutation(internal.agent.threads.convertTemporaryToPermanent, {
            threadId: threadId as Id<"threads">,
        });

        context.log.event("chat.convert_temporary_to_permanent", { converted: true });

        return threadId;
    });

/**
 * The model prompt for a title: the instructions and the prompt, the prompt capped at the title's own limit before it is sent, so a
 * long prompt is not sent to the model in full.
 */
export const titleModelPrompt = (threadTitlePrompt: string, prompt: string): string =>
    `${threadTitlePrompt}\nHere is the user's prompt:\n"${capTitlePrompt(prompt)}"\nGenerate a title that accurately represents what this conversation is about based on the prompt provided.`;

/**
 * Gives a charge back after its model call threw before answering, so a retry of the run may ask again. Retried a few times; a release
 * that still fails is logged, never thrown: the model's error is the one that gets reported.
 */
export const giveBackTitleCharge = async (context: Pick<ActionContext, "log" | "runMutation">, chargeKey: string, claimedAt: number): Promise<void> => {
    if (!(await tryTimes(3, () => releaseTitleCharge(context, chargeKey, claimedAt)))) {
        context.log.event("chat.thread_title", { skipped: "charge-release-failed" });
    }
};

/** Gives a charge back, fenced by `claimedAt`: a stale give-back cannot drop a newer run's charge. */
export const releaseTitleCharge = async (context: Pick<ActionContext, "runMutation">, chargeKey: string, claimedAt: number): Promise<void> => {
    await context.runMutation(internal.lib.claim_once.releaseKey, { claimedAt, key: chargeKey, scope: TITLE_CHARGE_SCOPE });
};

/**
 * Releases a regenerate request's claim, retrying a failed release a few times. A release that still fails is logged and never thrown,
 * so it cannot replace the error of the run it follows: the claim then lapses after its TTL, and the log says so.
 */
export const releaseRegenerateClaim = async (
    context: Pick<ActionContext, "log" | "runMutation" | "scheduler">,
    threadId: string,
    claimedAt: number,
): Promise<void> => {
    const release = { claimedAt, key: threadId, scope: REGENERATE_TITLE_SCOPE };
    const released = await tryTimes(3, () => context.runMutation(internal.lib.claim_once.releaseKey, release));

    if (released) {
        return;
    }

    // The immediate tries did not land, so the release runs again later, as a scheduled job rather than another call in this run. It does
    // not wait for the claim's TTL, which is 15 minutes; if scheduling fails too, the claim does wait for its TTL, and the log says so.
    try {
        await context.scheduler.runAfter(REGENERATE_RELEASE_RETRY_MS, internal.lib.claim_once.releaseKey, release);
        context.log.event("chat.regenerate_title", { skipped: "release-retry-scheduled" });
    } catch {
        context.log.event("chat.regenerate_title", { skipped: "release-failed" });
    }
};

/** How long after a failed release the release runs again, as a scheduled job: far sooner than the claim's TTL. */
const REGENERATE_RELEASE_RETRY_MS = 30 * 1000;

/** How many times a title's write, and the recording of its answer, are tried within one run. */
const TITLE_WRITE_ATTEMPTS = 3;

/** Tries `attempt` up to `times` times, stopping at the first success. `false` when every try failed. */
export const tryTimes = async (times: number, attempt: () => Promise<unknown>): Promise<boolean> => {
    for (let index = 0; index < times; index += 1) {
        try {
            await attempt();

            return true;
        } catch {
            // Try again: a release or a record is a single small write, and a transient failure of one is usually gone on the next.
        }
    }

    return false;
};

/** Runs `attempt` up to `times` times and answers its first result; when every try threw, the last error is thrown. */
export const firstResultOf = async <T>(times: number, attempt: () => Promise<T>): Promise<T> => {
    let lastError: unknown;

    for (let index = 0; index < times; index += 1) {
        try {
            return await attempt();
        } catch (error) {
            lastError = error;
        }
    }

    throw lastError;
};

/** Whether one of these people keeps small texts off cloud models (`userSettings.backgroundModel`). A setting that cannot be read counts as yes. */
const writesTitlesLocally = async (context: Pick<ActionContext, "runQuery">, userIds: ReadonlyArray<string | null | undefined>): Promise<boolean> => {
    const people = [...new Set(userIds)].flatMap((userId) => (userId ? [userId] : []));
    const preferences = await Promise.all(people.map(async (userId) => await context.runQuery(internal.auth.functions.getUserPreferencesQuery, { userId })));

    return preferences.some(({ backgroundModel }) => backgroundModel !== undefined);
};

/**
 * Generates a title from `prompt` and writes it onto the thread. An automatic title never replaces one the owner set (`force` is
 * false); only an explicit regenerate sets `force`, and it may replace any title. `expectedTitleDigest` is the digest of the title the
 * run read (a regenerate's click-time title): a rename made since stays.
 *
 * `chargeKey` is the run's identity for billing. The run's last step before the model is `admitTitleRun`, which checks the thread and
 * takes the charge in one transaction, so a chat locked before it is refused and its prompt never sent. Once the model answers, the
 * answer is recorded on the charge, so a retry after a failed write writes it without a second, billed, call. Only a model call that
 * threw gives its charge back.
 */
const writeGeneratedTitle = async (
    context: ActionContext,
    arguments_: {
        chargeKey: string;
        expectedTitleDigest?: string;
        force: boolean;
        /** The space the send came from, for a chat with none of its own: the idle notes the title model reads follow its policy. */
        organizationId?: string;
        prompt: string;
        promptId?: string;
        /** A regenerate's one-at-a-time claim: when the write is handed to `retryTitleWrite`, that job releases it once the write settles. */
        regenerateClaim?: { claimedAt: number; onHandOff: () => void };
        requestedBy?: string;
        stateless?: boolean;
        threadId: string;
    },
): Promise<void> => {
    const threadData = await context.runQuery(internal.agent.threads.getThreadInternal, {
        threadId: arguments_.threadId as Id<"threads">,
    });

    // Scheduled at /chat/start: the thread can be gone by the time this runs
    // (deleted, or its start never committed). Retrying cannot bring it back.
    if (!threadData) {
        console.warn(`[createTitleChat] thread ${arguments_.threadId} not found; skipping`);

        return;
    }

    // Background work never reads or writes a locked chat: its title is its content.
    if (isThreadLocked(threadData)) {
        return;
    }

    const threadLanguage = threadData.language;
    const { userId } = threadData;

    // The owner's own local model writes this chat's title, on their computer (`chat/local-titles.ts`): no cloud model reads the prompt
    // for it. The one place every title run passes, automatic or asked for.
    if (await writesTitlesLocally(context, [userId, arguments_.requestedBy])) {
        context.log.event("chat.thread_title", { skipped: "local-model" });
        await context.runMutation(internal.chat.local_titles.titleFromPrompt, { threadId: arguments_.threadId as Id<"threads"> });

        return;
    }

    let language: string | undefined;
    let location: string | undefined;
    let timezone: string | undefined;
    let titleInstructions: string | undefined;

    if (userId) {
        const userPreferences = await context.runQuery(internal.auth.functions.getUserPreferencesQuery, { userId });

        language = threadLanguage || userPreferences.language;
        location = userPreferences.location;
        timezone = userPreferences.timezone;
        titleInstructions = userPreferences.threadTitleInstructions;

        // Title instructions, or a location or language of the user's, that a sign-in not the owner's own wrote reach the title, which the
        // tools that list chats hand on: the chat is marked before the model reads them (`agent/others-words.ts`), and a failed mark fails
        // the title. The chat's own language is not the user's.
        const personalizationReaches = Boolean(location) || (!threadLanguage && Boolean(userPreferences.language));

        if ((titleInstructions && userPreferences.titleInstructionsByOthers) || (personalizationReaches && userPreferences.personalizationByImpersonator)) {
            await context.runMutation(internal.agent.others_words_mark.markOthersWordsOfRun, { threadId: arguments_.threadId, userId });
        }
    } else {
        language = threadLanguage;
    }

    // The user's model filters decide the model; when they allow none the thread keeps its default title. A requester is
    // billed for their own regenerate, as the summary is; the automatic title is the owner's.
    const background = await resolveBackgroundModel(context, userId, DEFAULT_TITLE_GENERATION_MODEL, {
        ...spaceOfThread(threadData, arguments_.organizationId),
        ...(arguments_.requestedBy && { planUserId: arguments_.requestedBy }),
    });

    if (!background) {
        context.log.event("chat.thread_title", { skipped: "no-allowed-model" });

        return;
    }

    const { billedUserId, model, modelFilterRules } = background;
    // Each model request is coordinated with locking as it leaves (`titleDispatchGateway`): the agent still reads its context after the
    // admission below, and a lock committed meanwhile must stop the prompt before it is sent.
    const gateway = titleDispatchGateway(context, arguments_.threadId, gatewayFetch(context));
    const agent = await getAgent(model, { gateway: gateway.fetch, modelFilterRules, userId: billedUserId });

    setRunOrganizationId(context, arguments_.organizationId);

    const { thread } = await agent.continueThread(context, {
        threadId: arguments_.threadId,
    });

    const metadata = await thread.getMetadata();

    // An automatic title replaces only the default one: a title the owner set is kept.
    if (!arguments_.force && metadata.title && metadata.title !== DEFAULT_THREAD_TITLE) {
        return;
    }

    const expectedTitleDigest = arguments_.expectedTitleDigest ?? (await sha256Hex(metadata.title ?? ""));
    const threadTitlePrompt = getThreadTitlePrompt(timezone, location, language, titleInstructions);

    // The last step before the model: the thread is checked and the run charged in one transaction. Nothing is awaited between this and
    // the model call below, so a lock committed before it refuses the run and the prompt is never sent.
    const admission = await context.runMutation(internal.agent.thread_title.admitTitleRun, {
        chargeKey: arguments_.chargeKey,
        expectedTitleDigest,
        promptId: arguments_.promptId,
        requestedBy: arguments_.requestedBy,
        threadId: arguments_.threadId as Id<"threads">,
        userId,
    });

    if (admission.outcome === "refused") {
        context.log.event("chat.thread_title", { skipped: `${admission.reason}-before-model` });

        return;
    }

    if (admission.outcome === "in-flight") {
        context.log.event("chat.thread_title", { skipped: "already-charged" });

        return;
    }

    let title: string;
    let { promptId } = arguments_;
    // Whether the answer is on the run's charge, for a later write to pick up (`retryTitleWrite`).
    let answerRecorded = admission.outcome === "answered";
    // The charge this run took itself (not one an earlier try took), to give back when the answer is kept nowhere.
    const ownCharge = admission.outcome === "admitted" ? admission.claimedAt : undefined;
    let usage: { inputTokens?: number; outputTokens?: number } | undefined;

    if (admission.outcome === "answered") {
        // An earlier try of this run was charged and answered, and its write did not land: that answer is written, with no second call.
        title = admission.title;
        promptId = admission.promptId;
    } else {
        const { claimedAt } = admission;
        let textResult: Awaited<ReturnType<typeof thread.generateText>>;

        try {
            textResult = await thread.generateText(
                { prompt: titleModelPrompt(threadTitlePrompt, arguments_.prompt) },
                {
                    // A regenerate sends the prompt alone: the thread's other messages are not the title's content.
                    ...(arguments_.stateless && { contextOptions: { recentMessages: 0 } }),
                    storageOptions: { saveMessages: "none" },
                },
            );
        } catch (error) {
            // A request cut off at its deadline had been sent, and the provider may have billed it: the charge is kept, so a retry of this
            // run finds it and calls nothing. The title is then not generated, which is what a timed-out title costs.
            if (gateway.timedOut()) {
                context.log.event("chat.thread_title", { skipped: "timed-out" });

                throw error;
            }

            // The call threw before it answered: nothing was generated, so the charge is given back and a retried run may ask again.
            await giveBackTitleCharge(context, arguments_.chargeKey, claimedAt);

            // Refused as the request was leaving (locked, or held too long to still count as held): nothing was sent, and the run ends here.
            if (gateway.refused()) {
                context.log.event("chat.thread_title", { skipped: "refused-at-dispatch" });

                return;
            }

            throw error;
        }

        title = asTitle(textResult.text);
        usage = textResult.usage;

        // A blank answer (a reply spent on reasoning, or filtered) is no title: the chat keeps the one it has, and nothing is recorded.
        if (title === "") {
            context.log.event("chat.thread_title", titleUsageEvent(model, usage, "empty-answer"));

            return;
        }

        // The model's answer is restored before it arrives, so a title can spell a person's sensitive term. A title is shown to
        // everyone the chat is shared with, so one that holds a term is not written: the chat keeps the title it has.
        if (await holdsSensitiveTerm(context, [userId, arguments_.requestedBy], title)) {
            context.log.event("chat.thread_title", titleUsageEvent(model, usage, "holds-sensitive-term"));

            return;
        }

        // Recorded before the write, so a write that fails below is retried from this answer, not by asking the model again.
        const recorded = await tryTimes(TITLE_WRITE_ATTEMPTS, () =>
            context.runMutation(internal.agent.thread_title.recordTitleAnswer, { chargeKey: arguments_.chargeKey, claimedAt, promptId, title }),
        );

        answerRecorded = recorded;

        if (!recorded) {
            context.log.event("chat.thread_title", { skipped: "answer-not-recorded" });
        }
    }

    // The write checks everything again in its own transaction: a rename, a lock, a branch switch or a revoked grant committed while the
    // model ran keeps the thread as it is. A transient failure is tried again here. One that persists is handed to a scheduled write of the
    // recorded answer (`retryTitleWrite`), so the scheduler retries that one write under its own retry policy, not the whole run.
    let written: boolean;

    try {
        written = await firstResultOf(TITLE_WRITE_ATTEMPTS, () =>
            context.runMutation(internal.agent.thread_title.setGeneratedTitle, {
                chargeKey: arguments_.chargeKey,
                expectedTitleDigest,
                promptId,
                requestedBy: arguments_.requestedBy,
                threadId: arguments_.threadId as Id<"threads">,
                title,
            }),
        );
    } catch (error) {
        if (!answerRecorded) {
            // The answer could be neither recorded nor written: it is kept nowhere, so the charge is given back and the scheduler's retry
            // of this run may ask again, rather than finding the charge and leaving the chat untitled.
            const giveBack = chargeToGiveBackOnLostAnswer(answerRecorded, ownCharge);

            if (giveBack !== undefined) {
                await giveBackTitleCharge(context, arguments_.chargeKey, giveBack);
            }

            throw error;
        }

        await scheduleTitleWriteRetry(context, {
            chargeKey: arguments_.chargeKey,
            expectedTitleDigest,
            regenerateClaimedAt: arguments_.regenerateClaim?.claimedAt,
            requestedBy: arguments_.requestedBy,
            threadId: arguments_.threadId,
        }).catch(() => {
            throw error;
        });
        // The regenerate is not over until that write settles: its claim stays held, so a second click cannot race the pending write.
        arguments_.regenerateClaim?.onHandOff();
        context.log.event("chat.thread_title", titleUsageEvent(model, usage, "write-retry-scheduled"));

        return;
    }

    context.log.event("chat.thread_title", titleUsageEvent(model, usage, written ? undefined : "changed-before-write"));
};

/**
 * The gateway for one title run's model requests. Each request takes a dispatch claim in the same transaction that checks the thread is
 * not locked (`beginTitleDispatch`), and holds it until the request has ended; locking the chat refuses while one is held. The request is
 * aborted at its deadline (`titleRequestDeadline`), before the claim can lapse, so the claim covers the whole request. So either
 * the lock commits first and the request is never sent (the call throws, and `refused` says so, to tell it from a model error), or the
 * request is sent first and the lock waits for it. A claim whose release fails lapses after its short TTL, and the log says so.
 */
export const titleDispatchGateway = (
    context: ActionContext,
    threadId: string,
    inner: ServiceFetch,
): { fetch: ServiceFetch; refused: () => boolean; timedOut: () => boolean } => {
    let refused = false;
    let timedOut = false;

    return {
        fetch: async (input, init) => {
            const dispatch = { requestId: crypto.randomUUID(), threadId: threadId as Id<"threads"> };
            const claimedAt = await context.runMutation(internal.agent.thread_title.beginTitleDispatch, dispatch);

            if (claimedAt === null) {
                refused = true;

                throw new LunoraError("CONFLICT", "The chat was locked before its title request was sent.");
            }

            let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

            try {
                // The claim must still be held when the request leaves: one taken so long ago that it may have lapsed no longer keeps a
                // lock waiting, so the request is not sent.
                if (!dispatchStillHeld(claimedAt)) {
                    refused = true;

                    throw new LunoraError("CONFLICT", "The title request was not sent in time; it was dropped.");
                }

                // The request is aborted at its deadline, before its claim can lapse: a lock never commits while it is still pending.
                const deadline = new AbortController();

                deadlineTimer = setTimeout(
                    () => {
                        timedOut = true;
                        deadline.abort(new LunoraError("TIMEOUT", "The title request ran past its deadline."));
                    },
                    titleRequestDeadline(claimedAt) - Date.now(),
                );

                return await inner(input, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, deadline.signal]) : deadline.signal });
            } finally {
                clearTimeout(deadlineTimer);

                if (!(await tryTimes(3, () => context.runMutation(internal.agent.thread_title.endTitleDispatch, { ...dispatch, claimedAt })))) {
                    context.log.event("chat.thread_title", { skipped: "dispatch-release-failed" });
                }
            }
        },
        refused: () => refused,
        timedOut: () => timedOut,
    };
};

/**
 * The charge to give back when a run's title write failed for good: its own charge, when the answer was not recorded anywhere a later
 * write could take it from. A recorded answer keeps the charge (the scheduled write lands it), and a charge an earlier try took is not
 * this run's to give back.
 */
export const chargeToGiveBackOnLostAnswer = (answerRecorded: boolean, ownCharge: number | undefined): number | undefined =>
    answerRecorded ? undefined : ownCharge;

/** How long after a run's own write kept failing the recorded answer is written by `retryTitleWrite`. */
const TITLE_WRITE_RETRY_DELAY_MS = 5000;

interface TitleWriteRetry {
    chargeKey: string;
    expectedTitleDigest: string;
    /** The regenerate claim the run handed over, released here once the write settles. */
    regenerateClaimedAt?: number;
    requestedBy?: string;
    threadId: string;
}

const scheduleTitleWriteRetry = async (context: Pick<ActionContext, "scheduler">, retry: TitleWriteRetry): Promise<void> => {
    await context.scheduler.runAfter(TITLE_WRITE_RETRY_DELAY_MS, internal.chat.functions.retryTitleWrite, { ...retry });
};

/**
 * One write of a recorded title answer (`writeRecordedTitle`, which checks everything again and drops the answer). A write that fails
 * is thrown: the scheduler's own retry policy (five dispatches, with backoff) tries again, and dead-letters the job after the last, so
 * the failure is visible. Each dispatch makes one write, and no model call is made again.
 */
export const runTitleWriteRetry = async (context: Pick<ActionContext, "log" | "runMutation" | "scheduler">, retry: TitleWriteRetry): Promise<void> => {
    const outcome = await context.runMutation(internal.agent.thread_title.writeRecordedTitle, {
        chargeKey: retry.chargeKey,
        expectedTitleDigest: retry.expectedTitleDigest,
        requestedBy: retry.requestedBy,
        threadId: retry.threadId as Id<"threads">,
    });

    // The write has settled, so the regenerate it finishes is over: a later one may ask. A write that keeps failing leaves the claim to
    // lapse after its run TTL.
    if (retry.regenerateClaimedAt !== undefined) {
        await releaseRegenerateClaim(context, retry.threadId, retry.regenerateClaimedAt);
    }

    context.log.event("chat.thread_title", { retried: true, ...(outcome !== "written" && { skipped: `${outcome}-on-retry` }) });
};

export const retryTitleWrite = internalAction
    .input({
        chargeKey: v.string().max(MAX_LENGTH.short),
        expectedTitleDigest: v.string().max(MAX_LENGTH.short),
        regenerateClaimedAt: v.optional(v.number()),
        requestedBy: v.optional(v.string().max(MAX_LENGTH.id)),
        threadId: v.string().max(MAX_LENGTH.id),
    })
    .action(async ({ args, ctx }) => {
        await runTitleWriteRetry(ctx, args);
    });

/** The one event a title run records: the model call's tokens (none for a run that resumed an earlier answer), and why it was not written. */
export const titleUsageEvent = (model: string, usage: { inputTokens?: number; outputTokens?: number } | undefined, skipped?: string) => {
    return {
        inputTokens: usage?.inputTokens,
        model,
        outputTokens: usage?.outputTokens,
        ...(usage === undefined && { resumed: true }),
        ...(skipped !== undefined && { skipped }),
    };
};

/**
 * The billing key of one automatic title job. Keyed per job, the job's retries (they share its id) find its own charge and no other
 * job's. A job queued without an id keeps the per-thread key.
 */
export const autoTitleChargeKey = (threadId: string, jobId: string | undefined): string =>
    jobId === undefined ? `${threadId}:auto-title` : `${threadId}:auto-title:${jobId}`;

export const createTitleChat = internalAction
    .input({
        jobId: v.optional(v.string().max(MAX_LENGTH.id)),
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        prompt: v.string(),
        promptId: v.optional(v.string().max(MAX_LENGTH.id)),
        threadId: v.string(),
    })
    .action(async ({ args: arguments_, ctx: context }) => {
        await writeGeneratedTitle(context, {
            chargeKey: autoTitleChargeKey(arguments_.threadId, arguments_.jobId),
            force: false,
            ...(arguments_.organizationId && { organizationId: arguments_.organizationId }),
            prompt: arguments_.prompt,
            promptId: arguments_.promptId,
            threadId: arguments_.threadId,
        });
    });

/**
 * One regenerate in flight per thread (`idempotencyClaims`, released by its job). The TTL only matters when the job never
 * runs or never ends: then the claim lapses and the owner can ask again.
 */
const REGENERATE_TITLE_SCOPE = "regenerate-title";
const REGENERATE_TITLE_CLAIM_TTL_MS = 5 * 60 * 1000;

/**
 * The claim once its job has started: held for the whole run, so a request made while a slow model call is still pending cannot
 * take the key and pay for a second generation. A run that dies keeps the key only until this lapses.
 */
const REGENERATE_TITLE_RUN_TTL_MS = 15 * 60 * 1000;

/**
 * Scheduled by `regenerateThreadTitle`. The prompt is read when the job runs, from the branch the thread shows then: the earliest user
 * prompt within the active path's recent window (`agent/thread-title.ts`). A thread with no such prompt is left as it is.
 */
const runRegenerateTitle = async (
    context: ActionContext,
    arguments_: { claimedAt: number; expectedTitleDigest?: string; threadId: string; userId: string },
    onHandOff: () => void,
): Promise<void> => {
    // Refused before any message is read: a locked, host-run or deleted thread, or a requester who lost admin access since.
    const read = await context.runQuery(internal.agent.thread_title.readTitlePrompt, {
        requestedBy: arguments_.userId,
        threadId: arguments_.threadId as Id<"threads">,
    });

    if (read.outcome !== "prompt") {
        context.log.event("chat.thread_title", { skipped: read.outcome === "refused" ? "ineligible-at-start" : "no-user-prompt" });

        return;
    }

    // One billing key per run: the claim this request took. A scheduler retry of this run carries the same claim, finds the charge, and
    // writes the recorded answer instead of calling the model again.
    await writeGeneratedTitle(context, {
        chargeKey: `${arguments_.threadId}:${arguments_.claimedAt}`,
        expectedTitleDigest: arguments_.expectedTitleDigest,
        force: true,
        prompt: read.text,
        promptId: read.id,
        regenerateClaim: { claimedAt: arguments_.claimedAt, onHandOff },
        requestedBy: arguments_.userId,
        stateless: true,
        threadId: arguments_.threadId,
    });
};

export const regenerateTitleChat = internalAction
    .input({
        claimedAt: v.number(),
        expectedTitleDigest: v.optional(v.string().max(MAX_LENGTH.short)),
        threadId: v.string(),
        userId: v.string(),
    })
    .action(async ({ args: arguments_, ctx: context }) => {
        // Admitted: the claim taken at the request is stretched for the run. When another request has taken the key meanwhile (this
        // job sat unstarted past its short claim), the key is not ours and the job does nothing.
        const held = await context.runMutation(internal.lib.claim_once.holdKey, {
            claimedAt: arguments_.claimedAt,
            key: arguments_.threadId,
            scope: REGENERATE_TITLE_SCOPE,
            // Counted from this start, not from the request: a job that starts after the claim lapsed still holds for a full run.
            ttlMs: holdTtlFrom(arguments_.claimedAt, REGENERATE_TITLE_RUN_TTL_MS),
            userId: arguments_.userId,
        });

        if (!held) {
            context.log.event("chat.thread_title", { skipped: "claim-taken" });

            return;
        }

        let runFailure: { error: unknown } | undefined;
        let handedOff = false;

        try {
            await runRegenerateTitle(context, arguments_, () => {
                handedOff = true;
            });
        } catch (error) {
            runFailure = { error };
        }

        // The request is over however the run ended, so a later regenerate may ask again; unless its write was handed to a scheduled job,
        // which releases the claim once the write settles. A release that fails does not replace the run's own error (the run's error is
        // the one rethrown below), and is retried and logged by the helper.
        if (!handedOff) {
            await releaseRegenerateClaim(context, arguments_.threadId, arguments_.claimedAt);
        }

        if (runFailure) {
            throw runFailure.error;
        }
    });

/**
 * Replaces a thread's title with one generated from its prompt. It needs admin access, as a rename does: the title is the owner's to
 * set. The requester is billed for the generation through the gateway. A locked chat keeps its title (its content), and a host-run
 * thread's messages never reach a cloud model.
 */
export const regenerateThreadTitle = authAction
    .input({
        threadId: v.id("threads"),
    })
    .use(rateLimit("chat/regenerateTitle"))
    .output(v.object({ success: v.boolean() }))
    .action(async ({ args: { threadId }, ctx: context }) => {
        const { userId } = context.user;

        const gateResult = await context.runQuery(internal.chat.functions.gateThreadAction, { level: "admin", threadId, userId });

        throwUnlessGranted(gateResult.outcome, "Admin access denied to this thread");

        if (gateResult.hostRun) {
            throw new LunoraError("CONFLICT", "This thread runs on a paired computer, so its title is not generated in the cloud.");
        }

        const thread = await context.runQuery(internal.agent.threads.getThreadInternal, {
            threadId: threadId as Id<"threads">,
        });

        if (!thread || thread.deletedAt !== undefined) {
            return throwThreadNotFound("Thread not found");
        }

        if (isThreadLocked(thread)) {
            throw new LunoraError("CONFLICT", "A locked chat keeps its title, so it cannot be regenerated.");
        }

        // The app writes it on the owner's computer and never gets here; an older one is told why nothing came.
        if (await writesTitlesLocally(context, [thread.userId, userId])) {
            throw new LunoraError("CONFLICT", "This chat's title is written by the owner's local model, in the app on their computer.");
        }

        // A regenerate already running for this thread is refused before the prompt is read: the claim is the answer. The claim is still
        // taken atomically below, so a race between two requests is decided there.
        if (await context.runQuery(internal.lib.claim_once.claimHeld, { key: threadId, scope: REGENERATE_TITLE_SCOPE })) {
            context.log.event("chat.regenerate_title", { refused: "in-flight" });

            throw new LunoraError("CONFLICT", "A title is already being generated for this chat. Try again when it finishes.");
        }

        // Refused here, where the owner can see why: a chat with no prompt to title it from schedules nothing. The job reads the prompt
        // again when it runs, from the branch the thread shows then.
        const read = await context.runQuery(internal.agent.thread_title.readTitlePrompt, { requestedBy: userId, threadId });

        if (read.outcome === "refused") {
            throw new LunoraError("CONFLICT", "This chat's title cannot be regenerated now.");
        }

        if (read.outcome === "none") {
            throw new LunoraError("CONFLICT", "This chat has no user prompt to title it from.");
        }

        // One regenerate in flight per thread, so two requests never pay for two model calls. The claim is fenced by its time, so the
        // job releases only its own claim.
        const claimedAt = await context.runMutation(internal.lib.claim_once.claimKeyFenced, {
            key: threadId,
            scope: REGENERATE_TITLE_SCOPE,
            ttlMs: REGENERATE_TITLE_CLAIM_TTL_MS,
            userId,
        });

        // A request made while one runs is refused, not reported as scheduled, so the owner asks again once it has finished.
        if (claimedAt === null) {
            context.log.event("chat.regenerate_title", { refused: "in-flight" });

            throw new LunoraError("CONFLICT", "A title is already being generated for this chat. Try again when it finishes.");
        }

        try {
            await context.scheduler.runAfter(0, internal.chat.functions.regenerateTitleChat, {
                claimedAt,
                // The title the owner saw when asking, as a digest so a stored title of any length travels as a short argument: a rename
                // made while the model works is kept.
                expectedTitleDigest: await sha256Hex(thread.title ?? ""),
                threadId,
                userId,
            });
        } catch (error) {
            // The job did not start, so nothing will release the claim: give it back for the next request. A release that keeps failing
            // is retried a few times; if it still fails the claim lapses after its short TTL, and the scheduling error is what is reported.
            await releaseRegenerateClaim(context, threadId, claimedAt);

            throw error;
        }

        context.log.event("chat.regenerate_title", { scheduled: true });

        return { success: true };
    });

/**
 * Thread categories for auto-categorization.
 * The AI assigns one of these based on the user's initial prompt.
 */
const THREAD_CATEGORIES = ["coding", "writing", "research", "analysis", "brainstorming", "math", "learning", "business", "creative", "general"] as const;

/**
 * Whether a background model call for this thread must not be dispatched now: the thread is gone, locked or deleted. It reads the
 * thread again, so a lock committed during the job's setup is seen. The call itself is not covered: the agent's request runs after this.
 */
export const refusedBeforeDispatch = async (context: ActionContext, threadId: string): Promise<boolean> => {
    const thread = await context.runQuery(internal.agent.threads.getThreadInternal, { threadId: threadId as Id<"threads"> });

    return !thread || isThreadLocked(thread) || thread.deletedAt !== undefined;
};

/** The claim that lets one category job per prompt call the model (`lib/claim-once.ts`). */
export const CATEGORY_CLAIM_SCOPE = "thread-category";

/** A day: keeps the answer for every resend of the prompt's send; a thread with its category set is skipped before the claim anyway. */
const CATEGORY_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * How long a delivery holds the claim before it has an answer: well past a model call. After it, a later delivery takes
 * the claim over and calls the model, so a delivery that died never strands the category. An answered claim is never
 * taken over. Shorter than the scheduler's retry window, so a retried in-flight delivery reaches the takeover.
 */
export const CATEGORY_LEASE_MS = 5 * 60 * 1000;

/**
 * Takes the prompt's category claim, or says why not: `answered` when an earlier delivery's call answered (the category
 * is kept on the claim, `recordCategoryAnswer`), so this delivery writes it without a call; `in-flight` while an earlier
 * delivery holds the claim within its lease with no answer yet. An unanswered claim past its lease is taken over.
 */
export const admitCategoryRun = internalMutation
    .input({ key: v.string().max(MAX_LENGTH.short), userId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.union(
            v.object({ claimedAt: v.number(), outcome: v.literal("admitted") }),
            v.object({ category: v.string(), claimedAt: v.number(), outcome: v.literal("answered") }),
            v.object({ outcome: v.literal("in-flight") }),
        ),
    )
    .mutation(async ({ args: { key, userId }, ctx }) => {
        const existing = await claimRow(ctx, CATEGORY_CLAIM_SCOPE, key);

        if (existing) {
            if (existing.result !== undefined) {
                return {
                    category: (JSON.parse(existing.result) as { category: string }).category,
                    claimedAt: existing.claimedAt,
                    outcome: "answered" as const,
                };
            }

            if (ctx.now - existing.claimedAt < CATEGORY_LEASE_MS) {
                return { outcome: "in-flight" as const };
            }

            // Abandoned before an answer: its delivery died or stopped. Taken over; its late record finds the claim moved.
            await ctx.db.delete("idempotencyClaims", existing._id);
        }

        const claimedAt = await claimFence(ctx, CATEGORY_CLAIM_SCOPE, key, { ttlMs: CATEGORY_CLAIM_TTL_MS, userId });

        return claimedAt === null ? { outcome: "in-flight" as const } : { claimedAt, outcome: "admitted" as const };
    });

/** Keeps the model's category on the prompt's claim, so a delivery after a failed write writes it without a second call. `false` when the claim moved. */
export const recordCategoryAnswer = internalMutation
    .input({ category: v.string().max(MAX_LENGTH.short), claimedAt: v.number(), key: v.string().max(MAX_LENGTH.short) })
    .output(v.boolean())
    .mutation(
        async ({ args: { category, claimedAt, key }, ctx }) => await recordClaimResult(ctx, CATEGORY_CLAIM_SCOPE, key, claimedAt, JSON.stringify({ category })),
    );

/** A thread that may not be categorised now: gone, locked or deleted. */
const categoryRefused = (thread: (Parameters<typeof isThreadLocked>[0] & { deletedAt?: number }) | null): boolean =>
    !thread || isThreadLocked(thread) || thread.deletedAt !== undefined;

/**
 * Writes a category in one transaction with everything that may forbid it: the thread exists, is not locked or deleted and
 * has no category yet, and the delivery's claim still holds the key (`claimedAt`). A lock or a delete during the model call,
 * or a takeover of a delivery that outlasted its lease, writes nothing. Not `updateThread`, whose other callers keep their rules.
 */
export const writeThreadCategory = internalMutation
    .input({ category: v.string().max(MAX_LENGTH.short), claimedAt: v.number(), key: v.string().max(MAX_LENGTH.short), threadId: v.id("threads") })
    .output(v.union(v.literal("written"), v.literal("refused"), v.literal("moved")))
    .mutation(async ({ args: { category, claimedAt, key, threadId }, ctx }) => {
        const thread = await ctx.db.get("threads", threadId);

        if (categoryRefused(thread) || thread?.category) {
            return "refused" as const;
        }

        const claim = await claimRow(ctx, CATEGORY_CLAIM_SCOPE, key);

        if (claim?.claimedAt !== claimedAt) {
            return "moved" as const;
        }

        await patchThread(ctx.db, threadId, { category });

        return "written" as const;
    });

/**
 * Sets a new chat's category from its first prompt. One paid call per prompt, under the prompt's `thread-category`
 * claim: a recorded answer is written before any model is resolved, so it lands whatever the model filters say by then;
 * a delivery that finds another's unanswered claim within its lease fails, and the scheduler's retry comes back to it
 * (finding the category written, the answer recorded, or the lease over and the claim to take over).
 */
export const createCategoryChat = internalAction
    .input({
        /** The space the send came from, for a chat with none of its own (see `createTitleChat`). */
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        prompt: v.string(),
        /** The prompt the category is generated from: the claim's key, so a resend's second job never calls the model again. */
        promptId: v.optional(v.string().max(MAX_LENGTH.id)),
        threadId: v.string(),
    })
    .action(async ({ args: arguments_, ctx: context }) => {
        const threadId = arguments_.threadId as Id<"threads">;
        const readThread = async () => await context.runQuery(internal.agent.threads.getThreadInternal, { threadId });
        // Fenced, and checked against a lock or delete in the same transaction (`writeThreadCategory`).
        const writeCategory = async (category: string, claimedAt: number): Promise<"moved" | "refused" | "written"> =>
            await context.runMutation(internal.chat.functions.writeThreadCategory, { category, claimedAt, key: claimKey, threadId });
        const claimKey = `${arguments_.threadId}:${arguments_.promptId ?? "thread"}`;
        // As in `createTitleChat`: a thread that is gone is skipped, not retried.
        const threadData = await readThread();

        if (!threadData) {
            console.warn(`[createCategoryChat] thread ${arguments_.threadId} not found; skipping`);

            return;
        }

        // Don't re-categorize if already set; nothing is written into a locked or deleted chat.
        if (categoryRefused(threadData) || threadData.category) {
            return;
        }

        const admission = await context.runMutation(internal.chat.functions.admitCategoryRun, { key: claimKey, userId: threadData.userId });

        if (admission.outcome === "answered") {
            // An earlier delivery's answer: written with no model, whatever the filters allow by now.
            const written = await writeCategory(admission.category, admission.claimedAt);

            context.log.event("chat.thread_category", { category: admission.category, resumed: true, written });

            return;
        }

        if (admission.outcome === "in-flight") {
            // Not done: failed, so the scheduler's retry comes back once the other delivery answered, or its lease is over.
            throw new LunoraError("CONFLICT", "This chat's category is being generated by another delivery.");
        }

        const { claimedAt } = admission;
        // Until the model answers, a failure gives the claim back: nothing was paid for, and a later delivery may call.
        const release = async (): Promise<void> => {
            await context
                .runMutation(internal.lib.claim_once.releaseKey, { claimedAt, key: claimKey, scope: CATEGORY_CLAIM_SCOPE })
                .catch((releaseError: unknown) => {
                    console.error("[createCategoryChat] Could not release the category claim:", releaseError);
                });
        };
        let answer: { category: string; inputTokens: number | undefined; model: string; outputTokens: number | undefined } | undefined;

        try {
            // As for the title: the user's model filters decide the model, and a thread stays uncategorised when they allow none.
            const background = await resolveBackgroundModel(
                context,
                threadData.userId,
                DEFAULT_TITLE_GENERATION_MODEL,
                spaceOfThread(threadData, arguments_.organizationId),
            );

            if (!background) {
                context.log.event("chat.thread_category", { skipped: "no-allowed-model" });
                await release();

                return;
            }

            const { billedUserId, model, modelFilterRules } = background;
            const agent = await getAgent(model, { gateway: gatewayFetch(context), modelFilterRules, userId: billedUserId });

            setRunOrganizationId(context, arguments_.organizationId);

            const { thread } = await agent.continueThread(context, { threadId: arguments_.threadId });

            // Read again right before the call: the lock checked above ran before the model setup.
            if (categoryRefused(await readThread())) {
                context.log.event("chat.thread_category", { skipped: "refused-before-dispatch" });
                await release();

                return;
            }

            const categoryList = THREAD_CATEGORIES.join(", ");
            const textResult = await thread.generateText(
                {
                    prompt: `Classify this user message into exactly ONE category. Reply with ONLY the category name, nothing else.\n\nCategories: ${categoryList}\n\nUser message: "${arguments_.prompt}"\n\nCategory:`,
                },
                {
                    storageOptions: {
                        saveMessages: "none",
                    },
                },
            );
            const rawCategory = textResult.text.trim().toLowerCase();

            answer = {
                category: (THREAD_CATEGORIES as ReadonlyArray<string>).includes(rawCategory) ? rawCategory : "general",
                inputTokens: textResult.usage.inputTokens,
                model,
                outputTokens: textResult.usage.outputTokens,
            };
        } catch (error) {
            await release();

            throw error;
        }

        // Kept before the write, so a failed write is retried from it with no second call. A record that threw (transient)
        // leaves the claim unanswered: the write below still lands, and if it fails too, the lease lets a later delivery redo it.
        const recorded = await context
            .runMutation(internal.chat.functions.recordCategoryAnswer, { category: answer.category, claimedAt, key: claimKey })
            .catch((error: unknown) => {
                console.error("[createCategoryChat] Could not keep the category answer:", error);

                return undefined;
            });

        // The claim moved: this delivery outlasted its lease and another took over. Its answer, not this one, is the chat's.
        if (recorded === false) {
            context.log.event("chat.thread_category", { skipped: "claim-moved" });

            return;
        }

        const written = await writeCategory(answer.category, claimedAt);

        context.log.event("chat.thread_category", {
            category: answer.category,
            ...(recorded === undefined && { unrecorded: true }),
            inputTokens: answer.inputTokens,
            model: answer.model,
            outputTokens: answer.outputTokens,
            written,
        });
    });

export const createSummarizeChat = internalAction
    .input({
        /** The caller's active organization, read from their session by the scheduler of this job: the space of a chat with none of its own. */
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        /** Whether the session's organization could not be confirmed: a thread with no organization of its own is then read without idle notes. */
        sessionOrganizationUnknown: v.optional(v.boolean()),
        threadId: v.string(),
        userId: v.string(),
    })
    .action(async ({ args: arguments_, ctx: context }) => {
        const threadData = await context.runQuery(internal.agent.threads.getThreadInternal, {
            threadId: arguments_.threadId as Id<"threads">,
        });

        // A locked chat is not summarised: that would write its content into the thread row.
        if (threadData && isThreadLocked(threadData)) {
            return;
        }

        // Use provided userId, or fallback to thread.userId if available
        const userId = arguments_.userId || threadData?.userId;

        if (!userId) {
            throwBadRequest("userId is required for createSummarizeChat");
        }

        // The thread's messages are the OWNER's: a collaborator who asked for the summary does not widen the models they go to.
        const background = await resolveBackgroundModel(context, threadData?.userId ?? userId, DEFAULT_SUMMARIZATION_MODEL, {
            ...(threadData ? spaceOfThread(threadData, arguments_.organizationId, arguments_.sessionOrganizationUnknown) : spaceOfSession(arguments_)),
            planUserId: userId,
        });

        // The owner's model filters allow no background model: the thread is left unsummarised.
        if (!background) {
            return;
        }

        const { billedUserId, model, modelFilterRules } = background;
        const agent = await getAgent(model, { gateway: gatewayFetch(context), modelFilterRules, userId: billedUserId });

        // The idle notes the thread's context holds are read in this space when the thread has none of its own.
        setRunOrganizationId(context, arguments_.organizationId);
        setRunSessionOrganizationUnknown(context, arguments_.sessionOrganizationUnknown);

        const { thread } = await agent.continueThread(context, {
            threadId: arguments_.threadId as Id<"threads">,
        });

        const messageDocs = await agent.fetchContextMessages(context, {
            contextOptions: {},
            threadId: thread.threadId,
            userId,
        });

        // Read again right before the call: the messages were read after the lock check at entry. Nothing below awaits before the call.
        if (await refusedBeforeDispatch(context, arguments_.threadId)) {
            context.log.event("chat.thread_summary", { skipped: "refused-before-dispatch" });

            return;
        }

        // Limit messages for summarization to avoid memory issues
        // Take the last 50 messages (or fewer if the conversation is shorter)
        const maxMessagesForSummary = 50;
        const messagesToSummarize = messageDocs.slice(-maxMessagesForSummary);

        // Extract only essential content to reduce payload size
        // Filter out messages without content (e.g., pending or failed messages)
        const conversationText = messagesToSummarize
            .filter((m) => m.message !== undefined)
            .map((m) => {
                const message = m.message!;
                const { role } = message;
                const content = Array.isArray(message.content)
                    ? message.content
                          .filter((c: any) => c.type === "text")
                          .map((c: any) => c.text)
                          .join(" ")
                    : String(message.content);
                // Truncate very long individual messages
                const truncatedContent = content.length > 1000 ? `${content.slice(0, 1000)}...` : content;

                return `${role}: ${truncatedContent}`;
            })
            .join("\n");

        const textResult = await thread.generateText(
            {
                prompt: `Summarize the key points of the following conversation in a single, concise sentence:\n\n${conversationText}`,
            },
            {
                storageOptions: {
                    saveMessages: "none",
                },
            },
        );

        // The summary is read by everyone who opens the chat: a placeholder the model echoed from a shared chat reads as the label.
        await thread.updateMetadata({ summary: viewText(textResult.text) });

        context.log.event("chat.thread_summary", { inputTokens: textResult.usage.inputTokens, model, outputTokens: textResult.usage.outputTokens });
    });

/**
 * Public action to manually generate a thread summary.
 * Only works for text models - image, video, and speech-to-text models are not supported.
 */
export const generateSummary = authAction
    .use(rateLimit("chat/update"))
    .input({
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.object({ success: v.boolean() }))
    .action(async ({ args: { threadId, unlockProof }, ctx: context }) => {
        const { userId } = context.user;

        // The summary is WRITTEN onto the thread, so reading is not enough. Checked
        // before the thread is read, so a stranger learns nothing about it.
        const gateResult = await context.runQuery(internal.chat.functions.gateThreadAction, { level: "write", threadId, unlockProof, userId });

        throwUnlessGranted(gateResult.outcome);

        // A host-run thread's messages stay on the paired computer: they must not reach a cloud summary model.
        if (gateResult.hostRun) {
            throw new LunoraError("CONFLICT", "This thread runs on a paired computer, so it has no summary.");
        }

        // Get thread data to check the model
        const thread = await context.runQuery(internal.agent.threads.getThreadInternal, {
            threadId: threadId as Id<"threads">,
        });

        if (!thread) {
            return throwThreadNotFound("Thread not found");
        }

        // Get the model mode from the thread's model
        const threadModel = thread.model;

        if (threadModel) {
            const modelDefinition = MODEL_LOOKUP.get(threadModel);
            const modelMode = modelDefinition?.mode || "text";

            // Only allow summarization for text models
            if (modelMode !== "text") {
                throw new LunoraError("BAD_REQUEST", "Summary generation is only available for text models. Image, video, and audio models are not supported.");
            }
        }

        // Schedule the summarization, in the space of the caller's own session.
        const sessionOrganization = await readSessionOrganization(context, userId);

        await context.scheduler.runAfter(0, internal.chat.functions.createSummarizeChat, {
            ...sessionOrganizationArgs(sessionOrganization),
            threadId,
            userId,
        });

        context.log.event("chat.generate_summary", { scheduled: true });

        return { success: true };
    });

export const createThreadRelationship = internalMutation
    .input({
        branchPoint: v.optional(v.number()),
        branchType: v.optional(v.union(v.literal("branch"), v.literal("continuation"), v.literal("comparison"), v.literal("side"))),
        parentThreadId: v.string(),
        threadId: v.string(),
    })
    .mutation(async ({ args: arguments_, ctx: context }) => {
        await context.runMutation(internal.agent.threads.createThreadRelationship, {
            branchPoint: arguments_.branchPoint,
            branchType: arguments_.branchType,
            parentThreadId: arguments_.parentThreadId as Id<"threads">,
            threadId: arguments_.threadId as Id<"threads">,
        });
    });

/**
 * Public auth mutation — called from the browser during comparison thread creation. It writes comparison links only: a
 * branch or side chat link is the server's own record that it copied a chat's rows (`branchThread`, `side-chat.ts`), which
 * the past-chat search trusts (`past-chats.ts#COPY_LINKS`). A request that names no type is stored as a comparison too: the
 * internal mutation would store it as a branch.
 */
export const createThreadRelationshipPublic = authMutation
    .use(rateLimit("chat/create"))
    .input({
        branchPoint: v.optional(v.number()),
        branchType: v.optional(v.literal("comparison")),
        parentThreadId: v.id("threads"),
        threadId: v.id("threads"),
    })
    .mutation(async ({ args, ctx: context }) => {
        // Both ends must be the caller's: readers (`getChildThreads`) follow a relationship into the OTHER thread, so a
        // link to a stranger's thread would be a read grant on it.
        await Promise.all([
            requireOwnedThread(context, args.parentThreadId, context.user.userId),
            requireOwnedThread(context, args.threadId, context.user.userId),
        ]);

        await context.runMutation(internal.chat.functions.createThreadRelationship, {
            branchPoint: args.branchPoint,
            branchType: "comparison",
            parentThreadId: args.parentThreadId,
            threadId: args.threadId,
        });

        context.log.event("chat.create_thread_relationship", {
            branchType: "comparison",
            hasBranchPoint: args.branchPoint !== undefined,
        });
    });

export const getThreadRelationship = internalQuery
    .input({
        threadId: v.string(),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .query(async ({ args: arguments_, ctx: context }) => {
        const relationship = await context.runQuery(api.agent.threads.getThreadRelationship, {
            threadId: arguments_.threadId as Id<"threads">,
            unlockProof: arguments_.unlockProof,
        });

        return relationship;
    });

// A child thread is the thread document merged with the branch metadata carried
// on the `threadRelationships` row that links it to its parent.
export const getChildThreads = authQuery
    .input({
        parentThreadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(
        v.array(
            v.object({
                ...vThreadDocumentFields,
                branchPoint: v.optional(v.number()),
                branchType: v.optional(
                    v.union(v.literal("branch"), v.literal("continuation"), v.literal("comparison"), v.literal("side"), v.literal("subagent")),
                ),
                createdAt: v.number(),
            }),
        ),
    )
    .query(async ({ args: input, ctx }) => readChildThreads(ctx, { ...input, unlockProof: input.unlockProof, userId: ctx.user.userId }));

export const deleteThreadRelationship = internalMutation
    .input({
        threadId: v.string(),
    })
    .output(v.null())
    .mutation(async ({ args: arguments_, ctx: context }) => {
        await context.runMutation(internal.agent.threads.deleteThreadRelationship, {
            threadId: arguments_.threadId as Id<"threads">,
        });

        return null;
    });

interface DeletedThread {
    _id: string;
    isPublic?: boolean;
    organizationId?: string;
    publicAccessToken?: string;
}

/** What a delete of a chat takes along beside its rows: its branch link, its entry in the audit history and its share routes. */
const endDeletedThread = async (context: MutationCtx, thread: DeletedThread, userId: string): Promise<void> => {
    await context.runMutation(internal.chat.functions.deleteThreadRelationship, { threadId: thread._id });
    await context.runMutation(internal.lib.document_history.recordHistory, {
        attribution: { action: "delete", source: "manual" },
        doc: null,
        documentId: thread._id,
        isDeleted: true,
        oldDoc: thread,
        organizationId: thread.organizationId ?? undefined,
        tableName: "threads",
        userId,
    });
    await deleteThreadShardRoutes(context, thread, thread._id);
};

/**
 * The first chat of a bulk delete, inside the call. False when it is left out: refused, before anything was written. A pass that fails later is
 * not, and nothing after it fails the call: what was written stays (a `.global()` write even when the call is rolled back), so the delete goes on
 * as a job rather than being left half done.
 */
const deleteThreadInBatch = async (context: MutationCtx, thread: DeletedThread, userId: string): Promise<boolean> => {
    const threadId = thread._id as Id<"threads">;

    // The delete first, then its link and audit: a refused delete leaves the branch link in place.
    try {
        await context.runMutation(internal.agent.threads.deleteAllForThreadIdAsync, { threadId });
    } catch (error) {
        if (error instanceof LunoraError && error.code === "CONFLICT") {
            return false;
        }

        chatLogger.error(`[deleteThreads] A delete failed and goes on as a job: ${thread._id}`, error);

        // Some of the chat may be gone, so it is going still: closed to everyone else until the job is done with it.
        if ((await context.db.get("threads", threadId)) !== null) {
            await context.db.patch("threads", threadId, { deletingAt: context.now });
        }

        await runAfterWithRetry(context.scheduler, 0, internal.agent.threads.deleteAllForThreadIdAsync, { threadId }, CLEANUP_RETRY);
    }

    try {
        await endDeletedThread(context, thread, userId);
    } catch (error) {
        chatLogger.error(`[deleteThreads] The link, history or routes of a deleted chat were not all written: ${thread._id}`, error);
    }

    return true;
};

/** One chat of a bulk delete, as a job of its own: retried until it is done, a chat that waits for a suggestion included. */
export const deleteThreadOfOwner = internalMutation
    .input({ threadId: v.id("threads"), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args: { threadId, userId }, ctx: context }) => {
        const thread = await context.db.get("threads", threadId);

        if (thread?.userId !== userId) {
            return null;
        }

        await context.runMutation(internal.agent.threads.deleteAllForThreadIdAsync, { threadId });

        // Once per chat: the same chats deleted twice at once have a job each time.
        if (thread.deletingAt === undefined) {
            await endDeletedThread(context, thread, userId);
        }

        return null;
    });

export const deleteThread = authMutation
    .use(rateLimit("chat/delete"))
    .input({
        threadId: v.id("threads"),
    })
    .output(v.object({ isDone: v.boolean() }))
    .mutation(async ({ args: { threadId }, ctx: context }) => {
        refuseImpersonation(context.user.impersonatedBy, "A chat cannot be deleted");

        const { userId } = context.user;

        // Get thread data before deletion for audit history
        const threadBeforeDelete = await context.runQuery(internal.agent.threads.getThreadInternal, { threadId: threadId as Id<"threads"> });

        // Owner only, like `softDeleteThread` / `deleteThreads`. This check was
        // missing: any signed-in caller holding a thread id could delete it.
        if (!threadBeforeDelete) {
            return throwThreadNotFound();
        }

        if (threadBeforeDelete.userId !== userId) {
            throw new LunoraError("FORBIDDEN", "Cannot delete another user's thread");
        }

        // A suggestion for this chat is being sent to a model: the delete waits for it, as a lock does (`agent/thread-lock.ts`).
        if (await context.runQuery(internal.agent.followup_suggestions.followupInFlight, { threadId })) {
            throw new LunoraError("CONFLICT", "A suggestion is being generated for this chat. Try again in a moment.");
        }

        // The delete first: a refused delete (a suggestion in flight) must leave the chat's branch link in place.
        const result = await context.runMutation(internal.agent.threads.deleteAllForThreadIdAsync, { threadId: threadId as Id<"threads"> });

        await endDeletedThread(context, threadBeforeDelete, userId);

        context.log.event("chat.delete_thread", { isDone: result.isDone });

        return result;
    });

export const deleteThreads = authMutation
    .use(rateLimit("chat/delete"))
    .input({
        threadIds: v.array(v.string().max(MAX_LENGTH.id)),
    })
    .output(
        v.object({
            deletedCount: v.number(),
            /** The chats that are deleted or on their way out: a device drops its copies of exactly these. */
            deletedIds: v.array(v.string()),
            success: v.boolean(),
        }),
    )
    .mutation(async ({ args, ctx: context }) => {
        refuseImpersonation(context.user.impersonatedBy, "Chats cannot be deleted");

        // Each chat once: of two passes over one chat in this transaction, a failed one would take back the start of the other's delete.
        const threadIds = [...new Set(args.threadIds)];

        if (threadIds.length === 0) {
            return { deletedCount: 0, deletedIds: [], success: true };
        }

        const { userId } = context.user;

        // Parallelize thread fetches to avoid N+1 sequential queries
        const threads = await Promise.all(
            threadIds.map((threadId) =>
                context.runQuery(internal.agent.threads.getThreadInternal, {
                    threadId: threadId as Id<"threads">,
                }),
            ),
        );

        // One chat is deleted here and the rest get a job each: a shared, public chat alone takes half of the 50 `.global()` statements a call has.
        const deletedIds: string[] = [];

        for (const thread of threads) {
            // A suggestion for this chat is being sent to a model: the chat is left out of this batch, as a single delete waits for it
            // (`deleteThread`). The rest of the batch is deleted and the count says so.
            if (thread?.userId !== userId || (await context.runQuery(internal.agent.followup_suggestions.followupInFlight, { threadId: thread._id }))) {
                continue;
            }

            if (deletedIds.length > 0) {
                await runAfterWithRetry(context.scheduler, 0, internal.chat.functions.deleteThreadOfOwner, { threadId: thread._id, userId }, CLEANUP_RETRY);
                deletedIds.push(thread._id);
            } else if (await deleteThreadInBatch(context, thread, userId)) {
                deletedIds.push(thread._id);
            }
        }

        context.log.event("chat.delete_threads", { deletedCount: deletedIds.length, requested: threadIds.length });

        return { deletedCount: deletedIds.length, deletedIds, success: true };
    });

export const getAllThreadRelationships = authQuery.input({}).query(async ({ ctx: context }) => {
    const { userId } = context.user;

    // Fetch user threads and all relationships in parallel (only 2 component calls)
    // This is more efficient than making individual queries per thread
    const [userThreads, allRelationships] = await Promise.all([
        context.runQuery(api.agent.threads.listThreadsByUserId, {
            paginationOpts: { cursor: null, numItems: 100 },
            userId,
        }),
        context.runQuery(internal.agent.threads.listAllThreadRelationships, { userId }),
    ]);

    if (!userThreads.page || userThreads.page.length === 0) {
        return [];
    }

    // Filter relationships to only those relevant to user's threads
    const userThreadIds = new Set(userThreads.page.map((t) => t._id));

    return allRelationships.filter((relation) => userThreadIds.has(relation.threadId) || userThreadIds.has(relation.parentThreadId));
});

/**
 * Validate that a thread exists and the current user (if authenticated) has access to it.
 * This is a public query that can be called without authentication, but will check
 * access permissions if a user is authenticated. Handles race conditions during
 * authentication initialization.
 * @param args.threadId The ID of the thread to validate
 * @returns True if the thread exists and is accessible, false otherwise
 */
export const validateThreadExists = optionalAuthQuery
    .input({
        threadId: v.id("threads"),
    })
    .output(v.boolean())
    .query(async ({ args: { threadId }, ctx: context }) => {
        try {
            const thread = await context.runQuery(api.agent.threads.getThread, {
                threadId: threadId as Id<"threads">,
            });

            if (thread === null) {
                return false;
            }

            const { user } = context;

            // Fast path: public threads are accessible to everyone
            if (thread.isPublic === true) {
                return true;
            }

            // Fast path: legacy/anonymous threads without owner
            if (!thread.userId) {
                return true;
            }

            if (user) {
                if (thread.userId === user.userId) {
                    return true;
                }

                const access = await context.runQuery(internal.agent.sharing.getThreadAccess, {
                    threadId: threadId as Id<"threads">,
                    userId: user.userId,
                });

                return !!(access && access.permission);
            }

            return false;
        } catch {
            // Every failed check returns false, so access fails closed on any throw.
            return false;
        }
    });

export const pinThread = authMutation
    .use(rateLimit("chat/update"))
    .input({
        threadId: v.id("threads"),
    })
    .output(v.object({ success: v.boolean() }))
    .mutation(async ({ args: { threadId }, ctx: context }) => {
        const { userId } = context.user;
        const thread = await context.runQuery(internal.agent.threads.getThreadInternal, {
            threadId: threadId as Id<"threads">,
        });

        if (!thread) {
            return throwThreadNotFound();
        }

        if (thread.userId && thread.userId !== userId) {
            return throwForbidden("Cannot pin thread for another user");
        }

        await context.runMutation(internal.agent.threads.pinThread, {
            threadId: threadId as Id<"threads">,
        });

        context.log.event("chat.pin_thread", { pinned: true });

        return { success: true };
    });

export const unpinThread = authMutation
    .use(rateLimit("chat/update"))
    .input({
        threadId: v.id("threads"),
    })
    .output(v.object({ success: v.boolean() }))
    .mutation(async ({ args: { threadId }, ctx: context }) => {
        const { userId } = context.user;
        const thread = await context.runQuery(internal.agent.threads.getThreadInternal, {
            threadId: threadId as Id<"threads">,
        });

        if (!thread) {
            return throwThreadNotFound();
        }

        if (thread.userId && thread.userId !== userId) {
            return throwForbidden("Cannot unpin thread for another user");
        }

        await context.runMutation(internal.agent.threads.unpinThread, {
            threadId: threadId as Id<"threads">,
        });

        context.log.event("chat.unpin_thread", { pinned: false });

        return { success: true };
    });

/**
 * Unpins a selection in one call, so a batch counts once against the person's `chat/update` allowance. A chat that is not
 * theirs, is gone, or fails to write is returned in `failedThreadIds`; the others are still unpinned.
 */
export const unpinThreads = authMutation
    .use(rateLimit("chat/update"))
    .input({
        // The two pinned reads behind the thread list return 100 chats each.
        threadIds: v.array(v.id("threads")).max(200),
    })
    .output(v.object({ failedThreadIds: v.array(v.string()) }))
    .mutation(async ({ args: { threadIds }, ctx: context }) => {
        const { userId } = context.user;

        const results = await Promise.allSettled(
            threadIds.map(async (threadId) => {
                const thread = await context.runQuery(internal.agent.threads.getThreadInternal, { threadId });

                if (!thread || (thread.userId && thread.userId !== userId)) {
                    return false;
                }

                await context.runMutation(internal.agent.threads.unpinThread, { threadId });

                return true;
            }),
        );
        const failedThreadIds: string[] = threadIds.filter((_, index) => {
            const result = results[index]!;

            return result.status === "rejected" || !result.value;
        });

        context.log.event("chat.unpin_threads", { count: threadIds.length - failedThreadIds.length });

        return { failedThreadIds };
    });

export const getPinnedThreads = authQuery
    .input({})
    .output(v.array(vThreadDoc))
    .query(async ({ ctx: context }) => {
        const { userId } = context.user;

        const pinned = await context.runQuery(api.agent.threads.listPinnedThreads, {
            userId,
        });

        return pinned.map((row) => threadRowForList(row));
    });

export const updateThreadOrder = authMutation
    .use(rateLimit("chat/update"))
    .input({
        threadOrders: v.array(v.object({ order: v.number(), threadId: v.string().max(MAX_LENGTH.id) })),
    })
    .output(v.object({ success: v.boolean() }))
    .mutation(async ({ args: { threadOrders }, ctx: context }) => {
        const { userId } = context.user;

        const threadVerificationPromises = threadOrders.map(({ threadId }) =>
            context.runQuery(internal.agent.threads.getThreadInternal, { threadId: threadId as Id<"threads"> }),
        );
        const threads = await Promise.all(threadVerificationPromises);

        const updatePromises = threadOrders
            .map(({ order, threadId }, index) => {
                const thread = threads[index];

                if (thread && thread.userId === userId) {
                    return context.runMutation(internal.agent.threads.updateThreadOrder, {
                        order,
                        threadId: threadId as Id<"threads">,
                    });
                }

                return null;
            })
            .filter((promise): promise is Promise<any> => promise !== null);

        await Promise.all(updatePromises);

        context.log.event("chat.update_thread_order", { requested: threadOrders.length });

        return { success: true };
    });

export const getThreadOrders = authQuery
    .input({})
    .output(v.array(vThreadDoc))
    .query(async ({ ctx: context }) => {
        const { userId } = context.user;

        try {
            const threadsWithOrder = await context.runQuery(api.agent.threads.listThreadOrders, {
                userId,
            });

            return threadsWithOrder;
        } catch (error) {
            chatLogger.error("Error in getThreadOrders:", error);

            return [];
        }
    });

export const updateThreadVisibility = authMutation
    .use(rateLimit("chat/update"))
    .input({
        isPublic: v.optional(v.boolean()),
        threadId: v.id("threads"),
    })
    .output(v.object({ success: v.boolean() }))
    .mutation(async ({ args: { isPublic, threadId }, ctx: context }) => {
        const { userId } = context.user;
        const thread = await context.runQuery(internal.agent.threads.getThreadInternal, {
            threadId: threadId as Id<"threads">,
        });

        if (!thread) {
            return throwThreadNotFound();
        }

        if (thread.userId !== userId) {
            throw new LunoraError("FORBIDDEN", "Cannot update visibility for another user's thread");
        }

        // A locked chat is never public: the public read would bypass its passcode.
        if (isPublic === true && isThreadLocked(thread)) {
            throwThreadLocked();
        }

        // A coding-agent thread holds commands and targets only its owner reads (the twin of `chat_sharing.toggleThreadVisibility`).
        if (isPublic === true) {
            refuseHostThread(thread, "made public");
        }

        // The share token is minted here, as `chat_sharing.toggleThreadVisibility`
        // does. It used to be caller-chosen: guessable, or equal to another
        // thread's token so `getPublicThread`'s `.first()` could shadow that share.
        await context.runMutation(internal.agent.threads.updateThreadVisibility, {
            actorId: userId,
            isPublic,
            publicAccessToken: isPublic ? crypto.randomUUID() : undefined,
            threadId: threadId as Id<"threads">,
            // The sharing history says an administrator acted for the person, never which one.
            viaAdmin: viaAdminOf(context.user),
        });

        context.log.event("chat.update_thread_visibility", { isPublic: isPublic === true });

        return { success: true };
    });

/** A search result: a thread, and the pull request or issue it is linked to when the query named it. */
const vSearchedThread = v.object({
    ...vThreadDocumentFields,
    linkedIssue: v.optional(v.string()),
    linkedPullRequest: v.optional(v.object({ number: v.number(), repository: v.string() })),
});

type SearchPage = PaginationResult<ThreadDoc & { linkedIssue?: string; linkedPullRequest?: { number: number; repository: string } }>;

export const searchThreads = liteAuthQuery
    .input({
        excludeTemporary: v.optional(v.boolean()),
        /** List the threads linked to a pull request or issue the query names first (the sidebar's search). Off for a picker that wants title matches. */
        includeLinkedPullRequests: v.optional(v.boolean()),
        organizationId: v.optional(v.union(v.string().max(MAX_LENGTH.id), v.null())),
        paginationOpts: v.object({
            cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()),
            endCursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())),
            id: v.optional(v.number()),
            numItems: v.number(),
        }),
        searchQuery: v.string().max(MAX_LENGTH.long),
    })
    .output(paginatedOf(vSearchedThread))
    .query(async ({ args, ctx: context }): Promise<SearchPage> => {
        const { excludeTemporary = true, includeLinkedPullRequests = false, organizationId, paginationOpts, searchQuery } = args;
        const { userId } = context.user;

        try {
            // Empty search: fall back to regular thread list
            if (!searchQuery.trim()) {
                return (await context.runQuery(internal.chat.functions.getThreadsWithTemporaryFilter, {
                    excludeTemporary,
                    organizationId,
                    paginationOpts,
                    userId,
                })) as PaginationResult<ThreadDoc>;
            }

            // Only quotation marks so far: they ask for nothing yet, and an empty needle would be in every title.
            if (withoutQuotes(searchQuery) === "") {
                return { continueCursor: null, isDone: true, page: [] };
            }

            // A query that names a pull request or an issue (`4127`, `owner/repo#12`, `ENG-12`, its link) lists the threads linked to it
            // first, on the first page; no later page lists them again.
            const linked = includeLinkedPullRequests ? await threadsLinkedToReference(context, userId, searchQuery, organizationId) : [];
            const linkedIds = new Set<string>(linked.map(({ thread }) => thread._id));
            const withLinked = (page: ThreadDoc[]) => [
                ...(paginationOpts.cursor === null
                    ? linked.map((match) => {
                          return {
                              ...publicThread(match.thread),
                              ...("issue" in match
                                  ? { linkedIssue: match.issue }
                                  : { linkedPullRequest: { number: match.number, repository: match.repository } }),
                          };
                      })
                    : []),
                ...page.filter((thread) => !linkedIds.has(thread._id)),
            ];

            // Short queries (<3 chars) can't use search indexes — fall back to list+filter. Two Chinese, Japanese or Korean
            // characters are one whole index term, not a fragment, so they search the index: the fallback reads only the newest 50.
            if (searchQuery.trim().length < 3 && !hasCjkPair(searchQuery)) {
                const allThreads = await context.runQuery(api.agent.threads.listThreadsByUserId, {
                    excludeTemporary,
                    organizationId,
                    paginationOpts: { cursor: null, numItems: 50 },
                    userId,
                });

                const query = withoutQuotes(searchQuery).toLowerCase();
                // A locked chat is never matched: its title and summary are its content.
                const matching = allThreads.page.filter((thread) => {
                    if (isThreadLocked(thread)) {
                        return false;
                    }

                    const titleMatch = thread.title?.toLowerCase().includes(query);
                    const summaryMatch = thread.summary?.toLowerCase().includes(query);

                    return titleMatch || summaryMatch;
                });
                const filteredThreads = ownChatsFirst(matching, isChildRunThread);

                const startIndex = paginationOpts.cursor ? filteredThreads.findIndex((t) => t._id === paginationOpts.cursor) + 1 : 0;
                const endIndex = Math.min(startIndex + paginationOpts.numItems, filteredThreads.length);

                return {
                    continueCursor: filteredThreads[endIndex - 1]?._id ?? null,
                    isDone: endIndex >= filteredThreads.length,
                    page: withLinked(filteredThreads.slice(startIndex, endIndex)),
                };
            }

            // Use search indexes. The organization and temporary rules are the scan's, applied by the query after the index match.
            // Locked chats are dropped here, after the index match: a result is never shown for one.
            const searchMatches = await context.runQuery(api.agent.threads.searchThreadsByTitleAndSummary, {
                excludeTemporary,
                limit: paginationOpts.numItems * 2,
                organizationId,
                query: searchQuery,
                userId,
            });
            const searchResults = searchMatches.filter((thread) => !isThreadLocked(thread));

            // Apply cursor-based pagination over results
            const startIndex = paginationOpts.cursor ? searchResults.findIndex((t) => t._id === paginationOpts.cursor) + 1 : 0;
            const endIndex = Math.min(startIndex + paginationOpts.numItems, searchResults.length);
            const page = searchResults.slice(startIndex, endIndex);

            return {
                continueCursor: page[page.length - 1]?._id ?? null,
                isDone: endIndex >= searchResults.length,
                page: withLinked(page),
            };
        } catch (error: any) {
            if (error.message?.includes("does not export")) {
                chatLogger.error("Component API not available yet - component needs rebuild");

                return { continueCursor: "", isDone: true, page: [] };
            }

            throw error;
        }
    });

const SEARCH_WINDOW = 100;
const SEARCH_WINDOW_MAX = 400;

export const searchMessages = authQuery
    .input({
        paginationOpts: v.object({
            cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()),
            endCursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())),
            id: v.optional(v.number()),
            numItems: v.number(),
        }),
        searchQuery: v.string().max(MAX_LENGTH.long),
    })
    .output(paginatedOf(v.object({ ...vThreadDocumentFields, relevantMessages: v.optional(v.array(vMessageDoc)) })))
    .query(async ({ args: { paginationOpts, searchQuery }, ctx: context }): Promise<PaginationResult<ThreadDoc & { relevantMessages?: MessageDoc[] }>> => {
        const { userId } = context.user;

        if (!searchQuery.trim()) {
            return {
                continueCursor: "",
                isDone: true,
                page: [],
            };
        }

        const text = searchQuery.trim();

        const phrases = phraseTermsOf(searchQuery);

        // The index returns its best `limit` hits before the branch filter runs, so inactive replies
        // can fill the window and hide a displayable hit behind them. Widen the window while hits
        // were dropped and the page is not yet full.
        const collect = async (limit: number) => {
            const { filled, messages: indexHits } = await context.runQuery(internal.agent.messages.textSearch, {
                limit,
                searchAllMessagesForUserId: userId,
                text,
            });

            // The index finds the words anywhere in a message; a quoted phrase wants them together.
            const searchResults = indexHits.filter((message) => matchesPhrases(message.text, phrases));
            const threadIds = [...new Set(searchResults.map((message) => message.threadId))];

            // Batch fetch all threads in parallel to avoid N+1 queries
            const threadPromises = threadIds.map(
                (threadId) => context.runQuery(internal.agent.threads.getThreadInternal, { threadId: threadId as Id<"threads"> }).catch(() => null), // Return null for threads that don't exist or can't be accessed
            );
            const threads = await Promise.all(threadPromises);

            // A locked thread's messages are never returned here, with or without a proof;
            // a trashed one has no page to open.
            const isSearchable = (thread: (typeof threads)[number] | undefined): thread is NonNullable<(typeof threads)[number]> =>
                Boolean(thread && thread.userId === userId && !thread.deleted && !isThreadLocked(thread));

            // A branched thread displays only its active path, so a hit in an inactive reply
            // is not one the reader can open: it would jump to a sibling at the same `order`.
            // Only the stretch of the path between the leaf and the oldest hit is walked.
            const activePaths = await Promise.all(
                threadIds.map(async (threadId, i) => {
                    const thread = threads[i];

                    if (!isSearchable(thread) || !thread.activeLeafMessageId) {
                        return undefined;
                    }

                    return await candidatesOnActivePath(
                        context,
                        threadId as Id<"threads">,
                        thread.activeLeafMessageId,
                        searchResults.filter((message) => message.threadId === threadId),
                        // A hit further up than the walk reaches is shown: leaving it out would hide a chat's older turns from the search.
                        { beyond: "on" },
                    );
                }),
            );

            const found: (ThreadDoc & {
                relevantMessages?: MessageDoc[];
            })[] = [];

            for (const [i, threadId] of threadIds.entries()) {
                const thread = threads[i];

                if (isSearchable(thread)) {
                    const activePath = activePaths[i];
                    const relevantMessages = searchResults.filter(
                        (message) => message.threadId === threadId && (!activePath || activePath.has(message._id as string)),
                    );

                    if (relevantMessages.length > 0) {
                        found.push({
                            ...thread,
                            relevantMessages,
                        });
                    }
                }
            }

            return { filled, found };
        };

        let window = SEARCH_WINDOW;
        let { filled, found: threadsWithMessages } = await collect(window);

        // Widen only while the caller's page is short of their own chats: a full index window whose survivors
        // already fill the page needs no second pass. A sub-agent's chat does not count, so it cannot fill the window unseen. `filled` stops the loop once the index has nothing
        // more to give: a repeat would redo the fetches and the path walks for the same rows.
        while (filled && threadsWithMessages.filter((thread) => !isChildRunThread(thread)).length < paginationOpts.numItems && window < SEARCH_WINDOW_MAX) {
            window *= 4;
            ({ filled, found: threadsWithMessages } = await collect(window));
        }

        // Sort by relevance (threads with more matching messages first, then by creation time)
        threadsWithMessages.sort((a, b) => {
            const aRelevance = a.relevantMessages?.length || 0;
            const bRelevance = b.relevantMessages?.length || 0;

            if (aRelevance !== bRelevance) {
                return bRelevance - aRelevance;
            }

            return b._creationTime - a._creationTime;
        });
        threadsWithMessages = ownChatsFirst(threadsWithMessages, isChildRunThread);

        const startIndex = paginationOpts.cursor ? threadsWithMessages.findIndex((t) => t._id === paginationOpts.cursor) + 1 : 0;
        const endIndex = Math.min(startIndex + paginationOpts.numItems, threadsWithMessages.length);
        const paginatedThreads = threadsWithMessages.slice(startIndex, endIndex);

        return {
            continueCursor: endIndex < threadsWithMessages.length ? threadsWithMessages[endIndex - 1]?._id || "" : "",
            isDone: endIndex >= threadsWithMessages.length,
            page: paginatedThreads,
        };
    });

/** A prompt the person sent, as the composer's Ctrl+R search lists it (`composer-prompt-search.tsx`). */
const vSentPrompt = v.object({
    createdAt: v.optional(v.number()),
    /** The prompt's not-typed mark, so a pick goes out marked again, as an ArrowUp recall does. */
    draftFrom: v.optional(vDraftFrom),
    messageId: v.id("messages"),
    text: v.string(),
    threadId: v.string(),
    threadTitle: v.string(),
});

/**
 * Index hits read before the thread filter and the newest-first sort, against the transaction's 32 MiB read budget. The
 * index holds only typed words (`typedText`), so replies and attachments never take a window; the first pass reads the
 * smaller one and widens once, only when fewer than a full list of prompts survived every filter (a row read again is
 * charged once). The index ranks by score, so a common word lists the newest prompts of its best hits, and `truncated`
 * says so. A hit past the wider window is not searched.
 */
const SENT_PROMPT_WINDOW = 100;
const SENT_PROMPT_WINDOW_MAX = 400;
const SENT_PROMPT_LIMIT = 50;
/** Thread lookups that run at once inside one search. */
const SENT_PROMPT_LOOKUP_BATCH = 16;
/** Parent links followed from a thread to the chat it was first branched from; a deeper chain stops there. */
const SENT_PROMPT_LINEAGE_DEPTH = 8;

/**
 * `threadRelationships` reads one search may make to tell branch copies apart, across both windows. Past it a thread counts
 * as its own family: a copy may list twice, but no prompt is dropped.
 */
export const SENT_PROMPT_LINEAGE_READS = 64;

/**
 * One saved row as a sent prompt: a user row someone typed, with its `typedText` (the indexed words, so what lists is
 * what matched) and its not-typed mark. `undefined` for a reply, a goal continuation round (typed by nobody), and a row
 * with no typed words: an attached document alone, a quote, the app's placeholder, a guest's note or an outside agent's
 * text sent on. `typedText` (`typedTextOf`) leaves those parts out of a row that has typed parts beside them, so only the
 * person's own words list, and a row of nothing but such parts has no `typedText`.
 */
export const sentPromptOf = (message: TypedPromptRow): { draftFrom: DraftFrom | undefined; typed: string } | undefined => {
    const stored = message.message as { content?: unknown; role?: string } | undefined;
    const typed = message.typedText;

    if (typed === undefined || message.tool || stored?.role !== "user" || message.agentName === GOAL_CONTINUATION_AGENT) {
        return undefined;
    }

    return { draftFrom: draftFromOfMarks(notTypedMarksOfMessage(stored)), typed };
};

/**
 * Whether the search may list a thread's prompts: the caller's own chat, not trashed, deleted for good (`deletingAt`,
 * erased in batches after the delete), locked or temporary. The same rule as the thread search (`isSearchEligible`).
 */
export const listsSentPrompts = (thread: ThreadDoc | null, userId: string): thread is ThreadDoc =>
    thread !== null && thread.userId === userId && !thread.deleted && thread.deletingAt === undefined && !isThreadLocked(thread) && thread.isTemporary !== true;

/**
 * The caller's own sent prompts that match `searchQuery`, newest first, at most 50. It reads the typed-words index
 * (`typed_text_search`, `typedText`: what the person typed, no attached document or page, no quoted line and no app
 * placeholder) through `typedTextSearch`, which drops every locked thread (no proof is passed), so a locked chat's prompt
 * never lists. Whole words, and the last word also as the start of a longer one (`dep` finds `deploy`), as the index
 * matches. Trashed threads, chats deleted for good, temporary chats, other people's threads and goal continuation rounds (typed by nobody) are
 * dropped too. A guest's note or an outside agent's text sent on never lists: `typedText` leaves those parts out, so a
 * message holding them beside typed words lists and matches by the typed words alone. A branch copies its rows, so the same prompt
 * in chats of one branch family (`threadRelationships`) lists once; the same words sent in unrelated chats list once per
 * chat. A query longer than the search reads is cut to its first characters and words, not refused. `truncated` says a
 * matching prompt may be missing: the index window was full, or more prompts matched than the list holds. `preparing`
 * says the index is still being built after a deploy (`isSearchIndexBuilding`), so nothing was searched yet.
 */
export const searchSentPrompts = authQuery
    .input({ searchQuery: v.string().max(MAX_LENGTH.long) })
    .output(v.object({ preparing: v.optional(v.literal(true)), prompts: v.array(vSentPrompt), truncated: v.boolean() }))
    .query(async ({ args: { searchQuery }, ctx: context }) => {
        const { userId } = context.user;
        const text = capSearchTerms(searchQuery.trim().slice(0, MAX_LENGTH.short).trim());
        const terms = queryTerms(text);

        if (terms.length === 0) {
            context.log.event("chat.search_sent_prompts", { listed: 0, truncated: false, widened: false });

            return { prompts: [], truncated: false };
        }

        const phrases = phraseTermsOf(searchQuery);
        // The index already holds only typed words; this keeps a hit only when they match as the query reads them.
        const typedHits = (hits: ReadonlyArray<TypedPromptRow>) =>
            hits.flatMap((message) => {
                const prompt = sentPromptOf(message);

                return prompt !== undefined && matchesQueryTerms(prompt.typed, terms) && matchesPhrases(prompt.typed, phrases) ? [{ ...prompt, message }] : [];
            });
        // Kept across both windows, so widening looks up only the threads the first window did not reach.
        const threads = new Map<string, ThreadDoc | null>();
        const roots = new Map<string, string>();
        let lineageReads = 0;

        // The chat a thread was first branched from (itself when it is no branch). A sub-agent's chat copies no prompts, so its
        // link is not followed. Read only for a prompt the list may show whose words and send time another thread shares,
        // and at most `SENT_PROMPT_LINEAGE_READS` times per search.
        const lineageRoot = async (threadId: string): Promise<string> => {
            const walked: string[] = [];
            let current = threadId;

            for (let step = 0; step < SENT_PROMPT_LINEAGE_DEPTH; step += 1) {
                const known = roots.get(current);

                if (known !== undefined) {
                    current = known;
                    break;
                }

                if (lineageReads >= SENT_PROMPT_LINEAGE_READS) {
                    // Not cached: the walk stopped for the budget, not at a root.
                    return threadId;
                }

                walked.push(current);
                lineageReads += 1;

                const [link] = await context.db
                    .query("threadRelationships")
                    .withIndex("by_thread", (q) => q.eq("threadId", current as Id<"threads">))
                    .take(1);

                // A side chat is its own chat: its prompts are not a copy of the parent's family to deduplicate against.
                if (!link || link.branchType === "subagent" || link.branchType === "side" || (link.userId ?? userId) !== userId) {
                    break;
                }

                current = link.parentThreadId;
            }

            for (const id of walked) {
                roots.set(id, current);
            }

            return current;
        };

        // Every prompt one index window gives, after all the filters below.
        const collect = async (limit: number) => {
            const { filled, messages } = await context.runQuery(internal.agent.messages.typedTextSearch, { limit, text, userId });
            const sent = typedHits(messages);
            const unseen = [...new Set(sent.map(({ message }) => message.threadId))].filter((threadId) => !threads.has(threadId));

            // Each lookup is a nested query and Lunora caps how many run at once, so they go in small batches. A failed lookup
            // is not caught: a missing thread already reads as null, and swallowing an error would drop its prompts unseen.
            for (let start = 0; start < unseen.length; start += SENT_PROMPT_LOOKUP_BATCH) {
                const batch = unseen.slice(start, start + SENT_PROMPT_LOOKUP_BATCH);
                const found = await Promise.all(
                    batch.map((threadId) => context.runQuery(internal.agent.threads.getThreadInternal, { threadId: threadId as Id<"threads"> })),
                );

                for (const [offset, threadId] of batch.entries()) {
                    threads.set(threadId, found[offset] ?? null);
                }
            }

            const sentAt = (message: TypedPromptRow): number => message.createdAt ?? message._creationTime;
            const copyKey = (message: TypedPromptRow, typed: string) => `${String(sentAt(message))}\u{0}${typed}`;
            const listed = sent
                .filter(({ message }) => listsSentPrompts(threads.get(message.threadId) ?? null, userId))
                .toSorted(
                    (a, b) =>
                        sentAt(b.message) - sentAt(a.message) ||
                        b.message._creationTime - a.message._creationTime ||
                        a.message.threadId.localeCompare(b.message.threadId) ||
                        b.message.order - a.message.order ||
                        b.message.stepOrder - a.message.stepOrder ||
                        String(a.message._id).localeCompare(String(b.message._id)),
                );
            // A branch copies its rows with the same text and send time: only a thread whose prompt shares its key is walked.
            const threadsByKey = new Map<string, Set<string>>();

            for (const { message, typed } of listed) {
                const key = copyKey(message, typed);
                const group = threadsByKey.get(key) ?? new Set<string>();

                group.add(message.threadId);
                threadsByKey.set(key, group);
            }

            // One prompt per branch family, listed from its newest copy. Newest first, and only until one past the list's
            // limit is known, so no lineage is read for a prompt the list would not show.
            const seen = new Set<string>();
            const distinct: typeof listed = [];

            for (const entry of listed) {
                if (distinct.length > SENT_PROMPT_LIMIT) {
                    break;
                }

                const key = copyKey(entry.message, entry.typed);
                const family = (threadsByKey.get(key)?.size ?? 0) > 1 ? await lineageRoot(entry.message.threadId) : entry.message.threadId;
                const familyKey = `${family}\u{0}${key}`;

                if (!seen.has(familyKey)) {
                    seen.add(familyKey);
                    distinct.push(entry);
                }
            }

            const prompts = distinct.slice(0, SENT_PROMPT_LIMIT).map(({ draftFrom, message, typed }) => {
                return {
                    createdAt: message.createdAt,
                    ...(draftFrom !== undefined && { draftFrom }),
                    masked: message.masked === true,
                    messageId: message._id as Id<"messages">,
                    text: typed,
                    threadId: message.threadId,
                    threadTitle: threads.get(message.threadId)?.title ?? DEFAULT_THREAD_TITLE,
                };
            });

            return { cut: distinct.length > SENT_PROMPT_LIMIT, filled, prompts };
        };

        try {
            let { cut, filled, prompts } = await collect(SENT_PROMPT_WINDOW);
            const widened = filled && prompts.length < SENT_PROMPT_LIMIT;

            // Branch copies and trashed or temporary chats can take the first window; a common word whose first window already
            // gave a full list stops there.
            if (widened) {
                ({ cut, filled, prompts } = await collect(SENT_PROMPT_WINDOW_MAX));
            }

            context.log.event("chat.search_sent_prompts", { listed: prompts.length, truncated: filled || cut, widened });

            // A prompt of the caller's own shared chat is stored masked: it lists with their terms put back.
            const texts = await restoreOwnTexts(
                context,
                context.user.impersonatedBy ? null : userId,
                prompts.map((prompt) => {
                    return { masked: prompt.masked, text: prompt.text };
                }),
            );

            return {
                prompts: prompts.map(({ masked: _masked, ...prompt }, index) => {
                    return { ...prompt, text: texts[index]! };
                }),
                truncated: filled || cut,
            };
        } catch (error) {
            // After a deploy that adds `typed_text_search`, Lunora refuses the index until its backfill covers the existing
            // messages. That is "not ready yet", not a failure and not "no match": the composer says so and the person retries.
            if (isSearchIndexBuilding(error)) {
                context.log.event("chat.search_sent_prompts", { listed: 0, preparing: true, truncated: false, widened: false });

                return { preparing: true as const, prompts: [], truncated: false };
            }

            throw error;
        }
    });

/**
 * A prompt the search listed, as it reads now: its typed words (`typedText`, kept current by an edit) and its not-typed
 * mark, as {@link searchSentPrompts} would list them, or `null` when it may no longer go in the draft: not the caller's
 * own sent prompt, no typed words left, or a chat that is trashed, deleted for good, locked or temporary. The composer puts this in the
 * draft, never the list's copy, which an edit since the search may have changed. It reads that one prompt rather than
 * running the search again: a prompt pushed past the search's 50 by newer matches is still available.
 */
export const currentSentPrompt = authQuery
    .input({ messageId: v.id("messages") })
    .output(v.union(v.object({ draftFrom: v.optional(vDraftFrom), text: v.string() }), v.null()))
    .query(async ({ args: { messageId }, ctx: context }) => {
        const { userId } = context.user;
        const message = await context.runQuery(internal.agent.messages.typedPromptRow, { messageId });
        // No `typedText` is a row the typed-words index does not hold (`sentPromptOf`), so the search never lists it.
        const prompt = message && message.userId === userId ? sentPromptOf(message) : undefined;
        const thread =
            message && prompt !== undefined
                ? await context.runQuery(internal.agent.threads.getThreadInternal, { threadId: message.threadId as Id<"threads"> })
                : null;
        const available = prompt !== undefined && listsSentPrompts(thread, userId);

        context.log.event("chat.current_sent_prompt", { available });

        if (!available) {
            return null;
        }

        const [text] = await restoreOwnTexts(context, context.user.impersonatedBy ? null : userId, [{ masked: message?.masked === true, text: prompt.typed }]);

        return { ...(prompt.draftFrom !== undefined && { draftFrom: prompt.draftFrom }), text: text! };
    });

/**
 * Shared rate-limit check used by all prompt-optimizer actions.
 * Reuses the existing `chat/promptImprovement` family so the per-user budget
 * is shared across user, system, and iterate optimization.
 */
const checkPromptOptimizerRateLimit = async (context: RateLimitContext, userId: string, userPlan?: "free" | "premium"): Promise<void> => {
    const tier = getUserTier({ plan: userPlan === "premium" ? "premium" : undefined });
    const rateLimitKey = getRateLimitKey("chat/promptImprovement", tier);
    const rateLimitResult = await checkRateLimit(context, rateLimitKey, {
        count: 1,
        key: userId,
    });

    if (!rateLimitResult.ok) {
        const retryAfterSeconds = Math.ceil((rateLimitResult.retryAfter || 60_000) / 1000);

        // The payload rides on `data`, not just the message: `respondWithUserError`
        // in `chat/http.ts` reads `kind`/`retryAfter` off it to answer 429 instead
        // of 500. Stringifying it here would silently downgrade every rate limit.
        throw new LunoraError("TOO_MANY_REQUESTS", `Rate limit exceeded. Please try again in ${retryAfterSeconds} seconds.`, {
            data: {
                kind: "RateLimitError",
                message: `Rate limit exceeded. Please try again in ${retryAfterSeconds} seconds.`,
                name: rateLimitKey,
                retryAfter: rateLimitResult.retryAfter,
            },
        });
    }

    const globalRateLimitResult = await checkRateLimit(context, "chat/globalPromptImprovement", {
        count: 1,
        key: "global",
    });

    if (!globalRateLimitResult.ok) {
        throw new LunoraError("TOO_MANY_REQUESTS", "System is currently busy. Please try again in a moment.", {
            data: {
                kind: "RateLimitError",
                message: "System is currently busy. Please try again in a moment.",
                name: "chat/globalPromptImprovement",
                retryAfter: globalRateLimitResult.retryAfter,
            },
        });
    }
};

/**
 * Run a prompt-optimizer template through the chosen model and return the
 * resulting text. We concatenate the rendered system + user messages into a
 * single `prompt` because the agent thread API doesn't expose a roles array.
 *
 * The templates themselves carry the JSON-evidence prompt-injection guard, so
 * concatenation preserves the safety pattern.
 *
 * When `threadId` is provided we continue that thread (used by the in-chat
 * composer). When it is omitted (settings/preset/iterate flows that may not
 * have a real thread) we create a temporary thread bound to the user —
 * mirroring `prompts/functions.ts:optimizePrompt`. `saveMessages: "none"`
 * keeps the optimization out of the agent's persisted message log either way.
 */
const runOptimizer = async (
    // `ActionCtx`, not `Parameters<typeof checkRateLimit>[0]`. It borrowed that
    // type to avoid naming one, and while `checkRateLimit` took `any` this
    // parameter WAS `any` — so the context handed to `agent.continueThread` /
    // `agent.createThread` was unchecked on all three optimizer actions.
    context: ActionContext,
    {
        modelId,
        organizationId,
        sessionOrganizationUnknown,
        systemPrompt,
        threadId,
        userId,
        userPrompt,
    }: {
        modelId: string;
        organizationId?: string | null;
        sessionOrganizationUnknown?: boolean;
        systemPrompt: string;
        threadId?: string;
        userId: string;
        userPrompt: string;
    },
): Promise<string> => {
    // `threadId` arrives from an HTTP body, and continuing a thread loads its recent
    // messages into the prompt — whose rewrite goes back to the caller. So it must
    // be a thread the caller can read (owner or live grantee), else a stranger's
    // conversation leaks through the "improved prompt". An organization reader is refused: the share
    // is to read, and this loads the owner's thread into a model call under the owner's model rules.
    let ownerId: string | undefined;
    let space: PolicySpace = spaceOfSession({ organizationId, sessionOrganizationUnknown });

    if (threadId) {
        await requireThreadPermissionInAction(context, threadId as Id<"threads">, userId, "read", { refuseOrganization: true });
        const continued = await context.runQuery(internal.agent.threads.getThreadInternal, { threadId: threadId as Id<"threads"> });

        ownerId = continued?.userId;
        // The thread's own space (its organization, else the caller's), by its owner's membership; an unreadable thread is refused.
        space = continued
            ? spaceOfThread(continued, organizationId, sessionOrganizationUnknown)
            : spaceOfSession({ organizationId, sessionOrganizationUnknown });
    }

    // A shared thread's messages are the owner's and go to the model with the caller's rewrite, so both users' filters apply.
    const { model, modelFilterRules } = await loadOptimizerModel(context, userId, modelId, { ...space, ...(ownerId && { ownerId }) });
    const agent = await getAgent(model, { gateway: gatewayFetch(context), modelFilterRules });

    // The thread's idle notes are read in the caller's space when the thread has none of its own (the thread's wins).
    setRunOrganizationId(context, organizationId);
    setRunSessionOrganizationUnknown(context, sessionOrganizationUnknown);

    const { thread } = threadId
        ? await agent.continueThread(context, { threadId })
        : await agent.createThread(context, { title: "Prompt Optimization", userId });

    const { object } = await thread.generateObject(
        {
            // The person's text, which can carry characters a model reads and a person does not see (`@neore/ai/utils`).
            prompt: `${systemPrompt}\n\n${stripHiddenText(userPrompt).text}`,
            schema: z.object({ improvedPrompt: z.string() }).strict(),
        },
        {
            storageOptions: { saveMessages: "none" },
        },
    );

    return object.improvedPrompt;
};

const DEFAULT_USER_OPTIMIZER_STYLE: UserOptimizerStyle = "basic";
const DEFAULT_SYSTEM_OPTIMIZER_STYLE: SystemOptimizerStyle = "general";

export const improvePrompt = internalAction
    .input({
        improvementInstructions: v.optional(v.string()),
        /** The caller's active organization, read from their session by the route: the space of a thread with none of its own. */
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        prompt: v.string(),
        /** Whether the session's organization could not be confirmed: a thread with no organization of its own is then read without idle notes. */
        sessionOrganizationUnknown: v.optional(v.boolean()),
        /** Optimizer style. Defaults to "basic" for backwards compatibility. */
        style: v.optional(v.string()),
        /** Existing thread to attach the optimizer call to. Omit for a fresh temp thread. */
        threadId: v.optional(v.string()),
        userId: v.string(),
        userPlan: v.optional(v.union(v.literal("free"), v.literal("premium"))),
    })
    .action(
        async ({ args: { improvementInstructions, organizationId, prompt, sessionOrganizationUnknown, style, threadId, userId, userPlan }, ctx: context }) => {
            if (!prompt.trim()) {
                throw new LunoraError("BAD_REQUEST", "Prompt cannot be empty");
            }

            await checkPromptOptimizerRateLimit(context, userId, userPlan);

            const resolvedStyle: UserOptimizerStyle = style && isUserOptimizerStyle(style) ? style : DEFAULT_USER_OPTIMIZER_STYLE;
            const { systemPrompt, userPrompt } = buildUserOptimizerPrompt(resolvedStyle, prompt.trim(), { improvementInstructions });

            const modelId = DEFAULT_USER_PROMPT_OPTIMIZATION_MODEL || DEFAULT_PROMPT_IMPROVEMENT_MODEL;
            const improvedPrompt = await runOptimizer(context, {
                modelId,
                organizationId,
                sessionOrganizationUnknown,
                systemPrompt,
                threadId,
                userId,
                userPrompt,
            });

            return { improvedPrompt };
        },
    );

export const optimizeSystemPrompt = internalAction
    .input({
        improvementInstructions: v.optional(v.string()),
        /** Target model the optimized system prompt will be used with (optional context for the optimizer). */
        modelId: v.optional(v.string()),
        /** The caller's active organization, read from their session by the route: the space of a thread with none of its own. */
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        prompt: v.string(),
        /** Whether the session's organization could not be confirmed: a thread with no organization of its own is then read without idle notes. */
        sessionOrganizationUnknown: v.optional(v.boolean()),
        /** Optimizer style. Defaults to "general". */
        style: v.optional(v.string()),
        threadId: v.optional(v.string()),
        userId: v.string(),
        userPlan: v.optional(v.union(v.literal("free"), v.literal("premium"))),
    })
    .action(
        async ({
            args: { improvementInstructions, modelId, organizationId, prompt, sessionOrganizationUnknown, style, threadId, userId, userPlan },
            ctx: context,
        }) => {
            if (!prompt.trim()) {
                throw new LunoraError("BAD_REQUEST", "Prompt cannot be empty");
            }

            await checkPromptOptimizerRateLimit(context, userId, userPlan);

            const resolvedStyle: SystemOptimizerStyle = style && isSystemOptimizerStyle(style) ? style : DEFAULT_SYSTEM_OPTIMIZER_STYLE;
            const { systemPrompt, userPrompt } = buildSystemOptimizerPrompt(resolvedStyle, prompt.trim(), { improvementInstructions, modelId });

            const optimizerModelId = DEFAULT_SYSTEM_PROMPT_OPTIMIZATION_MODEL || DEFAULT_PROMPT_IMPROVEMENT_MODEL;
            const improvedPrompt = await runOptimizer(context, {
                modelId: optimizerModelId,
                organizationId,
                sessionOrganizationUnknown,
                systemPrompt,
                threadId,
                userId,
                userPrompt,
            });

            return { improvedPrompt };
        },
    );

export const iteratePrompt = internalAction
    .input({
        iterateInput: v.string(),
        lastOptimizedPrompt: v.string(),
        /** "user" or "system" — currently only used for telemetry; rendering is identical. */
        mode: v.optional(v.union(v.literal("user"), v.literal("system"))),
        /** The caller's active organization, read from their session by the route: the space of a thread with none of its own. */
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        /** Whether the session's organization could not be confirmed: a thread with no organization of its own is then read without idle notes. */
        sessionOrganizationUnknown: v.optional(v.boolean()),
        threadId: v.optional(v.string()),
        userId: v.string(),
        userPlan: v.optional(v.union(v.literal("free"), v.literal("premium"))),
    })
    .action(async ({ args: { iterateInput, lastOptimizedPrompt, organizationId, sessionOrganizationUnknown, threadId, userId, userPlan }, ctx: context }) => {
        if (!lastOptimizedPrompt.trim()) {
            throw new LunoraError("BAD_REQUEST", "lastOptimizedPrompt cannot be empty");
        }

        if (!iterateInput.trim()) {
            throw new LunoraError("BAD_REQUEST", "iterateInput cannot be empty");
        }

        await checkPromptOptimizerRateLimit(context, userId, userPlan);

        const { systemPrompt, userPrompt } = buildIteratePrompt(lastOptimizedPrompt.trim(), iterateInput.trim());

        const modelId = DEFAULT_PROMPT_ITERATION_MODEL || DEFAULT_PROMPT_IMPROVEMENT_MODEL;
        const improvedPrompt = await runOptimizer(context, { modelId, organizationId, sessionOrganizationUnknown, systemPrompt, threadId, userId, userPrompt });

        return { improvedPrompt };
    });

/** The rows one export page holds. */
const EXPORT_PAGE_ROWS = 100;

/**
 * One page of a chat for its owner's download: every row of the thread, regenerated alternatives included, newest first. The
 * client pages until `isDone`. A branch or side chat holds its own copy of the history it started from, so its parent is not read.
 */
export const getThreadExportPage = authQuery
    .input({
        cursor: v.optional(v.string().max(MAX_LENGTH.cursor)),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .query(async ({ args: { cursor, threadId, unlockProof }, ctx: context }) => {
        const { userId } = context.user;

        const thread = await context.runQuery(internal.agent.threads.getThreadInternal, { threadId: threadId as Id<"threads"> });

        if (!thread) {
            return throwThreadNotFound();
        }

        if (thread.userId !== userId) {
            throwUnauthorized("Unauthorized access to thread");
        }

        // Owner, admitted for the rows below; a locked thread needs its proof.
        await requireOwnedThread(context, threadId, userId, unlockProof);

        const listed = await listMessagesByThreadIdHandler(context, {
            order: "desc",
            paginationOpts: { cursor: cursor ?? null, numItems: EXPORT_PAGE_ROWS },
            threadId,
            unlockProof,
        });

        return {
            continueCursor: listed.continueCursor,
            isDone: listed.isDone,
            messages: listed.page.map((row) => publicMessage(row)),
            // Derived data is not exported: the palette-search vector ids (`agent/thread-search.ts`) are rebuilt from the text.
            thread: withoutSearchVectors(thread),
        };
    });

export const branchThread = authAction
    .use(rateLimit("chat/create"))
    .input({
        branchName: v.optional(v.string().max(MAX_LENGTH.short)),
        /** Legacy: display position of the fork point, used only without `messageId`. Neither forks the whole active path. */
        branchPoint: v.optional(v.number()),
        /** The message to fork at, as the UI shows it: an assistant reply keeps all of its steps. */
        messageId: v.optional(v.string().max(MAX_LENGTH.id)),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.string())
    .action(async ({ args: { branchName, branchPoint, messageId, threadId, unlockProof }, ctx: context }) => {
        const { userId } = context.user;

        const parentThread = await context.runQuery(internal.agent.threads.getThreadInternal, {
            threadId: threadId as Id<"threads">,
        });

        if (!parentThread) {
            return throwThreadNotFound("Parent thread not found");
        }

        // Security: verify the current user owns the parent thread
        if (parentThread.userId && parentThread.userId !== userId) {
            throw new LunoraError("FORBIDDEN", "You don't have access to branch this thread");
        }

        // Copies the messages, so a locked parent needs its proof.
        const gateResult = await context.runQuery(internal.chat.functions.gateThreadAction, { level: "admin", threadId, unlockProof, userId });

        throwUnlessGranted(gateResult.outcome, "Admin access denied to this thread");

        // A fork is an ordinary cloud thread: it would carry a coding agent's messages out of its paired computer.
        if (gateResult.hostRun) {
            throw new LunoraError("CONFLICT", "This thread runs on a paired computer, so it cannot be branched.");
        }

        const { language, model } = parentThread;

        if (!model) {
            throw new LunoraError("BAD_REQUEST", "Parent thread is missing model");
        }

        // A branch is a lasting chat: one taken from a temporary chat started in an organization is placed as saving it would be.
        const placement = await context.runQuery(internal.agent.threads.lastingChatPlacement, { threadId: threadId as Id<"threads"> });

        // Resolved along the ACTIVE path: a branched thread also stores
        // off-path siblings, which a raw row index would count.
        // A message id, or none (the whole path), is paged from the action: a chat of any length forks at its newest message or
        // as a whole. Only the legacy display index is resolved in one bounded query.
        const forkEnd =
            messageId === undefined && branchPoint !== undefined
                ? await context.runQuery(internal.agent.branches.resolveForkEnd, { index: branchPoint, messageId, threadId: threadId as Id<"threads"> })
                : await forkEndByPaging(context, { messageId, threadId: threadId as Id<"threads"> });

        // Validate branch point before creating thread
        if ((messageId !== undefined || branchPoint !== undefined) && !forkEnd) {
            throw new LunoraError("BAD_REQUEST", "Branch point is not on the thread's current path");
        }

        // Create the new thread
        const newThread = await context.runMutation(internal.agent.threads.createThread, {
            language,
            ...placement,
            model,
            title: branchName || "",
            userId,
        });
        const newThreadId: string = newThread._id;

        // A branch keeps the mode its source thread STORES (never one inferred from a comparison parent): a stricter mode must not
        // drop to the defaults. Only the owner branches, so the owner's `full` stays the owner's.
        try {
            await context.runMutation(internal.chat.thread_state.copyThreadPermissionMode, {
                ...(parentThread.permissionMode && { mode: parentThread.permissionMode }),
                sourceThreadId: threadId as Id<"threads">,
                threadId: newThreadId,
            });
        } catch (error) {
            // Nothing has been copied into the branch yet: without this it would stay as an empty chat the user never asked for.
            await context.runMutation(internal.agent.threads.deleteAllForThreadIdAsync, { threadId: newThreadId as Id<"threads"> });

            throw error;
        }

        // A fork of a bot chat stays that bot's chat: its runs need the bot's persona and scoped memory.
        if (branchName || parentThread.botId) {
            await context.runMutation(internal.agent.threads.updateThread, {
                patch: { ...(branchName && { title: branchName }), ...(parentThread.botId && { botId: parentThread.botId }) },
                threadId: newThreadId as Id<"threads">,
            });
        }

        // A branch of a locked chat is locked before any message is copied into it,
        // so the copy is never readable without the branch's own unlock.
        if (isThreadLocked(parentThread)) {
            try {
                await context.runMutation(internal.agent.thread_lock.inheritThreadPasscode, {
                    sourceThreadId: threadId as Id<"threads">,
                    targetThreadId: newThreadId as Id<"threads">,
                });
            } catch (error) {
                chatLogger.error("Failed to lock the branch of a locked chat:", error);

                await context.runMutation(internal.agent.thread_lock.dropThreadPasscodeRows, { threadId: newThreadId as Id<"threads"> });
                await context.runMutation(internal.agent.threads.deleteAllForThreadIdAsync, { threadId: newThreadId as Id<"threads"> });
                throw new LunoraError("INTERNAL_SERVER_ERROR", "Failed to lock the branch");
            }
        }

        // Create the relationship record (for UI display of branch hierarchy)
        await context.runMutation(internal.chat.functions.createThreadRelationship, {
            // The fork's DISPLAY position on the parent's active path (`resolveForkEnd` maps it back to the last copied row).
            branchPoint: forkEnd?.index ?? 0,
            branchType: "branch",
            parentThreadId: threadId,
            threadId: newThreadId,
        });

        // Copy messages from parent thread up to (and including) the branch point
        // This implements copy-on-branch instead of dynamic merge at query time
        if (forkEnd) {
            try {
                await context.runAction(internal.agent.messages.cloneThread, {
                    copyUserIdForVectorSearch: true,
                    // The copy re-checks a locked source (`cloneMessageBatch`), so it needs the same proof as the gate above.
                    sourceThreadId: threadId as Id<"threads">,
                    statuses: ["success"], // Only copy successful messages
                    targetThreadId: newThreadId as Id<"threads">,
                    unlockProof,
                    upToAndIncludingMessageId: forkEnd.endId,
                });

                // The copy carries any agent-switch divider; the fork must run on what it says.
                if (parentThread.activeAgent) {
                    await context.runMutation(internal.agent.agent_switch.adoptForkAgent, { threadId: newThreadId as Id<"threads"> });
                }

                // The copy carries any context reset (`/clear`), so the fork's context is cut at it as the source's is.
                if (parentThread.hasContextReset) {
                    await context.runMutation(internal.chat.context_reset.markForkedContextReset, { threadId: newThreadId as Id<"threads"> });
                }
            } catch (error) {
                // If cloning fails, clean up the thread
                chatLogger.error("Failed to clone messages for branch:", error);

                await context.runMutation(internal.chat.functions.deleteThreadRelationship, {
                    threadId: newThreadId,
                });
                await context.runMutation(internal.agent.thread_lock.dropThreadPasscodeRows, { threadId: newThreadId as Id<"threads"> });
                await context.runMutation(internal.agent.threads.deleteAllForThreadIdAsync, { threadId: newThreadId as Id<"threads"> });
                throw new LunoraError("INTERNAL_SERVER_ERROR", "Failed to copy messages to branch");
            }
        }

        // Record audit history for branched thread creation
        const createdThread = await context.runQuery(internal.agent.threads.getThreadInternal, { threadId: newThreadId as Id<"threads"> });

        if (createdThread) {
            await context.runMutation(internal.lib.document_history.recordHistory, {
                attribution: { action: "insert", metadata: { branchedFrom: threadId, branchPoint: forkEnd?.index ?? 0 }, source: "manual" },
                doc: createdThread,
                documentId: newThreadId,
                isDeleted: false,
                organizationId: createdThread.organizationId ?? undefined,
                tableName: "threads",
                userId,
            });
        }

        context.log.event("chat.branch_thread", { clonedMessages: Boolean(forkEnd), forkedAtMessage: messageId !== undefined });

        return newThreadId;
    });

export const softDeleteThread = authMutation
    .use(rateLimit("chat/delete"))
    .input({
        threadId: v.id("threads"),
    })
    .mutation(async ({ args: { threadId }, ctx: context }) => {
        refuseImpersonation(context.user.impersonatedBy, "A chat cannot be moved to the trash");

        const { userId } = context.user;
        const thread = await context.runQuery(internal.agent.threads.getThreadInternal, {
            threadId: threadId as Id<"threads">,
        });

        if (!thread || thread.userId !== userId) {
            throwForbidden("Not allowed");
        }

        // A suggestion for this chat is being sent to a model: the delete waits for it, as a lock does (`agent/thread-lock.ts`).
        if (await context.runQuery(internal.agent.followup_suggestions.followupInFlight, { threadId })) {
            throw new LunoraError("CONFLICT", "A suggestion is being generated for this chat. Try again in a moment.");
        }

        await context.runMutation(internal.agent.threads.softDeleteThread, {
            threadId: threadId as Id<"threads">,
        });

        // Record audit history for soft delete
        const updatedThread = await context.runQuery(internal.agent.threads.getThreadInternal, { threadId: threadId as Id<"threads"> });

        if (updatedThread) {
            await context.runMutation(internal.lib.document_history.recordHistory, {
                attribution: { action: "update", metadata: { softDelete: true }, source: "manual" },
                doc: updatedThread,
                documentId: threadId,
                isDeleted: false,
                oldDoc: thread,
                organizationId: updatedThread.organizationId ?? undefined,
                tableName: "threads",
                userId,
            });
        }

        await context.scheduler.runAfter(24 * 60 * 60 * 1000, internal.chat.functions.hardDeleteThread, {
            threadId,
            trashedAt: updatedThread?.deletedAt,
        });
        context.log.event("chat.soft_delete_thread", { scheduledHardDelete: true });
    });

export const hardDeleteThread = internalMutation
    // `trashedAt` is optional for the jobs scheduled before it existed.
    .input({ threadId: v.string(), trashedAt: v.optional(v.number()) })
    .output(v.null())
    .mutation(async ({ args: { threadId, trashedAt }, ctx: context }) => {
        // Get thread data before deletion for audit history
        const threadBeforeDelete = await context.runQuery(internal.agent.threads.getThreadInternal, { threadId: threadId as Id<"threads"> });

        // A restore does not cancel this job: it ends only the stay in the trash it was scheduled for.
        if (threadBeforeDelete && (threadBeforeDelete.deleted !== true || (trashedAt !== undefined && threadBeforeDelete.deletedAt !== trashedAt))) {
            return null;
        }

        // The thread's pins and the collaborator routes that name it go with the chain, one batch per pass (`agent/threads.ts`).
        await context.runMutation(internal.agent.threads.deleteAllForThreadIdAsync, { threadId: threadId as Id<"threads"> });
        await context.runMutation(internal.chat.functions.deleteThreadRelationship, { threadId });
        await context.runMutation(internal.acp.functions.deleteSessionsOfThread, { threadId });

        // Record audit history for hard delete
        if (threadBeforeDelete) {
            await deleteThreadShardRoutes(context, threadBeforeDelete, threadId);

            await context.runMutation(internal.lib.document_history.recordHistory, {
                attribution: { action: "delete", metadata: { hardDelete: true }, source: "manual" },
                doc: null,
                documentId: threadId,
                isDeleted: true,
                oldDoc: threadBeforeDelete,
                organizationId: threadBeforeDelete.organizationId ?? undefined,
                tableName: "threads",
                userId: threadBeforeDelete.userId,
            });
        }

        return null;
    });

export const undoDeleteThread = authAction
    .use(rateLimit("chat/update"))
    .input({
        threadId: v.id("threads"),
    })
    .action(async ({ args: { threadId }, ctx: context }) => {
        refuseImpersonation(context.user.impersonatedBy, "A chat cannot be restored from the trash");

        const { userId } = context.user;
        const thread = await context.runQuery(internal.agent.threads.getThreadInternal, {
            threadId: threadId as Id<"threads">,
        });

        if (!thread || thread.userId !== userId) {
            throwForbidden("Not allowed");
        }

        // The trashed chat's leftover events go first, one batch per `runMutation`. This is an action, so each call is its own
        // transaction and the batches do not share a budget. Restore then refuses while any events remain (`agent/threads.ts`).
        while (!(await context.runMutation(internal.public_api.events.drainTrashedThreadEvents, { threadId, userId }))) {
            // Each call removes up to one batch; the loop ends once none are left.
        }

        const restore = await context.runMutation(internal.agent.threads.restoreThread, {
            threadId: threadId as Id<"threads">,
        });

        // Only the call that changed the chat from trashed to live records the restore: an overlapping undo finds it live already. The
        // history's old state is the row that call read, not this action's earlier snapshot.
        if (restore.restored) {
            await context.runMutation(internal.lib.document_history.recordHistory, {
                attribution: { action: "update", metadata: { restored: true }, source: "manual" },
                doc: restore.thread,
                documentId: threadId,
                isDeleted: false,
                oldDoc: restore.before,
                organizationId: restore.thread.organizationId ?? undefined,
                tableName: "threads",
                userId,
            });
        }

        context.log.event("chat.undo_delete_thread", { restored: restore.restored });
    });

// Tag functions removed — replaced by auto-categorization.
// Thread categories are now set automatically via createCategoryChat.

// ── Browser session queries ─────────────────────────────────────────────
// Exposes browser session and action data so the frontend can show a live
// browser task panel with screenshots, action log, and session controls.

/**
 * Get the active browser session for a thread.
 * Returns null if no active session exists.
 */
export const getBrowserSession = authQuery
    .input({
        threadId: v.id("threads"),
    })
    .query(async ({ args: { threadId }, ctx: context }) => {
        const session = await context.runQuery(internal.browser.functions.getActiveSession, {
            threadId: threadId as Id<"threads">,
        });

        if (!session) {
            return null;
        }

        // Verify ownership
        if (session.userId !== context.user.userId) {
            return null;
        }

        // Strip sensitive fields (connectUrl, providerSessionId)
        return {
            _creationTime: session._creationTime,
            _id: session._id,
            currentUrl: session.currentUrl,
            errorMessage: session.errorMessage,
            lastActivityAt: session.lastActivityAt,
            startedAt: session.startedAt,
            status: session.status,
            threadId: session.threadId,
        };
    });

/**
 * Get browser actions for a session, ordered by timestamp.
 * Returns the most recent actions (up to 50).
 */
// Projection of `browserActions` rows: `success` is stored as a number and
// surfaced as a boolean, and the session column is deliberately dropped.
export const getBrowserActions = authQuery
    .input({
        sessionId: v.string().max(MAX_LENGTH.id),
    })
    .output(
        v.array(
            v.object({
                _id: v.id("browserActions"),
                action: v.union(
                    v.literal("navigate"),
                    v.literal("screenshot"),
                    v.literal("click"),
                    v.literal("type"),
                    v.literal("extract"),
                    v.literal("scroll"),
                    v.literal("login"),
                ),
                /** A person in control of the browser did this: the owner, or someone they shared the chat with; absent: the agent. */
                actor: v.optional(v.union(v.literal("collaborator"), v.literal("owner"))),
                durationMs: v.optional(v.number()),
                errorMessage: v.optional(v.string()),
                success: v.boolean(),
                target: v.optional(v.string()),
                timestamp: v.number(),
                value: v.optional(v.string()),
            }),
        ),
    )
    .query(async ({ args: { sessionId }, ctx: context }) => {
        // Verify session ownership
        const session = await context.db.get("browserSessions", sessionId as Id<"browserSessions">);

        if (!session || session.userId !== context.user.userId) {
            return [];
        }

        const actions = await context.db
            .query("browserActions")
            .withIndex("by_sessionId_timestamp", (q: any) => q.eq("sessionId", sessionId as Id<"browserSessions">))
            .order("desc")
            .take(50);

        // Return in chronological order
        return actions.toReversed().map((a) => {
            return {
                _id: a._id,
                action: a.action,
                actor: a.actor,
                durationMs: a.durationMs,
                errorMessage: a.errorMessage,
                success: a.success === 1,
                target: a.target,
                timestamp: a.timestamp,
                value: a.value,
            };
        });
    });

/**
 * Terminate an active browser session.
 */
export const terminateBrowserSession = authMutation
    .use(rateLimit("chat/update"))
    .input({
        sessionId: v.string().max(MAX_LENGTH.id),
    })
    .mutation(async ({ args: { sessionId }, ctx: context }) => {
        const session = await context.db.get("browserSessions", sessionId as Id<"browserSessions">);

        if (!session || session.userId !== context.user.userId) {
            throw new LunoraError("FORBIDDEN", "Not allowed");
        }

        if (session.status !== "active") {
            return;
        }

        await patchBrowserSession(context.db, sessionId as Id<"browserSessions">, {
            completedAt: context.now,
            lastActivityAt: context.now,
            status: "terminated",
        });
        context.log.event("chat.terminate_browser_session", { terminated: true });
    });

/**
 * Update browser settings (domain allowlist/blocklist).
 */
export const updateBrowserSettings = authMutation
    .use(rateLimit("chat/update"))
    .input({
        browserSettings: v.object({
            domainAllowlist: v.optional(v.array(v.string().max(MAX_LENGTH.long))),
            domainBlocklist: v.optional(v.array(v.string().max(MAX_LENGTH.long))),
            enabled: v.optional(v.boolean()),
        }),
    })
    .mutation(async ({ args: { browserSettings: given }, ctx: context }) => {
        const { userId } = context.user;
        const { domainAllowlist, domainBlocklist } = given;

        if ((domainAllowlist?.length ?? 0) > MAX_SITE_ENTRIES || (domainBlocklist?.length ?? 0) > MAX_SITE_ENTRIES) {
            throw new LunoraError("BAD_REQUEST", `A list of sites holds at most ${String(MAX_SITE_ENTRIES)} entries`);
        }

        // Each entry as the host a URL has (`https://x.com`, `x.com:443`, `bücher.de`); one that names no host is dropped.
        const listed = (entries: string[] | undefined): string[] | undefined => entries?.flatMap((entry) => siteEntry(entry) || []);
        const allowed = listed(domainAllowlist);

        // An allowlist that lost every entry would read as no list, and so allow every site.
        if (allowed?.length === 0 && (domainAllowlist?.length ?? 0) > 0) {
            throw new LunoraError("BAD_REQUEST", "None of the allowed sites is a site address");
        }

        const browserSettings = {
            ...given,
            ...(allowed !== undefined && { domainAllowlist: allowed }),
            ...(domainBlocklist !== undefined && { domainBlocklist: listed(domainBlocklist) }),
        };

        // Find or create aiUserPreferences
        const prefs = await context.db
            .query("aiUserPreferences")
            .withIndex("by_userId", (q: any) => q.eq("userId", userId))
            .first();

        await saveAiUserPreferences(context.db, prefs, userId, { browserSettings }, context.user.activeOrganization?.id ?? null);
        context.log.event("chat.update_browser_settings", {
            allowlistCount: browserSettings.domainAllowlist?.length ?? 0,
            blocklistCount: browserSettings.domainBlocklist?.length ?? 0,
            enabledSet: browserSettings.enabled !== undefined,
        });
    });

/**
 * How the agent's browser clicks: "page" (the default), "pointer" (real clicks for ordinary targets), or "all" (real clicks after
 * a check). Server-written, like the commit identity: the setter is the only writer of `browserClickMode`.
 */
export const setBrowserClickMode = authMutation
    .use(rateLimit("chat/update"))
    .input({ mode: v.union(v.literal("page"), v.literal("pointer"), v.literal("all")) })
    .output(v.null())
    .mutation(async ({ args: { mode }, ctx: context }) => {
        // A real-click mode lets a page change an ordinary button into a purchase unseen: an admin acting as the user may not turn it on.
        // Going back to "page" only adds protection, so it stays allowed.
        if (mode !== "page") {
            refuseImpersonation(context.user.impersonatedBy, "The browser click mode cannot be made real while impersonating");
        }

        const prefs = await context.db
            .query("aiUserPreferences")
            .withIndex("by_userId", (q) => q.eq("userId", context.user.userId))
            .first();

        await saveAiUserPreferences(context.db, prefs, context.user.userId, { browserClickMode: mode }, context.user.activeOrganization?.id ?? null);
        context.log.event("chat.set_browser_click_mode", { mode });

        return null;
    });

/**
 * Get browser settings for the current user.
 */
// Mirrors `aiUserPreferences.browserSettings`; every field stays optional because
// a stored value may predate any of them, and only the fallback fills all three.
export const getBrowserSettings = authQuery
    .input({})
    .output(
        v.object({
            domainAllowlist: v.optional(v.array(v.string())),
            domainBlocklist: v.optional(v.array(v.string())),
            enabled: v.optional(v.boolean()),
        }),
    )
    .query(async ({ ctx: context }) => {
        const prefs = await context.db
            .query("aiUserPreferences")
            .withIndex("by_userId", (q: any) => q.eq("userId", context.user.userId))
            .first();

        return prefs?.browserSettings ?? { domainAllowlist: [], domainBlocklist: [], enabled: true };
    });

// ── Browser Extension API (Phase 2) ────────────────────────────────────

/**
 * Generate a pairing code for a new browser extension.
 */
export const createExtensionPairing = authMutation
    .use(rateLimit("chat/create"))
    .input({})
    .mutation(async ({ ctx: context }) => {
        const result = await context.runMutation(internal.browser.functions.createExtensionPairing, {
            userId: context.user.userId,
        });

        context.log.event("chat.create_extension_pairing", { issued: true });

        return { pairingCode: result.pairingCode };
    });

/**
 * Get the user's paired browser extensions.
 */
// `getUserExtensions` only ever returns rows with status "paired", but the
// column is a three-way union and nothing narrows it, so keep the full union.
export const getBrowserExtensions = authQuery
    .input({})
    .output(
        v.array(
            v.object({
                _id: v.id("browserExtensions"),
                browserInfo: v.optional(v.string()),
                capabilities: v.optional(v.array(v.string())),
                extensionVersion: v.optional(v.string()),
                lastSeenAt: v.optional(v.number()),
                pairedAt: v.optional(v.number()),
                status: v.union(v.literal("pending"), v.literal("paired"), v.literal("revoked")),
            }),
        ),
    )
    .query(async ({ ctx: context }) => {
        const extensions = await context.runQuery(internal.browser.functions.getUserExtensions, {
            userId: context.user.userId,
        });

        // Strip internal fields
        return extensions.map((extension) => {
            return {
                _id: extension._id,
                browserInfo: extension.browserInfo,
                capabilities: extension.capabilities,
                extensionVersion: extension.extensionVersion,
                lastSeenAt: extension.lastSeenAt,
                pairedAt: extension.pairedAt,
                status: extension.status,
            };
        });
    });

/**
 * Revoke a paired browser extension.
 */
export const revokeExtension = authMutation
    .use(rateLimit("chat/delete"))
    .input({
        extensionId: v.string().max(MAX_LENGTH.id),
    })
    .mutation(async ({ args: { extensionId }, ctx: context }) => {
        const result = await context.runMutation(internal.browser.functions.revokeExtension, {
            extensionDocId: extensionId as Id<"browserExtensions">,
            userId: context.user.userId,
        });

        context.log.event("chat.revoke_extension", { revoked: true });

        return result;
    });

export const updateThreadDictationLanguage = authMutation
    .use(rateLimit("chat/update"))
    .input({
        dictationLanguage: v.optional(v.string().max(MAX_LENGTH.short)),
        threadId: v.id("threads"),
    })
    .mutation(async ({ args: { dictationLanguage, threadId }, ctx: context }): Promise<undefined> => {
        const { userId } = context.user;
        const thread = await context.runQuery(internal.agent.threads.getThreadInternal, {
            threadId: threadId as Id<"threads">,
        });

        if (!thread) {
            return throwThreadNotFound();
        }

        if (thread.userId !== userId) {
            throwForbidden("Not allowed");
        }

        await context.runMutation(internal.agent.threads.updateThreadSettings, {
            patch: {
                dictationLanguage,
            } as never,
            threadId: threadId as Id<"threads">,
        });

        context.log.event("chat.update_thread_dictation_language", { cleared: dictationLanguage === undefined });

        return undefined;
    });

export const updateThreadLanguage = authMutation
    .use(rateLimit("chat/update"))
    .input({
        language: v.optional(v.string().max(MAX_LENGTH.short)),
        threadId: v.id("threads"),
    })
    .mutation(async ({ args: { language, threadId }, ctx: context }): Promise<undefined> => {
        const { userId } = context.user;
        const thread = await context.runQuery(internal.agent.threads.getThreadInternal, {
            threadId: threadId as Id<"threads">,
        });

        if (!thread) {
            throwThreadNotFound();
        }

        if (thread && thread.userId !== userId) {
            throwForbidden("Not allowed");
        }

        // The language is free text the run puts on its system prompt: one an admin acting as the owner, or an extension's grant, set is not
        // the owner's words (`agent/others-words.ts`). Committed on its own before the write below, which is a transaction of its own too.
        if (language !== undefined && (await callerSessionNotOwn(context))) {
            await context.runMutation(internal.agent.others_words_mark.markOthersWordsOfRun, { threadId, userId });
        }

        await context.runMutation(internal.agent.threads.updateThreadSettings, {
            patch: {
                language,
            } as never,
            threadId: threadId as Id<"threads">,
        });

        context.log.event("chat.update_thread_language", { cleared: language === undefined });

        return undefined;
    });

export const updateThreadMode = authMutation
    .use(rateLimit("chat/update"))
    .input({
        mode: v.union(v.literal("text"), v.literal("image"), v.literal("video")),
        threadId: v.id("threads"),
    })
    .mutation(async ({ args: { mode, threadId }, ctx: context }): Promise<undefined> => {
        const { userId } = context.user;
        const thread = await context.runQuery(internal.agent.threads.getThreadInternal, {
            threadId: threadId as Id<"threads">,
        });

        if (!thread) {
            throwThreadNotFound();
        }

        if (thread && thread.userId !== userId) {
            throwForbidden("Not allowed");
        }

        await context.runMutation(internal.agent.threads.updateThreadSettings, {
            patch: {
                mode,
            } as never,
            threadId: threadId as Id<"threads">,
        });

        context.log.event("chat.update_thread_mode", { mode });

        return undefined;
    });

export const getAnonymousMessageLimit = publicQuery
    .input({ now: v.number() })
    .output(v.union(v.object({ limit: v.number(), remaining: v.number() }), v.null()))
    .query(async ({ args, ctx: context }): Promise<{ limit: number; remaining: number } | null> => {
        const identity = await getAuthUserIdentity(context);

        if (!identity) {
            return null;
        }

        // Fetch user document to check isAnonymous flag
        const userDocument = await context.db.user.findFirst({ where: { _id: identity.userId } });

        if (!userDocument || !("isAnonymous" in userDocument) || userDocument.isAnonymous !== true) {
            return null;
        }

        const userId = String(identity.userId);

        if (!userId) {
            return null;
        }

        const limit = 10;

        let used = 0;

        try {
            const limiter = createRatelimit("chat/dailyText:anonymous", context.db as never, "open", () => args.now);
            const { remaining, reset } = await limiter.getRemaining(userId);
            const { now } = args;

            if (now < reset) {
                used = Math.max(0, limit - remaining);
            }
        } catch {
            used = limit;
        }

        return {
            limit,
            remaining: Math.max(0, limit - used),
        };
    });

const vContentTypeLimit = { capacity: v.number(), remaining: v.number(), resetsAt: v.optional(v.number()) };

/**
 * Get daily content limits for users by content type.
 * Returns capacity, remaining and the reset time for text, video, audio, and image.
 * Uses fixed window daily limits per tier.
 */
export const getMessageRateLimit = optionalAuthQuery
    .input({ now: v.number() })
    .output(
        v.union(
            v.object({
                audio: v.object(vContentTypeLimit),
                image: v.object(vContentTypeLimit),
                text: v.object(vContentTypeLimit),
                tier: v.union(v.literal("anonymous"), v.literal("free"), v.literal("premium")),
                video: v.object(vContentTypeLimit),
            }),
            v.null(),
        ),
    )
    .query(async ({ args, ctx: context }): Promise<ContentTypeLimits | null> => {
        const { user } = context;

        if (!user) {
            return null;
        }

        // Admin users have no rate limits
        const isAdmin = (user as unknown as { role?: string }).role === "admin";

        if (isAdmin) {
            return null;
        }

        const { userId } = user;

        if (!userId) {
            return null;
        }

        // The session user does not say whether it is a guest; the row does, as where the limits are charged (`lib/daily-limit.ts`).
        const row = await getUser(context, userId);
        const isAnonymous = row?.isAnonymous === true;
        const paidTier = getUserTier(user) === "premium" ? "premium" : "free";
        const tier: "anonymous" | "free" | "premium" = isAnonymous ? "anonymous" : paidTier;

        const capacities = CONTENT_CAPACITIES[tier];

        const getContentTypeUsage = async (contentType: "text" | "video" | "audio" | "image"): Promise<ContentTypeLimit> => {
            const capacity = capacities[contentType];

            if (capacity === 0) {
                return { capacity: 0, remaining: 0 };
            }

            const rateLimitKey = `chat/daily${contentType.charAt(0).toUpperCase() + contentType.slice(1)}:${tier}`;

            let used = 0;
            let resetsAt: number | undefined;

            try {
                const limiter = createRatelimit(rateLimitKey, context.db as never, "open", () => args.now);
                const { remaining, reset } = await limiter.getRemaining(userId);
                const { now } = args;

                if (now < reset) {
                    used = Math.max(0, capacity - remaining);
                    resetsAt = used > 0 ? reset : undefined;
                }
            } catch {
                used = capacity;
            }

            return {
                capacity,
                remaining: Math.max(0, capacity - used),
                ...(resetsAt !== undefined && { resetsAt }),
            };
        };

        const [text, video, audio, image] = await Promise.all([
            getContentTypeUsage("text"),
            getContentTypeUsage("video"),
            getContentTypeUsage("audio"),
            getContentTypeUsage("image"),
        ]);

        return {
            audio,
            image,
            text,
            tier,
            video,
        };
    });

/**
 * Query to get cached follow-up suggestions for a thread.
 * This is reactive and will update when new suggestions are cached.
 */
export const getCachedFollowupSuggestions = authQuery
    .input({
        // The reply on screen: its own row is read, so a branch the person switched back to still shows its suggestions.
        lastMessageId: v.optional(v.string().max(MAX_LENGTH.id)),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.object({ lastMessageId: v.optional(v.string()), suggestions: v.array(v.string()) }))
    .query(async ({ args: { lastMessageId, threadId, unlockProof }, ctx: context }) => {
        const { userId } = context.user;

        const access = await resolveThreadReadAccess(context, threadId, userId, unlockProof);

        throwUnlessGranted(gateOutcomeOf(access, "read", true), "Access denied to this thread");

        // The suggestions are the owner's (their setting, their model's output): an organization reader is shown none.
        if (access?.kind === "full" && access.via === "organization") {
            return { suggestions: [] };
        }

        // The owner's setting governs a shared thread: suggestions made while it was on are not shown once it is turned off.
        const thread = await context.runQuery(internal.agent.threads.getThreadInternal, { threadId: threadId as Id<"threads"> });
        const ownerGate = thread?.userId
            ? await context.runQuery(internal.agent.followup_suggestions.getFollowupSuggestionGate, { userId: thread.userId })
            : null;

        if (!ownerGate?.enabled) {
            return { suggestions: [] };
        }

        const cached = await context.runQuery(internal.agent.followup_suggestions.getCachedFollowupSuggestions, {
            lastMessageId,
            threadId,
        });

        if (!cached) {
            return { suggestions: [] };
        }

        return {
            lastMessageId: cached.lastMessageId,
            suggestions: cached.suggestions,
        };
    });

/**
 * The generator is the only thing that pays for a follow-up suggestion: the run that finished a reply schedules it once, and the
 * composer reads the cache (`getCachedFollowupSuggestions`) live. There is no client-triggered generation to race it.
 */
/** Pages of messages read for one reply's turn, so a very long tool turn cannot make the job read without end. */
const MAX_TURN_PAGES = 20;

/** The model call's deadline is the claim's life left at its start, measured from when the claim was taken. */
const modelBudgetMs = (claimedAt: number): number => claimedAt + FOLLOWUP_DISPATCH_TTL_MS / 2 - Date.now();

/** A call with less budget than this cannot finish, so it is not started. */
const MIN_MODEL_BUDGET_MS = 10 * 1000;

/** The rows on a branched thread's active path, newest first: the rows the composer shows (see `activePathIds`). */
const readFollowupPath = async (context: Pick<ActionContext, "runQuery">, threadId: string, leafId: string) => {
    const messageIds = await context.runQuery(internal.agent.followup_suggestions.activePathIds, { leafId, threadId });

    if (messageIds.length === 0) {
        return [];
    }

    const rows = await context.runQuery(internal.agent.messages.getMessagesByIdsUnfiltered, { messageIds: messageIds as Id<"messages">[] });

    return rows.filter((row): row is NonNullable<typeof row> => row !== null);
};

/**
 * The cache write's retry policy: unbounded, with backoff capped at five minutes, so a reply never loses its suggestion to a run of
 * failed writes. Each write is idempotent (a refused write returns quietly, and the unit is taken only when the write landed).
 */
const FOLLOWUP_CACHE_RETRY = { backoff: "exponential", baseMs: 5000, forever: true, maxMs: 300_000 } as const;

/**
 * The write of a reply's suggestions, and its Text unit, when the job's first write failed. A write that throws is retried with
 * {@link FOLLOWUP_CACHE_RETRY}. The unit is taken only when the write landed: a refused write (a newer reply) takes none.
 * No model call is made here.
 */
export const retryFollowupCache = internalAction
    .input({
        chargedUserId: v.string().max(MAX_LENGTH.id),
        claimedAt: v.number(),
        lastMessageId: v.string().max(MAX_LENGTH.id),
        leafId: v.optional(v.string().max(MAX_LENGTH.id)),
        newestId: v.optional(v.string().max(MAX_LENGTH.id)),
        order: v.number(),
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        pathIds: v.optional(v.array(v.string().max(MAX_LENGTH.id))),
        replyAt: v.number(),
        requestId: v.string().max(MAX_LENGTH.long),
        resetOrder: v.optional(v.number()),
        shown: v.optional(v.object({ leafId: v.optional(v.string()), newestId: v.string(), resetOrder: v.optional(v.number()) })),
        suggestions: v.array(v.string().max(MAX_LENGTH.long)),
        threadId: v.string().max(MAX_LENGTH.id),
    })
    .action(async ({ args, ctx }) => {
        const { chargedUserId, claimedAt, leafId, newestId, organizationId, requestId, resetOrder, ...write } = args;

        // The reply's claim is renewed before each attempt, so no second model call can start while this write is still outstanding.
        // If the claim is no longer this run's (it lapsed and another run took the reply), this write is dropped: the newer run owns it.
        const stillOurs = await ctx.runMutation(internal.agent.followup_suggestions.holdFollowupClaim, {
            claimedAt,
            lastMessageId: write.lastMessageId,
            threadId: write.threadId,
            userId: chargedUserId,
        });

        if (!stillOurs) {
            return;
        }

        // A suggestion is written only while its reply is still the one the composer shows: a `/clear` since the job began, a branch
        // switch, or a deletion drops it (the claim goes, and no unit is taken). A clear always lands, so it is never dropped.
        if (write.suggestions.length > 0) {
            const [thread, reset, shownNewest] = await Promise.all([
                ctx.runQuery(internal.agent.threads.getThreadInternal, { threadId: write.threadId as Id<"threads"> }),
                ctx.runQuery(internal.agent.context_reset_read.getContextReset, { threadId: write.threadId as Id<"threads"> }),
                // The newest row the composer shows, not just the leaf: a newer message in a thread without a leaf supersedes the reply too.
                ctx.runQuery(internal.agent.followup_suggestions.newestShownRowId, { leafId, threadId: write.threadId }),
            ]);
            const fresh =
                thread !== null &&
                thread !== undefined &&
                !thread.deletedAt &&
                thread.deletingAt === undefined &&
                (thread.activeLeafMessageId ?? undefined) === leafId &&
                reset?.order === resetOrder &&
                shownNewest === newestId;

            if (!fresh) {
                chatLogger.debug(`[retryFollowupCache] The reply is no longer the one shown, dropping its suggestions: ${write.threadId}`);
                await ctx.runMutation(internal.agent.followup_suggestions.releaseFollowupSuggestions, {
                    claimedAt,
                    lastMessageId: write.lastMessageId,
                    threadId: write.threadId,
                    userId: chargedUserId,
                });

                return;
            }
        }

        const written = await ctx.runMutation(internal.agent.followup_suggestions.cacheFollowupSuggestions, write);

        // Refused (a newer reply's suggestions are stored): the renewed claim goes, as the generator's does, so a later run is not blocked.
        // A write that threw keeps its claim instead, for the scheduled retry.
        if (!written) {
            await ctx.runMutation(internal.agent.followup_suggestions.releaseFollowupSuggestions, {
                claimedAt,
                lastMessageId: write.lastMessageId,
                threadId: write.threadId,
                userId: chargedUserId,
            });

            return;
        }

        // A clear takes no unit: it lands, and the reply's claim is given back so a later run may ask again.
        if (write.suggestions.length === 0) {
            await ctx.runMutation(internal.agent.followup_suggestions.releaseFollowupSuggestions, {
                claimedAt,
                lastMessageId: write.lastMessageId,
                threadId: write.threadId,
                userId: chargedUserId,
            });

            return;
        }

        // The unit is taken on the charged user's own shard, where their message quota lives (`/chat/start` charges there too).
        let charged = false;

        try {
            charged = await callOnShard(
                internal.chat.daily_charge.chargeDailyUnit,
                { kind: "Suggestion", organizationId, requestId, userId: chargedUserId },
                { shardKey: chargedUserId },
            );
        } catch (chargeError) {
            chatLogger.error(`[retryFollowupCache] The Text unit could not be taken: ${write.threadId}`, chargeError);
        }

        if (charged) {
            const mark = { lastMessageId: write.lastMessageId, threadId: write.threadId };

            try {
                await ctx.runMutation(internal.agent.followup_suggestions.markFollowupCharged, mark);
            } catch (markError) {
                // Idempotent: the scheduler retries the mark, so the paid suggestion is shown without another unit or model call.
                chatLogger.error(`[retryFollowupCache] The charged mark failed, retrying it: ${write.threadId}`, markError);
                await runAfterWithRetry(ctx.scheduler, 0, internal.agent.followup_suggestions.markFollowupCharged, mark, FOLLOWUP_CACHE_RETRY);
            }
        }

        // No unit, no suggestion: the written suggestions are cleared for this reply (the clear is retried by the scheduler if it cannot land).
        if (!charged) {
            await ctx.runMutation(internal.agent.followup_suggestions.cacheFollowupSuggestions, { ...write, suggestions: [] });
            await ctx.runMutation(internal.agent.followup_suggestions.releaseFollowupSuggestions, {
                claimedAt,
                lastMessageId: write.lastMessageId,
                threadId: write.threadId,
                userId: chargedUserId,
            });
        }
    });

export const generateFollowupSuggestionsForThread = internalAction
    .input({
        // The author the newest reply's row carries, when it is not `userId`: an approved reply's final row is saved by the owner's
        // continuation even when a collaborator started the run. Unset: `userId` wrote it.
        replyUserId: v.optional(v.string().max(MAX_LENGTH.id)),
        // The run's own actor: the actor gate, billing and the model's filters.
        threadId: v.string(),
        userId: v.string(),
    })
    .action(async ({ args: { replyUserId, threadId, userId }, ctx: context }) => {
        chatLogger.debug(`[generateFollowupSuggestionsForThread] Starting`, { threadId, userId });

        // The reply's paid claim, once taken. A failure before its cache lands gives the claim back (see the catch).
        let paid: { cached: boolean; claimedAt: number; lastMessageId: string } | null = null;

        // Gives the reply's paid claim back, at most once per run: a run that cached, or that already gave it back, does not again.
        const giveBackPaidClaim = async (): Promise<void> => {
            if (paid === null || paid.cached) {
                return;
            }

            const { claimedAt, lastMessageId } = paid;

            // Cleared only once the release has landed: a release that throws leaves `paid` set, so the caller's cleanup can try again.
            // The release is fenced by `claimedAt`, so a repeat cannot free a claim a later run has taken.
            await context.runMutation(internal.agent.followup_suggestions.releaseFollowupSuggestions, { claimedAt, lastMessageId, threadId, userId });
            paid = null;
        };

        try {
            const threadData = await context.runQuery(internal.agent.threads.getThreadInternal, {
                threadId: threadId as Id<"threads">, // Cast to any for component query compatibility
            });

            if (!threadData) {
                chatLogger.warn(`[generateFollowupSuggestionsForThread] Thread not found: ${threadId}`);

                return;
            }

            // Follow-ups are generated from the messages, so a locked chat gets none. A host-run thread's messages must never
            // reach a cloud model, and a guest or a user who turned the setting off costs no call.
            if (isThreadLocked(threadData) || isHostRunThread(threadData)) {
                return;
            }

            // Media threads keep their prompts out of the chat, so there is no next prompt to suggest and nothing to charge for one.
            if (threadData.mode !== undefined && threadData.mode !== "text") {
                return;
            }

            // The owner's setting decides whether the owner's thread gets a suggestion; the run's own guest status decides whether this run pays.
            const ownerUserId = threadData.userId;

            if (!ownerUserId) {
                return;
            }

            const ownerGate = await context.runQuery(internal.agent.followup_suggestions.getFollowupSuggestionGate, { userId: ownerUserId });
            // The actor's own setting lives on the actor's shard (a row lives on its owner's shard), not on the thread's: read it there.
            const actorGate = await callOnShard(internal.agent.followup_suggestions.getFollowupSuggestionGate, { userId }, { shardKey: userId });

            if (!ownerGate.enabled || actorGate.guest) {
                return;
            }

            chatLogger.debug(`[generateFollowupSuggestionsForThread] Thread found`, { language: threadData?.language, threadId });

            const threadLanguage = threadData?.language;

            const { language: userLanguage, location, timezone } = await context.runQuery(internal.auth.functions.getUserPreferencesQuery, { userId });
            const language = threadLanguage || userLanguage;

            // Scheduled by whoever finished a run, which on a shared thread need not be the owner whose messages these are.
            // The paid fallback, if any, is metered to the paying user: the collaborator who keeps suggestions on, else the owner. Passing
            // the collaborator when they opted out would bill their plan for a call the owner's quota is charged for.
            // The prompt carries the collaborator's messages whoever pays, so their own model filters apply to the model too (with the owner's).
            const background = await resolveBackgroundModel(context, ownerUserId, DEFAULT_FOLLOWUP_SUGGESTIONS_MODEL as string, {
                ...spaceOfThread(threadData),
                planUserId: actorGate.enabled ? userId : ownerUserId,
                sharedWithCaller: userId,
            });

            if (!background) {
                return;
            }

            const agent = await getAgentForUser(context, userId, background.model, language, background.modelFilterRules, background.billedUserId);

            // A branched thread (a regenerate or an edit) is read along its active path: the rows the composer shows, newest first. A
            // plain thread reads its raw rows, which are one branch. Either way the turn below is keyed on the reply the composer shows.
            const messagesResult = (
                threadData.activeLeafMessageId
                    ? await (async () => {
                          // A path read at its cap is not the whole path: the turn may run past it, so it is not complete.
                          const page = await readFollowupPath(context, threadId, threadData.activeLeafMessageId as string);

                          // The reader fetches one row past the cap: a path of exactly the cap is whole, and only a longer one is not read to its end.
                          return { continueCursor: null, isDone: page.length <= FOLLOWUP_PATH_LIMIT, page: page.slice(0, FOLLOWUP_PATH_LIMIT) };
                      })()
                    : await agent.listMessages(context, {
                          paginationOpts: { cursor: null, numItems: 10 },
                          threadId,
                      })
            ) as Awaited<ReturnType<typeof agent.listMessages>>;

            // A context reset (`/clear`) ends the context follow-ups are made from: rows before it are not read.
            const contextReset = await context.runQuery(internal.agent.context_reset_read.getContextReset, { threadId: threadId as Id<"threads"> });
            const filteredMessageDocuments = rowsAfterContextReset(messagesResult.page || [], contextReset).filter((messageDocument) => {
                const role = messageDocument.message?.role;

                return role === "user" || role === "assistant";
            });

            // Messages are returned in descending order (newest first), so the first element is the latest.
            const newest = filteredMessageDocuments[0];

            if (!newest) {
                chatLogger.warn(`[generateFollowupSuggestionsForThread] No messages found for thread: ${threadId}`);

                return;
            }

            // Only the reply that is still the newest message gets suggestions. A newer user message has its own run, which schedules its own.
            if (newest.message?.role !== "assistant") {
                chatLogger.debug(`[generateFollowupSuggestionsForThread] Newest message is not a reply, skipping: ${threadId}`);

                return;
            }

            // In a shared thread the newest reply may be another member's: that member's own run pays for it, so this run must not
            // charge the member who scheduled it. Rows that hide their user id are not compared.
            if (newest.userId !== undefined && newest.userId !== (replyUserId ?? userId)) {
                chatLogger.debug(`[generateFollowupSuggestionsForThread] The newest reply is another member's, skipping: ${threadId}`);

                return;
            }

            // The composer keys a reply by the first row of its last group (ui-messages closes a group at a user or system row), so cache under that id.
            // A long tool turn can run past one page, so the turn's pages are read until the rows of an older turn appear.
            const turnRows: (typeof newest)[] = [];
            let turnPage = messagesResult;
            let turnComplete = false;

            for (let pages = 0; pages < MAX_TURN_PAGES; pages += 1) {
                let reachedOlderTurn = false;

                const pageRows = turnPage.page || [];

                for (const messageDocument of pageRows) {
                    if (messageDocument.order < newest.order) {
                        reachedOlderTurn = true;

                        break;
                    }

                    turnRows.push(messageDocument);
                }

                if (reachedOlderTurn || turnPage.isDone) {
                    turnComplete = true;

                    break;
                }

                if (!turnPage.continueCursor || pages === MAX_TURN_PAGES - 1) {
                    break;
                }

                turnPage = await agent.listMessages(context, {
                    paginationOpts: { cursor: turnPage.continueCursor, numItems: 10 },
                    threadId,
                });
            }

            // A turn longer than the pages read has no known first row, so the reply the composer shows cannot be keyed. Nothing is paid.
            if (!turnComplete) {
                chatLogger.debug(`[generateFollowupSuggestionsForThread] The turn is longer than the rows read, not suggesting: ${threadId}`);

                return;
            }

            const firstRow = replyAnchorRow(turnRows, newest);
            const lastMessageId = firstRow._id;

            chatLogger.debug(`[generateFollowupSuggestionsForThread] Last message found`, {
                lastMessageId,
                messageCount: filteredMessageDocuments.length,
                threadId,
            });

            // Check cache first
            const cached = await context.runQuery(internal.agent.followup_suggestions.getCachedFollowupSuggestions, {
                lastMessageId,
                threadId,
            });

            // A cleared row (its unit was refused, or the charge failed) is not a cache hit: the reply may be asked again.
            if (cached && cached.lastMessageId === lastMessageId && cached.suggestions.length > 0) {
                chatLogger.debug(`[generateFollowupSuggestionsForThread] Already cached for this message`, { lastMessageId, threadId });

                return;
            }

            // The reply is still the newest of the thread. A newer message has its own run, which pays for its own reply. Checked before
            // the claim, so a superseded reply never takes its paid claim.
            const isStillNewest = async (): Promise<boolean> => {
                // A `/clear` since the job began ends the context this reply belongs to: its prompt is no longer shown, so nothing is paid for it.
                const currentReset = await context.runQuery(internal.agent.context_reset_read.getContextReset, { threadId: threadId as Id<"threads"> });

                if (currentReset?.order !== contextReset?.order) {
                    return false;
                }

                // An edit or regenerate that switched the branch since the job began supersedes this reply: its leaf moved, so the reply
                // the composer shows is another one. The leaf is read now, not the one captured when the job started.
                const currentThread = await context.runQuery(internal.agent.threads.getThreadInternal, { threadId: threadId as Id<"threads"> });

                if (currentThread?.activeLeafMessageId !== threadData.activeLeafMessageId) {
                    return false;
                }

                // A branched thread's newest reply is on its active path: a row on another branch, stored later, does not supersede it.
                const listing = threadData.activeLeafMessageId
                    ? undefined
                    : await agent.listMessages(context, { paginationOpts: { cursor: null, numItems: 10 }, threadId });
                const rows = threadData.activeLeafMessageId ? await readFollowupPath(context, threadId, threadData.activeLeafMessageId) : (listing?.page ?? []);
                // Filtered by the reset read just now, which equals the one read at the start (the check above returns otherwise).
                // System rows are skipped on purpose: an agent-switch divider does not hide the reply the composer shows.
                const latest = rowsAfterContextReset(rows, currentReset).find((messageDocument) => {
                    const role = messageDocument.message?.role;

                    return role === "user" || role === "assistant";
                });

                return latest?._id === newest._id;
            };

            if (!(await isStillNewest())) {
                chatLogger.debug(`[generateFollowupSuggestionsForThread] A newer message arrived before the claim, not suggesting: ${threadId}`);

                return;
            }

            // One paid call per reply: a second run of this reply, or one on a thread locked since the check above, stops here.
            const admittedAt = await context.runMutation(internal.agent.followup_suggestions.admitFollowupSuggestions, {
                lastMessageId,
                threadId,
                userId,
            });

            if (admittedAt === null) {
                return;
            }

            paid = { cached: false, claimedAt: admittedAt, lastMessageId };

            // The chat's dispatch claim is taken after the lock check and held until this request settles, so a lock waits for it.
            const dispatchedAt = await context.runMutation(internal.agent.followup_suggestions.beginFollowupDispatch, { requestId: lastMessageId, threadId });

            if (dispatchedAt === null) {
                // The chat was locked since admission: nothing was sent, so the reply's claim is given back.
                await giveBackPaidClaim();

                return;
            }

            try {
                // A newer message landed since the check above: nothing is paid for this reply.
                if (!(await isStillNewest())) {
                    await giveBackPaidClaim();

                    return;
                }

                chatLogger.debug(`[generateFollowupSuggestionsForThread] Generating new suggestions`, {
                    cachedMessageId: cached?.lastMessageId,
                    hasCached: !!cached,
                    threadId,
                });

                // The charge and the freshness read took part of the claim's life: a call that cannot finish inside what is left is not started.
                if (modelBudgetMs(dispatchedAt) < MIN_MODEL_BUDGET_MS) {
                    chatLogger.debug(`[generateFollowupSuggestionsForThread] The claim is too close to lapsing to call the model: ${threadId}`);
                    await giveBackPaidClaim();

                    return;
                }

                // The unit the reply would be charged to, found before the model is called: a spent quota does not buy a model call.
                const chargedUserId = actorGate.enabled ? (background.billedUserId ?? userId) : ownerUserId;
                // Keys the reply's one Text unit: a retry of a reply already charged finds the unit taken, and is not refused for it.
                const replyChargeKey = `followup:${threadId}:${lastMessageId}`;

                if (
                    !(await callOnShard(
                        internal.chat.daily_charge.dailyUnitAvailable,
                        {
                            kind: "Suggestion",
                            organizationId: threadData.organizationId ?? undefined,
                            requestId: replyChargeKey,
                            userId: chargedUserId,
                        },
                        { shardKey: chargedUserId },
                    ))
                ) {
                    await giveBackPaidClaim();

                    return;
                }

                // The model reads the reply's whole turn, its user prompt included, however many pages it spans; the first page's older rows follow.
                // The rows come newest first, and the model reads a conversation in order: they are reversed here.
                const modelRows = followupModelRows(
                    rowsAfterContextReset(turnRows, contextReset).filter(
                        (messageDocument) => messageDocument.message?.role === "user" || messageDocument.message?.role === "assistant",
                    ),
                    filteredMessageDocuments,
                ).toReversed();
                // A reply a local browser model wrote stays on the device: it is left out of the history a cloud model is sent.
                const localRowIds = new Set(
                    await context.runQuery(internal.agent.followup_suggestions.localBrowserRowIds, {
                        messageIds: modelRows.map((row) => row._id),
                        userId: ownerUserId,
                    }),
                );

                // A reply the local browser model wrote stays on the device: no cloud model is called for it, and nothing is charged for it.
                if (localRowIds.has(newest._id)) {
                    chatLogger.debug(`[generateFollowupSuggestionsForThread] The newest reply is local, not suggesting: ${threadId}`);
                    await giveBackPaidClaim();

                    return;
                }

                // A local reply's prompt was on the device too: the user rows of its turn are left out with it.
                const localTurns = new Set(modelRows.filter((row) => localRowIds.has(row._id)).map((row) => row.order));
                const modelMessages = docsToModelMessages(
                    modelRows.filter((row) => !localRowIds.has(row._id) && !(row.message?.role === "user" && localTurns.has(row.order))),
                );

                // The messages above were read before this point. A thread deleted, or marked for deletion, since then is not sent to a model.
                // Narrows the window to this read; the delete actions refuse while a suggestion is in flight (`followupInFlight`).
                const liveThread = await context.runQuery(internal.agent.threads.getThreadInternal, { threadId: threadId as Id<"threads"> });

                if (!liveThread || liveThread.deletedAt !== undefined || liveThread.deletingAt !== undefined) {
                    await giveBackPaidClaim();

                    return;
                }

                // A collaborator whose access was removed, or has expired, since the job read the thread is not sent to a model under it.
                // The lookup returns expired grants too, so a grant counts only while it has not expired.
                const grant =
                    userId === ownerUserId
                        ? undefined
                        : await context.runQuery(internal.agent.sharing.getThreadAccess, { threadId: threadId as Id<"threads">, userId });

                if (userId !== ownerUserId && (!grant || (grant.expiresAt !== undefined && grant.expiresAt <= Date.now()))) {
                    chatLogger.debug(`[generateFollowupSuggestionsForThread] The actor's access was removed, not sending: ${threadId}`);
                    await giveBackPaidClaim();

                    return;
                }

                const output = await generateFollowupSuggestionsInternal(
                    modelMessages,
                    await callModelFor(context, userId, agent.options.languageModel as LanguageModel),
                    language,
                    timezone,
                    location,
                    modelBudgetMs(dispatchedAt),
                );

                // A newer message may have landed while the model worked. Its own run suggests for it, so this one must not overwrite that.
                if (!(await isStillNewest())) {
                    chatLogger.debug(`[generateFollowupSuggestionsForThread] A newer message arrived, not caching: ${threadId}`);
                    await giveBackPaidClaim();

                    return;
                }

                const suggestions = suggestionTexts(output.suggestions);

                // A reply the model gave no usable suggestion for is not paid for: there is nothing to show, so the claim is given back.
                if (suggestions.length === 0) {
                    await giveBackPaidClaim();

                    return;
                }

                // The mutation refuses an older turn, and an older sibling of the same turn, than the reply already cached. The newest-reply
                // check above is not part of that write, so a reply overtaken in between can still be written; the unit is taken after it.
                const cacheWrite = {
                    lastMessageId,
                    order: newest.order,
                    // On a branched thread the rows read are the active path: only a stored reply on it can refuse this write.
                    ...(threadData.activeLeafMessageId && { pathIds: (messagesResult.page || []).map((row) => row._id) }),
                    replyAt: newest.createdAt ?? newest._creationTime,
                    // The newest row the job saw, on the leaf it saw: the cache write checks both in its own transaction.
                    shown: { leafId: threadData.activeLeafMessageId ?? undefined, newestId: newest._id, resetOrder: contextReset?.order },
                    suggestions,
                    threadId,
                };

                let written: boolean;

                try {
                    written = await context.runMutation(internal.agent.followup_suggestions.cacheFollowupSuggestions, cacheWrite);
                } catch (cacheError) {
                    // The suggestions are in hand: the scheduler writes them and takes the unit, with no model call and no second charge.
                    // The claim stays held for that, so a run does not call the model again for this reply meanwhile.
                    chatLogger.error(`[generateFollowupSuggestionsForThread] Cache write failed, retrying it: ${threadId}`, cacheError);
                    await runAfterWithRetry(
                        context.scheduler,
                        0,
                        internal.chat.functions.retryFollowupCache,
                        {
                            ...cacheWrite,
                            // A collaborator who turned suggestions off pays for none: the owner, whose thread this is, is charged instead.
                            chargedUserId,
                            claimedAt: paid.claimedAt,
                            // The reply as it was when the suggestions were made: a retry that finds it changed drops its write.
                            leafId: threadData.activeLeafMessageId ?? undefined,
                            newestId: newest._id,
                            organizationId: threadData.organizationId ?? undefined,
                            requestId: replyChargeKey,
                            resetOrder: contextReset?.order,
                        },
                        FOLLOWUP_CACHE_RETRY,
                    );
                    paid.cached = true;

                    return;
                }

                // Refused: a newer reply's suggestions are stored, or the thread is gone. Nothing is written and no unit is taken.
                if (!written) {
                    chatLogger.debug(`[generateFollowupSuggestionsForThread] The cache refused this reply, not charging: ${threadId}`);
                    await giveBackPaidClaim();

                    return;
                }

                // Written, and the claim is kept whatever the charge does. The Text unit is taken now; it is keyed per reply, so a retry is
                // not charged twice. A refused charge clears the written suggestions (below), so nothing shows without its unit.
                paid.cached = true;

                // Taken on the charged user's shard (see `retryFollowupCache`); a collaborator's unit is their own, not the owner's bucket there.
                // A throw counts as refused: the suggestions written above must not stay shown for a unit that was never taken.
                let charged = false;

                try {
                    charged = await callOnShard(
                        internal.chat.daily_charge.chargeDailyUnit,
                        {
                            kind: "Suggestion",
                            organizationId: threadData.organizationId ?? undefined,
                            requestId: replyChargeKey,
                            // A collaborator who turned suggestions off pays for none: the owner, whose thread this is, is charged instead.
                            userId: chargedUserId,
                        },
                        { shardKey: chargedUserId },
                    );
                } catch (chargeError) {
                    chatLogger.error(`[generateFollowupSuggestionsForThread] The Text unit could not be taken: ${threadId}`, chargeError);
                }

                if (charged) {
                    // The unit is taken, so the suggestions become readable. Until this lands they stay hidden: a run that finds them
                    // uncharged takes the same unit again, which is a no-op, and marks them.
                    // A mark that fails is retried by the scheduler (it is idempotent): a paid suggestion must not stay hidden for the claim's hour.
                    try {
                        await context.runMutation(internal.agent.followup_suggestions.markFollowupCharged, { lastMessageId, threadId });
                    } catch (markError) {
                        chatLogger.error(`[generateFollowupSuggestionsForThread] The charged mark failed, retrying it: ${threadId}`, markError);
                        await runAfterWithRetry(
                            context.scheduler,
                            0,
                            internal.agent.followup_suggestions.markFollowupCharged,
                            { lastMessageId, threadId },
                            FOLLOWUP_CACHE_RETRY,
                        );
                    }

                    chatLogger.info(`[generateFollowupSuggestionsForThread] Stored ${suggestions.length} suggestions for thread: ${threadId}`);
                } else {
                    // No unit, no suggestion: the write is cleared for this reply (an empty write under the same guard), so nothing is shown
                    // that was not paid for. Once the clear lands the claim is given back, so a later run may ask again; the availability
                    // check before the model call keeps a spent quota from costing a call. A clear that cannot land is retried by the scheduler.
                    chatLogger.warn(`[generateFollowupSuggestionsForThread] The Text unit was refused; clearing the suggestions: ${threadId}`);

                    try {
                        await context.runMutation(internal.agent.followup_suggestions.cacheFollowupSuggestions, { ...cacheWrite, suggestions: [] });
                        paid.cached = false;
                        await giveBackPaidClaim();
                    } catch (clearError) {
                        chatLogger.error(`[generateFollowupSuggestionsForThread] The clear could not land, retrying it: ${threadId}`, clearError);
                        await runAfterWithRetry(
                            context.scheduler,
                            0,
                            internal.chat.functions.retryFollowupCache,
                            {
                                ...cacheWrite,
                                chargedUserId,
                                claimedAt: paid.claimedAt,
                                leafId: threadData.activeLeafMessageId ?? undefined,
                                newestId: newest._id,
                                organizationId: threadData.organizationId ?? undefined,
                                requestId: replyChargeKey,
                                resetOrder: contextReset?.order,
                                suggestions: [],
                            },
                            FOLLOWUP_CACHE_RETRY,
                        );
                    }
                }
            } finally {
                // The request has settled, so the chat may be locked again.
                await context.runMutation(internal.agent.followup_suggestions.endFollowupDispatch, {
                    claimedAt: dispatchedAt,
                    requestId: lastMessageId,
                    threadId,
                });
            }
        } catch (error) {
            chatLogger.error(`[generateFollowupSuggestionsForThread] Error generating suggestions:`, error);

            // A paid reply whose cache never landed gives its claim back, so a later run can finish it. The charge is keyed per reply,
            // so that run is not charged twice.
            try {
                await giveBackPaidClaim();
            } catch (releaseError) {
                chatLogger.error(`[generateFollowupSuggestionsForThread] Could not give the reply's claim back:`, releaseError);
            }
        }
    });

export const streamAsync = internalAction
    .input({
        customSystemPrompt: v.optional(v.string()),
        enabledFeatures: v.optional(v.array(v.string())),
        /** The files the edited message attaches: the project's rule files applied by pattern match their names. */
        fileIds: v.optional(v.array(v.id("chatFiles")).max(MAX_ATTACHED_FILES)),
        /** Set by `runJobOnce` when `/chat/edit` enqueues this; nothing reads it. */
        jobId: v.optional(v.string()),
        messageId: v.string(),
        model: v.string(),
        /** The edited prompt's not-typed marks (`lib/not-typed-text.ts`): a stateless reply saves its prompt again, marked. */
        notTyped: v.optional(vNotTypedMarks),
        /** The organization the edit's sign-in is in (the route reads it from the session, never the body): the space of a chat with none of its own. */
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        parentId: v.optional(v.string()),
        prompt: v.optional(v.string()),
        reasoningEffort: v.optional(v.number()),
        /** The sign-in's space could not be confirmed: no organization's model list can be ruled out. */
        sessionOrganizationUnknown: v.optional(v.boolean()),
        statelessMode: v.optional(v.boolean()),
        threadId: v.string(),
        /** What the edited message's voice note says (`voiceNoteTextOf`): a stateless reply sends text only. */
        voiceNoteText: v.optional(v.string()),
    })
    .output(v.null())
    .action(async ({ args, ctx: context }) => {
        const streamAsyncStartTime = Date.now();

        streamLogger.debug(`[ASYNC] streamAsync started`, {
            messageId: args.messageId,
            model: args.model,
            threadId: args.threadId,
            timestamp: streamAsyncStartTime,
        });

        const { customSystemPrompt, messageId, model, notTyped, prompt, reasoningEffort, statelessMode, threadId, voiceNoteText } = args;

        // Get thread to find userId
        const thread = await context.runQuery(internal.agent.threads.getThreadInternal, { threadId: threadId as Id<"threads"> });

        if (!thread) {
            throw new LunoraError("BAD_REQUEST", `Thread ${threadId} not found`);
        }

        // The edit that queued this run was written under the lock gate. A lock
        // applied since the edited prompt was saved means that proof predates it.
        if (isThreadLocked(thread)) {
            // Raw row: the locked-chat check below is this run's own admission (the edit's proof predates the lock or not).
            const [editedPrompt] = await context.runQuery(internal.agent.messages.getMessagesByIdsUnfiltered, { messageIds: [messageId as Id<"messages">] });

            if (!editedPrompt || lockedAfterCreation(thread, editedPrompt._creationTime)) {
                return null;
            }
        }

        const { userId } = thread;

        if (!userId) {
            throw new LunoraError("BAD_REQUEST", `Thread ${threadId} has no userId`);
        }

        // Get user preferences
        const { language: userLanguage, personalizationByImpersonator } = await context.runQuery(internal.auth.functions.getUserPreferencesQuery, { userId });

        // The agent below reads the person's custom instructions: words an admin acting as them wrote reach this reply with no row of their own, so
        // the chat is marked before the reply exists, as `execute.ts` does for a run (`agent/others-words-mark.ts`).
        if (personalizationByImpersonator) {
            await context.runMutation(internal.agent.others_words_mark.markOthersWordsOfRun, { threadId: threadId as Id<"threads">, userId });
        }

        const threadLanguage = thread.language;
        const effectiveLanguage = threadLanguage || userLanguage;

        // This reply is the run: the user's filters and the organization's model list hold for it like for any other (the gateway
        // refuses a model they exclude), and a model of the user's own endpoint is outside such a list.
        const modelFilterRules = await loadModelFilterRules(context, userId, spaceOfThread(thread, args.organizationId, args.sessionOrganizationUnknown));

        if (parseCustomModelId(model as string) !== null && organizationModelListApplies(modelFilterRules)) {
            throw new LunoraError("FORBIDDEN", ORGANIZATION_ENDPOINT_MESSAGE);
        }

        const agent = await getAgentForUser(context, userId, model as string, effectiveLanguage, modelFilterRules);
        const threadResult = await agent.continueThread(context, { threadId, userId });
        const threadObject = threadResult.thread || threadResult;

        // Get thread settings
        const appThread = await context.runQuery(internal.chat.functions.getThreadSettings, { threadId });
        const threadReasoningEffort = appThread?.reasoningEffort ?? reasoningEffort;
        const threadStatelessMode = appThread?.statelessMode ?? statelessMode;
        const threadCustomSystemPrompt = appThread?.customSystemPrompt ?? customSystemPrompt;
        let projectContext: string | undefined;
        let projectByOthers = false;

        if (appThread?.projectId) {
            // The access `createThread` applied (owner or organization member), not the owner-only read.
            // This run has no tools, so the `auto` files are neither listed nor read.
            const project = await context.runQuery(internal.projects.functions.getProjectContextForRun, {
                ...(args.fileIds && args.fileIds.length > 0 && { fileIds: args.fileIds }),
                projectId: appThread.projectId as Id<"projects">,
                userId,
            });

            projectContext = project?.textWithoutInstructions ?? project?.text ?? undefined;
            // Another member's words in the project's text: they own it, or the owner accepted their suggestion (`project-shared` in a chat run).
            projectByOthers = project !== null && project.byOthers !== false;
        }

        // The project's team notes, as a chat run gets them; an edit reads no personal memory.
        const teamNotes = appThread?.projectId
            ? await loadTeamNotes(context, { besideMemory: false, projectId: appThread.projectId, searchText: prompt || (voiceNoteText ?? ""), userId })
            : NO_TEAM_NOTES;

        // Another member's words in this reply's prompt, as a chat run marks them (`agent/others-words-mark.ts#contextMarksChat`).
        if ((projectByOthers && projectContext !== undefined) || teamNotes.block !== undefined) {
            await context.runMutation(internal.agent.others_words_mark.markOthersWordsOfRun, { threadId: threadId as Id<"threads">, userId });
        }

        // Get model definition
        const modelDefinition = MODEL_LOOKUP.get(model);
        const supportsReasoningEffort =
            modelDefinition?.filterCapabilities?.includes("effort_control") || modelDefinition?.filterCapabilities?.includes("reasoning");

        // Provider-keyed, because that is what the AI SDK and the gateway's
        // `filterProviderOptions` index. See `lib/reasoning-options.ts` for the
        // three separate reasons the previous flat bag never reached a provider.
        const primaryProvider = modelDefinition?.provider?.replace(INTERNAL_PREFIX_RE, "") || "";
        const providerOptions: Record<string, Record<string, unknown>> = buildReasoningProviderOptions(
            effortForRun(model, threadReasoningEffort),
            primaryProvider,
            supportsReasoningEffort,
        ) ?? {};

        // `enabledFeatures` is not a provider option and never was: no provider
        // allowlists it, so nesting it under one would only get it stripped. It
        // stays out of this bag until something actually consumes it.

        // Prepare streamText arguments
        const streamTextArgs: any = Object.keys(providerOptions).length > 0 ? { providerOptions } : {};

        if (threadStatelessMode) {
            streamTextArgs.prompt = statelessPromptWithNote(prompt ?? "", notTyped ?? {}, voiceNoteText);
        } else {
            streamTextArgs.promptMessageId = messageId;
        }

        // Build effective system prompt - combine base instructions with additional context
        if (projectContext || teamNotes.block || threadCustomSystemPrompt) {
            const baseInstructions = agent.options.instructions || "";
            const additionalParts: string[] = [];

            if (projectContext) {
                additionalParts.push(`PROJECT CONTEXT:\n${projectContext}`);
            }

            if (teamNotes.block) {
                additionalParts.push(teamNotes.block);
            }

            if (threadCustomSystemPrompt) {
                additionalParts.push(`ADDITIONAL INSTRUCTIONS:\n${threadCustomSystemPrompt}`);
            }

            const additionalContext = additionalParts.join("\n\n");

            streamTextArgs.system = baseInstructions ? `${baseInstructions}\n\n${additionalContext}` : additionalContext;
        }

        // Stream with deltas saved to database
        streamLogger.debug(`[ASYNC] Starting streamText`, {
            elapsedMs: Date.now() - streamAsyncStartTime,
            hasSystemPrompt: !!streamTextArgs.system,
            messageId,
            statelessMode: threadStatelessMode,
            threadId,
        });

        const result = await threadObject.streamText(streamTextArgs, {
            saveStreamDeltas: {
                chunking: "word",
                throttleMs: 0, // No batching delay - stream immediately
            },
            statelessMode: threadStatelessMode,
        });

        streamLogger.debug(`[ASYNC] streamText returned, consuming stream`, {
            elapsedMs: Date.now() - streamAsyncStartTime,
            messageId,
            threadId,
        });

        // Consume the stream to ensure it completes
        await result.consumeStream();

        // The edit's reply gets its follow-up suggestions here, as any finished reply does: the composer offers the next prompt for it.
        // The job's own claim and charge are per reply, so a second schedule for the same reply does no second work.
        // A failed hand-off is logged, not thrown: the edit is saved and its job is already complete, so the job must not fail for it.
        await context.scheduler.runAfter(0, internal.chat.functions.generateFollowupSuggestionsForThread, { threadId, userId }).catch((error: unknown) => {
            streamLogger.warn(`[StreamAsync] Could not queue the follow-up suggestions of ${threadId}:`, error);
        });

        context.log.event("chat.stream_async", { model, statelessMode: threadStatelessMode ?? false });

        streamLogger.debug(`[ASYNC] Stream consumed, action complete`, {
            messageId,
            threadId,
            totalElapsedMs: Date.now() - streamAsyncStartTime,
        });

        // Declared `.output(v.null())`; return it rather than falling off the
        // end, which yields `undefined` and does not match the contract.
        return null;
    });

/**
 * Abort a streaming message by messageId.
 * This is called when the user presses pause/cancel in the composer.
 * The messageId should be the user message that triggered the stream.
 * The stream is associated with the order of the user message.
 */
export const abortStreamByMessageId = authMutation
    .use(rateLimit("chat/update"))
    .input({
        messageId: v.string().max(MAX_LENGTH.id),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.object({ aborted: v.boolean() }))
    .mutation(async ({ args: { messageId, threadId, unlockProof }, ctx: context }) => {
        const { userId } = context.user;

        throwUnlessGranted(await threadGateOutcome(context, { level: "write", threadId, unlockProof, userId }), "Write access denied to this thread");

        // The id is a prompt row, or a placeholder key that is not one (the first reply of a new thread). A
        // persistent reply is found by thread, so it stops either way. Only a row of this thread gives a legacy order.
        let lookupFailed = false;
        const messages = await context
            .runQuery(internal.agent.messages.getMessagesByIds, {
                messageIds: [messageId as Id<"messages">],
                threadId: threadId as Id<"threads">,
                unlockProof,
            })
            .catch(() => {
                lookupFailed = true;

                return [];
            });
        const message = messages[0];
        let order: number | undefined;

        if (message) {
            // Verify the message belongs to this thread
            if (message.threadId !== threadId) {
                throw new LunoraError("BAD_REQUEST", `Message ${messageId} does not belong to thread ${threadId}`);
            }

            // Get the order - streams are associated with the order of the user message
            ({ order } = message);

            if (order === undefined || order < 0) {
                throw new LunoraError("BAD_REQUEST", `Cannot determine order for message ${messageId}`);
            }
        }

        // Persistent replies (the normal path) have no streamingMessages row to find by order. The id always goes
        // along: it stops its own reply when a live stream carries it, and a placeholder key (a new thread's first
        // reply) or a failed lookup matches none, so the thread's replies stop. A failed lookup is logged below.
        // This stop goes FIRST and decides for the legacy rows too (`legacyScope`): another person's stop of the owner's
        // reply is refused here, before anything is ended, since each mutation commits on its own.
        const persistent = await keepOwnerRunCode(
            async () =>
                await context.runMutation(internal.chat.streaming.persistent.library.stopActiveForThread, {
                    // An edit at the prompt's order. A placeholder id or a failed lookup names no order, so no edit is ended and none is checked.
                    ...(order !== undefined && { legacyScope: order }),
                    messageId,
                    refuseOwnerRunFor: userId,
                    threadId,
                }),
        );
        const legacy =
            order === undefined
                ? false
                : await keepOwnerRunCode(
                      async () =>
                          await context.runMutation(internal.agent.streams.abortByOrder, {
                              order,
                              reason: "Aborted by user",
                              refuseOwnerRunFor: userId,
                              threadId: threadId as Id<"threads">,
                          }),
                  );
        // After the reply is stopped, so the sub-agents' post-backs do not wait on it. See `cancelSubAgentRunsForStop`.
        const subAgents = await cancelSubAgentRunsForStop(context, threadId, userId);
        const aborted = legacy || persistent || subAgents > 0;

        context.log.event("chat.abort_stream_by_message_id", { aborted, legacy, lookupFailed, persistent, subAgents });

        return { aborted };
    });

/**
 * Abort the reply streaming in a thread, without naming the prompt that started
 * it. The thread list's stop button has the thread, not the message. Same abort
 * path as `abortStreamByMessageId`, which needs the message to find its order.
 */
export const abortThreadStream = authMutation
    .use(rateLimit("chat/update"))
    .input({ threadId: v.id("threads"), unlockProof: v.optional(v.string().max(MAX_LENGTH.short)) })
    .output(v.object({ aborted: v.boolean() }))
    .mutation(async ({ args: { threadId, unlockProof }, ctx: context }) => {
        const { userId } = context.user;

        throwUnlessGranted(await threadGateOutcome(context, { level: "write", threadId, unlockProof, userId }), "Write access denied to this thread");

        // Legacy streamingMessages runs and persistent (edge-streamed) replies both count. The persistent stop goes first and decides
        // for both (`legacyScope`): another person's stop of the owner's reply is refused before anything is ended.
        const persistent = await keepOwnerRunCode(
            async () =>
                await context.runMutation(internal.chat.streaming.persistent.library.stopActiveForThread, {
                    legacyScope: "all",
                    refuseOwnerRunFor: userId,
                    threadId,
                }),
        );
        const legacy = await keepOwnerRunCode(
            async () =>
                await context.runMutation(internal.agent.streams.abortActiveForThread, {
                    refuseOwnerRunFor: userId,
                    threadId: threadId as Id<"threads">,
                }),
        );
        // A sub-agent's own thread stops its run; any other thread stops the runs it delegated. See `cancelSubAgentRunsForStop`.
        const subAgents = await cancelSubAgentRunsForStop(context, threadId, userId);
        const aborted = legacy || persistent || subAgents > 0;

        context.log.event("chat.abort_thread_stream", { aborted, legacy, persistent, subAgents });

        return { aborted };
    });

/**
 * Stop one run, named by its stream id: the public API's force-stop for a run that is stuck. A stop whose run has
 * already ended stops nothing, so a late retry never reaches a newer run of the same thread. The runs the thread
 * delegated stop only when no other reply is left running there, since they may be that reply's.
 */
export const stopRun = authMutation
    .use(rateLimit("chat/update"))
    .input({ streamId: v.string().max(MAX_LENGTH.id), threadId: v.id("threads") })
    .output(
        v.object({
            /** When nothing was stopped: the run had ended as the thread's latest (`finished`), a newer run replaced it, or it is not a run of this thread. */
            outcome: v.optional(v.union(v.literal("finished"), v.literal("superseded"), v.literal("not_found"))),
            /** `stopped` when this call ended the run, else the ended run's final status (`done`, `error`, `timeout`). */
            status: v.optional(v.string()),
            stopped: v.boolean(),
        }),
    )
    .mutation(async ({ args: { streamId, threadId }, ctx: context }) => {
        const { userId } = context.user;

        // No message: a thread the caller cannot write is not found, as a missing one is. From the primary, so a revoked grant
        // that a replica still holds cannot stop a run.
        throwUnlessGranted(await threadGateOutcome(context, { level: "write", primary: true, threadId, unlockProof: undefined, userId }));

        const stopped = await keepOwnerRunCode(
            async () =>
                await context.runMutation(internal.chat.streaming.persistent.library.stopActiveForThread, {
                    refuseOwnerRunFor: userId,
                    streamId,
                    threadId,
                }),
        );

        if (!stopped) {
            const state = await readRunStopOutcome(context, threadId, streamId);

            context.log.event("chat.stop_run", { outcome: state.outcome, stopped });

            return { stopped, ...state };
        }

        const subAgents = (await hasLiveStream(context, threadId)) ? 0 : await cancelSubAgentRunsForStop(context, threadId, userId);

        context.log.event("chat.stop_run", { stopped, subAgents });

        return { status: "stopped", stopped };
    });

/**
 * A media reply's pending row. Given the prompt it answers, it is saved at that
 * prompt's turn as a fresh reply — a sibling of any earlier one, exactly like a
 * text regenerate (`failPendingSteps` is what marks it as a new reply) — rather
 * than appended to whatever turn happens to be last.
 */
const savePendingMediaMessage = async (
    agent: Awaited<ReturnType<typeof getAgentForUser>>,
    context: ActionContext,
    args: Parameters<Awaited<ReturnType<typeof getAgentForUser>>["saveMessage"]>[1],
): Promise<{ messageId: string }> => {
    if (!args.promptMessageId || !args.message || !args.metadata) {
        return await agent.saveMessage(context, args);
    }

    const { messages } = await agent.saveMessages(context, {
        failPendingSteps: true,
        messages: [args.message],
        metadata: [args.metadata],
        promptMessageId: args.promptMessageId,
        // A new reply of the chat, as a text send is: a stop reads earlier runs as replaced. Taken with the rows, so a refused save takes none.
        takesRunSeq: true,
        threadId: args.threadId,
    });
    const saved = messages.at(-1);

    if (!saved) {
        throw new LunoraError("INTERNAL_SERVER_ERROR", "Failed to save the pending media message");
    }

    return { messageId: saved._id };
};

/**
 * Marks a media run's provider call as begun (`chat/media-refund.ts`) just before it is made. A run whose charge was already given back (the queue's
 * lapse handler found it dead and refunded it) does not call: the call would be free, and its row is failed like any run that ended early.
 */
const beginProviderCall = async (run: MediaRun): Promise<void> => {
    if (!(await run.markProviderCalled())) {
        throw new LunoraError("BAD_REQUEST", "The generation did not start in time and its charge was given back. Please try again.");
    }
};

export const generateImage = internalAction
    .input({
        /** What `/chat/media` charged for this run, so a Stop before the provider's call gives it back (`chat/lib/media-stop-job.ts`). */
        charge: v.optional(vChargeReceipt),
        cinemaSettings: v.optional(vCinemaSettings),
        imageSize: v.string(),
        /** Set by `lib/job-once.ts:runJobOnce` on the jobs queue; stamped on the pending row so a dead delivery's row can be failed (`chat/media-abandon.ts`). */
        jobId: v.optional(v.string()),
        model: v.string(),
        negativePrompt: v.optional(v.string()),
        numImages: v.optional(v.number()),
        organizationId: v.optional(v.union(v.string().max(MAX_LENGTH.id), v.null())),
        /** The organization the run started in, read by the server: only its model list is judged by it, never billing or the plan gate. */
        policyOrganizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        /** The sign-in could not be placed (`/chat/media`): a chat with no organization of its own is refused, never judged personal. */
        policyOrganizationUnknown: v.optional(v.literal(true)),
        prompt: v.string(),
        /** The prompt this is a reply to. Set by `/chat/media`, so a regenerate becomes a sibling reply (`agent/branch-tree.ts`). */
        promptMessageId: v.optional(v.id("messages")),
        /** When the request's references were checked (`/chat/media`): a lock or grant change after it refuses the job. */
        referenceCheckedAt: v.optional(v.number()),
        /** The picker's id for each reference image, paired by position (`chat/reference-recheck.ts`). */
        referenceIds: v.optional(v.array(v.string())),
        referenceImages: v.optional(v.array(v.string())),
        /** When `/chat/media` took the request: a Stop of the chat at or after it ends this job (`chat/media-stop.ts`). Absent: nobody can stop it. */
        requestedAt: v.optional(v.number()),
        seed: v.optional(v.number()),
        threadId: v.string(),
        userId: v.string(),
    })
    .output(
        v.object({
            assets: v.array(
                v.object({
                    imageSize: v.string(),
                    imageUrl: v.string(),
                    mimeType: v.string(),
                }),
            ),
            modelId: v.string(),
            prompt: v.string(),
        }),
    )
    .action(
        async ({
            args: {
                charge,
                cinemaSettings,
                imageSize,
                jobId,
                model,
                negativePrompt,
                numImages: numberImages = 1,
                organizationId,
                policyOrganizationId,
                policyOrganizationUnknown,
                prompt,
                promptMessageId,
                referenceCheckedAt,
                referenceIds,
                referenceImages,
                requestedAt,
                seed,
                threadId,
                userId,
            },
            ctx: context,
        }) => {
            // Every way the job can end without the provider having been called gives the charge back, once (`mediaRunRefund`); a failure stays a failure.
            const run = mediaRunRefund(context, { charge, jobId, userId });

            try {
                // Reference-image payload guard. The internalAction validator only pins
                // `Array<string>`; tighten here so a malformed payload errors at the
                // boundary instead of inside FAL.
                if (referenceImages !== undefined) {
                    if (referenceImages.length > REFERENCE_MEDIA_CAPS.images) {
                        throw new LunoraError("BAD_REQUEST", `referenceImages exceeds the cap of ${REFERENCE_MEDIA_CAPS.images}`);
                    }

                    for (const url of referenceImages) {
                        try {
                            // eslint-disable-next-line no-new
                            new URL(url);
                        } catch {
                            throw new LunoraError("BAD_REQUEST", "referenceImages contains a malformed URL");
                        }
                    }
                }

                // Before getAgentForUser: an unknown or hidden id would otherwise fall back to the chat model.
                const modelDefinition = requireEnabledModel(model, { mode: "image" }, "image generation");

                await assertOrganizationAllowsModel(context, {
                    modelId: modelDefinition.id,
                    organizationId: policyOrganizationId ?? organizationId,
                    ...(policyOrganizationUnknown && { organizationUnknown: true }),
                    threadId,
                    userId,
                });

                await assertPaidModel(context, userId, modelDefinition);

                const agent = await getAgentForUser(context, userId, model, undefined, undefined, undefined, { media: true });
                // An image model is called through its own client (`mediaModel`); a chat model that makes images (OpenRouter's) through the gateway.
                const { languageModel, mediaModel } = agent.options;

                if (!mediaModel && (!languageModel || typeof languageModel !== "object")) {
                    throw new LunoraError("BAD_REQUEST", "The model has neither an image client nor a language model");
                }

                const normalizedImageSize = normalizeImageSize(imageSize, modelDefinition);
                // The registry's provider, not the client's own name, which reports `fal.image`: no branch below would match it.
                const { id: modelId, provider } = modelDefinition;
                const { aspectRatio, size } = parseImageSizeParams(normalizedImageSize);

                // Enhance prompt with cinema settings if provided
                const enhancedPrompt = buildCinemaPrompt(prompt, cinemaSettings);
                // Create pending message to show user that generation is in progress
                // Use special text marker that Streamdown can detect and render with a loading animation
                // The job's own mark, the count this run asked for (the thread draws one skeleton cell per requested image) and who started it.
                // What the run was asked to do rides along (`chat/lib/media-run-stamp.ts`), so a tile of its result can be run again as it was.
                const placeholderStamp = runStampFor(mediaJobStamp(jobId), {
                    numImages: numberImages,
                    requestedAt,
                    run: { aspectRatio: normalizedImageSize, model, ...(referenceIds !== undefined && { referenceIds }), ...(seed !== undefined && { seed }) },
                    userId,
                });
                const { messageId: pendingMessageId } = await savePendingMediaMessage(agent, context, {
                    message: {
                        content: [{ text: "__IMAGE_GENERATING__", type: "text" }],
                        role: "assistant",
                    },
                    metadata: {
                        model,
                        providerMetadata: placeholderStamp,
                        status: "pending",
                    },
                    promptMessageId,
                    threadId,
                });
                // Stop (`chat/media-stop.ts`): asked before the provider is called and again before its result is stored.
                const stop = watchMediaStop(context, {
                    agent,
                    model,
                    pendingMessageId,
                    providerMetadata: placeholderStamp,
                    requestedAt,
                    run,
                    threadId,
                    userId,
                });
                const stoppedResult = { assets: [], modelId: model, prompt };

                // The chat files this run stored, so a result the reply does not take is not left behind.
                const storedFileIds: string[] = [];
                // The attach claims the recheck takes on the chats' owner shards; released once the provider has the references (`finally`).
                const referenceClaims: ReferenceClaim[] = [];
                const referenceRequestId = crypto.randomUUID();

                try {
                    // Stopped while it waited on the queue: no provider call, so the allowance unit comes back.
                    if (await stop.stopped()) {
                        await stop.settle();

                        return stoppedResult;
                    }

                    // The person's sensitive terms, when they also cover media (`mediaMaskFor`): the image model gets placeholders for them.
                    // Read inside the guard, after the pending row exists, so a failed read marks that row failed.
                    const mediaMask = await mediaMaskFor(context, { organizationId, threadId: threadId as Id<"threads">, userId });
                    const mediaPrompt = mediaMask?.mask(enhancedPrompt) ?? enhancedPrompt;
                    const maskedNegativePrompt = negativePrompt && (mediaMask?.mask(negativePrompt) ?? negativePrompt);

                    // Checked again here, after the queue delivered the job: a lock or grant change since the request must not reach the
                    // provider. Only a job that carries reference ids is checked: `/chat/media` sends them with its references and refuses
                    // references without them, while the image tool and the workflows pass their own URLs, which are not picker rows.
                    // What the provider receives: the URLs as sent, or for a checked job the bytes of each file, read after the holds are renewed
                    // (`referenceBytesForProvider`), so no signed URL reaches the provider.
                    let providerReferences = referenceImages;

                    if (referenceIds !== undefined) {
                        const storageKeys =
                            referenceImages !== undefined && referenceCheckedAt !== undefined
                                ? await referencesStillHeld(context, {
                                      claims: referenceClaims,
                                      referenceIds,
                                      referenceImages,
                                      requestedAt: referenceCheckedAt,
                                      requestId: referenceRequestId,
                                      threadId,
                                      userId,
                                  })
                                : null;

                        if (storageKeys === null || referenceImages === undefined) {
                            throw new LunoraError("NOT_FOUND", "File not found");
                        }

                        providerReferences = await referenceBytesForProvider(context.storage, referenceImages, storageKeys);
                    }

                    // Asked again right before the call: the recheck and the byte reads above take time, and the claims they took are released below.
                    if (await stop.stopped()) {
                        await stop.settle();

                        return stoppedResult;
                    }

                    let images: { mimeType?: string; uint8Array: Uint8Array }[] = [];
                    let warnings: any[] | undefined;
                    let providerMetadata: any;

                    // Build FAL reference-image fragment once. Only applied on the FAL
                    // path below — OpenRouter routes models (e.g. Gemini Flash Image)
                    // that take refs as inline image content parts, not as provider-
                    // level `image_url`/`image_urls`, so spreading FAL fields there is
                    // a no-op at best and a foot-gun at worst.
                    const referenceImageInput = buildFalReferenceImageInput(modelDefinition, providerReferences);

                    await beginProviderCall(run);

                    if (provider === "openrouter") {
                        const baseProviderOptions = {};
                        const imageConfig = aspectRatio ? { aspect_ratio: aspectRatio } : {};
                        const openrouterOptions = {
                            ...baseProviderOptions,
                            ...imageConfig,
                            modalities: ["image", "text"],
                            ...(maskedNegativePrompt && { negative_prompt: maskedNegativePrompt }),
                            ...(seed !== undefined && { seed }),
                        };

                        chatLogger.debug("[image_generation] Calling generateText x", numberImages, "with:", {
                            aspectRatio,
                            modelId,
                            numImages: numberImages,
                            prompt: prompt.slice(0, 100),
                        });

                        // Use parallel calls so each produces a unique image (a single call with
                        // "Generate N images:" in the prompt yields identical outputs).
                        const results = await Promise.all(
                            Array.from({ length: numberImages }, () =>
                                generateText({
                                    model: languageModel as LanguageModel,
                                    prompt: `Generate an image: ${mediaPrompt}`,
                                    providerOptions: { openrouter: openrouterOptions },
                                }),
                            ),
                        );

                        for (const result of results) {
                            // Primary source: result.files — AI SDK standard for file-producing models
                            const resultFiles = result.files;

                            if (resultFiles.length > 0) {
                                const extracted = resultFiles
                                    .filter((f) => f.mediaType.startsWith("image/"))
                                    .map((f) => {
                                        return { mimeType: f.mediaType, uint8Array: f.uint8Array };
                                    });

                                images.push(...extracted);
                            } else {
                                // Fallback: legacy OpenRouter response message content parts
                                const assistantMessage = result.response.messages.at(-1);
                                const imageContent = assistantMessage?.content;

                                if (imageContent) {
                                    const extracted = extractImagesFromOpenRouterResponse(imageContent);

                                    images.push(...extracted);
                                }
                            }

                            warnings = result.warnings;
                            providerMetadata = result.providerMetadata;
                        }

                        chatLogger.debug("[image_generation] Extracted", images.length, "image(s) total");
                    } else {
                        // The one cast of the client to the SDK's image model type (the registry's client is a newer spec version than `ai` takes).
                        const imageModel = mediaModel as unknown as ImageModelV2;
                        const providerName = provider;
                        const providerOptions: { image_url?: string; image_urls?: string[]; negative_prompt?: string } = {};

                        // Build provider-specific options
                        if (maskedNegativePrompt) {
                            providerOptions.negative_prompt = maskedNegativePrompt;
                        }

                        // FAL is the only provider with an `image_url`/`image_urls`
                        // contract on this path. Gating by providerName keeps a stale
                        // `maxReferenceImages` entry on a non-FAL registry row from
                        // leaking FAL-shaped fields into the wrong provider's call.
                        if (providerName === "fal") {
                            Object.assign(providerOptions, referenceImageInput);
                        }

                        const result = await aiGenerateImage({
                            model: imageModel,
                            prompt: mediaPrompt,
                            ...(size ? { size } : { aspectRatio }),
                            n: numberImages,
                            ...(seed !== undefined && { seed }),
                            // PNG where the provider takes a format: the marker cannot mark WebP (Art. 50(2)).
                            providerOptions: withPngOutput(
                                Object.keys(providerOptions).length > 0 ? { [providerName]: providerOptions } : {},
                                modelDefinition.provider,
                                modelDefinition.modelApiId,
                            ),
                        });

                        images = result.images || [];
                        warnings = result.warnings;
                        providerMetadata = result.providerMetadata;
                    }

                    // Stopped while the provider ran: the result is dropped, not stored and not shown, and the unit stays charged (it was used).
                    if (await stop.stopped()) {
                        await stop.settle();

                        return stoppedResult;
                    }

                    if (images.length === 0) {
                        throw new LunoraError("BAD_REQUEST", "No images generated");
                    }

                    // Store all generated images
                    const storedImages = await Promise.all(
                        images.map(async (image) => {
                            const { file, filePart, mediaType } = await storeGeneratedImage(context, image.uint8Array, image.mimeType || "image/png", {
                                threadId,
                                userId,
                            });

                            // Kept as each lands, so a later failure of the save still finds what was stored (`catch` below).
                            storedFileIds.push(file.fileId);

                            // The type the stored bytes actually have, not the provider's declaration.
                            return { file, filePart, mimeType: mediaType };
                        }),
                    );

                    // Serialize warnings to the format expected by the validator
                    const serializedWarnings = warnings?.map((warning) => {
                        if (warning.type === "unsupported-setting") {
                            return {
                                details: warning.details,
                                setting: String(warning.setting),
                                type: "unsupported-setting" as const,
                            };
                        }

                        return warning;
                    });

                    // Update the pending message with the final result
                    const { message: savedReply } = await agent.saveMessage(context, {
                        message: {
                            content: storedImages.map(({ filePart }) => filePart),
                            role: "assistant",
                        },
                        metadata: {
                            fileIds: storedImages.map(({ file }) => file.fileId),
                            model,
                            prompt,
                            providerMetadata: withRunRecord(providerMetadata, placeholderStamp),
                            warnings: serializedWarnings,
                        },
                        pendingMessageId,
                        threadId,
                    });

                    // A Stop that committed after the last check above: the save refused to write over the "Stopped" reply and attached none of
                    // the files, so they are taken back (`agent/client/tool-approval.ts`; a file a message counts is kept).
                    if (isStoppedMedia(savedReply.providerMetadata)) {
                        await discardUnsavedFiles(context, storedFileIds);

                        return stoppedResult;
                    }

                    context.log.event("chat.generate_image", { imageCount: storedImages.length, imageSize: normalizedImageSize, model });

                    return {
                        assets: storedImages.map(({ file, mimeType }) => {
                            return {
                                imageSize: normalizedImageSize,
                                imageUrl: file.url,
                                mimeType,
                            };
                        }),
                        modelId: model,
                        prompt,
                    };
                } catch (error) {
                    // No reply of this run will carry what it stored: a save that threw (a row that took them is kept by the discard).
                    await discardUnsavedFiles(context, storedFileIds);

                    // A run its person stopped ends as stopped, whatever stopped it from finishing: it was told to stop.
                    if (await stop.stopped().catch(() => false)) {
                        chatLogger.warn("[image_generation] A stopped run ended with an error:", error);
                        await stop.settle();

                        return stoppedResult;
                    }

                    // Mark pending message as failed if it exists
                    if (pendingMessageId) {
                        const errorMessage = error instanceof Error ? error.message : "Unknown error";

                        await agent.saveMessage(context, {
                            message: {
                                content: [{ text: `*Image generation failed: ${errorMessage}*`, type: "text" }],
                                role: "assistant",
                            },
                            metadata: {
                                error: errorMessage,
                                model,
                                providerMetadata: withoutRunBy(placeholderStamp),
                                status: "failed",
                            },
                            pendingMessageId,
                            threadId,
                        });
                    }

                    chatLogger.error("[cvx][image_generation] Error generating image:", error);
                    throw new LunoraError("BAD_REQUEST", `Failed to generate image: ${error instanceof Error ? error.message : "Unknown error"}`);
                } finally {
                    await releaseReferenceClaims(referenceClaims, referenceRequestId);
                }
            } catch (error) {
                await run.refundUnused();

                throw error;
            }
        },
    );

export const generateAudio = internalAction
    .input({
        /** What `/chat/media` charged for this run, so a Stop before the provider's call gives it back (`chat/lib/media-stop-job.ts`). */
        charge: v.optional(vChargeReceipt),
        /** Set by `lib/job-once.ts:runJobOnce` on the jobs queue; stamped on the pending row so a dead delivery's row can be failed (`chat/media-abandon.ts`). */
        jobId: v.optional(v.string()),
        model: v.string(),
        organizationId: v.optional(v.union(v.string().max(MAX_LENGTH.id), v.null())),
        /** The organization the run started in, read by the server: only its model list is judged by it, never billing or the plan gate. */
        policyOrganizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        /** The sign-in could not be placed (`/chat/media`): a chat with no organization of its own is refused, never judged personal. */
        policyOrganizationUnknown: v.optional(v.literal(true)),
        prompt: v.string(),
        /** The prompt this is a reply to. Set by `/chat/media`, so a regenerate becomes a sibling reply (`agent/branch-tree.ts`). */
        promptMessageId: v.optional(v.id("messages")),
        /** When `/chat/media` took the request: a Stop of the chat at or after it ends this job (`chat/media-stop.ts`). Absent: nobody can stop it. */
        requestedAt: v.optional(v.number()),
        threadId: v.string(),
        userId: v.string(),
        voice: v.optional(v.string()),
    })
    .output(
        v.object({
            assets: v.array(
                v.object({
                    audioUrl: v.string(),
                    mimeType: v.string(),
                }),
            ),
            modelId: v.string(),
            prompt: v.string(),
        }),
    )
    .action(
        async ({
            args: {
                charge,
                jobId,
                model,
                organizationId,
                policyOrganizationId,
                policyOrganizationUnknown,
                prompt,
                promptMessageId,
                requestedAt,
                threadId,
                userId,
                voice,
            },
            ctx: context,
        }) => {
            const run = mediaRunRefund(context, { charge, jobId, userId });

            try {
                requireEnabledModel(model, WORKFLOW_KIND_ACCEPTS.tts, "text-to-speech");
                await assertOrganizationAllowsModel(context, {
                    modelId: model,
                    organizationId: policyOrganizationId ?? organizationId,
                    ...(policyOrganizationUnknown && { organizationUnknown: true }),
                    threadId,
                    userId,
                });
                const agent = await getAgentForUser(context, userId, model, undefined, undefined, undefined, { media: true });
                const { mediaModel } = agent.options;

                if (!mediaModel) {
                    throw new LunoraError("BAD_REQUEST", "The model has no speech client");
                }

                // Create pending message to show user that generation is in progress
                const placeholderStamp = runStampFor(mediaJobStamp(jobId), { requestedAt, run: { model }, userId });
                const { messageId: pendingMessageId } = await savePendingMediaMessage(agent, context, {
                    message: {
                        content: [{ text: "__AUDIO_GENERATING__", type: "text" }],
                        role: "assistant",
                    },
                    metadata: {
                        model,
                        providerMetadata: placeholderStamp,
                        status: "pending",
                    },
                    promptMessageId,
                    threadId,
                });
                // Stop (`chat/media-stop.ts`): asked before the provider is called and again before its result is stored.
                const stop = watchMediaStop(context, {
                    agent,
                    model,
                    pendingMessageId,
                    providerMetadata: placeholderStamp,
                    requestedAt,
                    run,
                    threadId,
                    userId,
                });
                const stoppedResult = { assets: [], modelId: model, prompt };
                // The chat file this run stored, so a result the reply does not take is not left behind.
                const storedFileIds: string[] = [];

                try {
                    if (await stop.stopped()) {
                        await stop.settle();

                        return stoppedResult;
                    }

                    // The person's sensitive terms, when they also cover media (`mediaMaskFor`): the voice reads placeholders for them.
                    const mediaMask = await mediaMaskFor(context, { organizationId, threadId: threadId as Id<"threads">, userId });

                    // Asked again right before the call: the read above takes time, and a stop that landed in it must not reach the provider.
                    if (await stop.stopped()) {
                        await stop.settle();

                        return stoppedResult;
                    }

                    // The one cast of the client to the SDK's speech model type (the registry's client is a newer spec version than `ai` takes).
                    const speechModel = mediaModel as unknown as SpeechModel;

                    await beginProviderCall(run);

                    const result = await experimental_generateSpeech({
                        model: speechModel,
                        text: mediaMask?.mask(prompt) ?? prompt,
                        ...(voice && { voice }),
                    });

                    // Stopped while the provider ran: the result is dropped, not stored and not shown, and the unit stays charged (it was used).
                    if (await stop.stopped()) {
                        await stop.settle();

                        return stoppedResult;
                    }

                    if (!result.audio || result.audio.uint8Array.length === 0) {
                        throw new LunoraError("BAD_REQUEST", "No audio generated");
                    }

                    // GeneratedAudioFile has mediaType (from GeneratedFile) and format properties
                    const mimeType = result.audio.mediaType || `audio/${result.audio.format || "mpeg"}`;
                    const blob = bytesToBlob(result.audio.uint8Array, mimeType);
                    const { file, filePart } = await storeFile(context, blob, { threadId, userId });

                    storedFileIds.push(file.fileId);

                    // Serialize warnings
                    const serializedWarnings = result.warnings?.map((warning: any) => {
                        if (warning.type === "unsupported-setting") {
                            return {
                                details: warning.details,
                                setting: String(warning.setting),
                                type: "unsupported-setting" as const,
                            };
                        }

                        return warning;
                    });

                    // Update the pending message with the final result
                    const { message: savedReply } = await agent.saveMessage(context, {
                        message: {
                            content: [filePart],
                            role: "assistant",
                        },
                        metadata: {
                            fileIds: [file.fileId],
                            model,
                            providerMetadata: withRunRecord(result.providerMetadata, placeholderStamp),
                            warnings: serializedWarnings,
                        },
                        pendingMessageId,
                        threadId,
                    });

                    // A Stop that committed after the last check: the save refused to write over the "Stopped" reply, so the file is taken back.
                    if (isStoppedMedia(savedReply.providerMetadata)) {
                        await discardUnsavedFiles(context, storedFileIds);

                        return stoppedResult;
                    }

                    return {
                        assets: [
                            {
                                audioUrl: file.url,
                                mimeType,
                            },
                        ],
                        modelId: model,
                        prompt,
                    };
                } catch (error) {
                    await discardUnsavedFiles(context, storedFileIds);

                    // A run its person stopped ends as stopped, whatever stopped it from finishing: it was told to stop.
                    if (await stop.stopped().catch(() => false)) {
                        chatLogger.warn("[audio_generation] A stopped run ended with an error:", error);
                        await stop.settle();

                        return stoppedResult;
                    }

                    // Mark pending message as failed
                    if (pendingMessageId) {
                        const errorMessage = error instanceof Error ? error.message : "Unknown error";

                        await agent.saveMessage(context, {
                            message: {
                                content: [{ text: `*Audio generation failed: ${errorMessage}*`, type: "text" }],
                                role: "assistant",
                            },
                            metadata: {
                                error: errorMessage,
                                model,
                                providerMetadata: withoutRunBy(placeholderStamp),
                                status: "failed",
                            },
                            pendingMessageId,
                            threadId,
                        });
                    }

                    chatLogger.error("[cvx][audio_generation] Error generating audio:", error);
                    throw new LunoraError("BAD_REQUEST", `Failed to generate audio: ${error instanceof Error ? error.message : "Unknown error"}`);
                }
            } catch (error) {
                await run.refundUnused();

                throw error;
            }
        },
    );

/** The options both video actions take. Each is sent only when the endpoint has the input (`fal-video-inputs.ts`). */
const videoOptionFields = {
    /** Sent only when the endpoint has a `generate_audio` input. */
    generateAudio: v.optional(v.boolean()),
    /** Sent only when the endpoint has a `resolution` input and accepts the value. */
    resolution: v.optional(v.string().max(MAX_LENGTH.short)),
};

/**
 * The video actions' paid-plan gate, shared by both. Reads the run's plan once: `organizationId` is the
 * workflow run's account (the active organization, or `null` for a personal run), omitted for a run with no
 * session (chat, the chat video tool), which counts the user's plan in any organization. Returns whether the
 * plan is paid, which also lifts the free resolution cap. Enforced here, not only where runs start, because
 * chat, the chat video tool and workflows all reach these actions.
 */
const gateVideoPlan = async (
    context: ActionContext,
    definition: ModelDefinition,
    userId: string,
    organizationId: string | null | undefined,
): Promise<boolean> => {
    const plan = await readRunPlan(context, userId, organizationId);

    if (!(await canRunPaidModel(context, userId, definition, plan))) {
        throw new LunoraError("FORBIDDEN", paidModelRefusal(definition.name ?? definition.id, byokPaysFor(definition)));
    }

    return plan.isAdmin || plan.plan === "premium";
};

export const generateVideo = internalAction
    .input({
        ...videoOptionFields,
        aspectRatio: v.optional(v.string()),
        /** What `/chat/media` charged for this run, so a Stop before the provider's call gives it back (`chat/lib/media-stop-job.ts`). */
        charge: v.optional(vChargeReceipt),
        cinemaSettings: v.optional(vCinemaSettings),
        duration: v.optional(v.number()),
        /** Set by `lib/job-once.ts:runJobOnce` on the jobs queue; stamped on the pending row so a dead delivery's row can be failed (`chat/media-abandon.ts`). */
        jobId: v.optional(v.string()),
        model: v.string(),
        /** The workflow run's account: its active organization, or `null` for a personal run. Omitted: any organization (`gateVideoPlan`). */
        organizationId: v.optional(v.union(v.string().max(MAX_LENGTH.id), v.null())),
        /** The organization the run started in, read by the server: only its model list is judged by it, never billing or the plan gate. */
        policyOrganizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        /** The sign-in could not be placed (`/chat/media`): a chat with no organization of its own is refused, never judged personal. */
        policyOrganizationUnknown: v.optional(v.literal(true)),
        prompt: v.string(),
        /** The prompt this is a reply to. Set by `/chat/media`, so a regenerate becomes a sibling reply (`agent/branch-tree.ts`). */
        promptMessageId: v.optional(v.id("messages")),
        referenceAudioUrls: v.optional(
            v.array(v.string().max(MAX_LENGTH.url)).check((value) => value.length <= REFERENCE_MEDIA_CAPS.audios, { message: "Too many reference files" }),
        ),
        referenceVideoUrls: v.optional(
            v.array(v.string().max(MAX_LENGTH.url)).check((value) => value.length <= REFERENCE_MEDIA_CAPS.videos, { message: "Too many reference files" }),
        ),
        /** When `/chat/media` took the request: a Stop of the chat at or after it ends this job (`chat/media-stop.ts`). Absent: nobody can stop it. */
        requestedAt: v.optional(v.number()),
        startFrameUrl: v.optional(v.string()),
        threadId: v.string(),
        userId: v.string(),
    })
    .output(
        v.object({
            assets: v.array(
                v.object({
                    /** The stored clip (`chatFiles`): a persisted run output re-signs it by id after the URL expires. */
                    fileId: v.optional(v.string()),
                    mimeType: v.string(),
                    videoUrl: v.string(),
                }),
            ),
            modelId: v.string(),
            prompt: v.string(),
        }),
    )
    .action(async ({ args, ctx: context }) => {
        const {
            aspectRatio,
            charge,
            cinemaSettings,
            duration,
            jobId,
            model,
            organizationId,
            policyOrganizationId,
            policyOrganizationUnknown,
            prompt,
            promptMessageId,
            referenceAudioUrls,
            referenceVideoUrls,
            requestedAt,
            startFrameUrl,
            threadId,
            userId,
        } = args;
        const run = mediaRunRefund(context, { charge, jobId, userId });

        try {
            const modelDefinition = requireEnabledModel(model, { mode: "video" }, "video generation");

            await assertOrganizationAllowsModel(context, {
                modelId: modelDefinition.id,
                organizationId: policyOrganizationId ?? organizationId,
                ...(policyOrganizationUnknown && { organizationUnknown: true }),
                threadId,
                userId,
            });

            if (!TEXT_TO_VIDEO_PROVIDERS.includes(modelDefinition.provider)) {
                throw new LunoraError("BAD_REQUEST", `Video generation not supported for provider: ${modelDefinition.provider}`);
            }

            if (startFrameUrl && !modelDefinition.supportsImageToVideo) {
                throw new LunoraError(
                    "BAD_REQUEST",
                    `Model ${model} does not support image-to-video. Pick an I2V model (e.g. fal-ai/kling-video/v1.5/pro/image-to-video).`,
                );
            }

            const agent = await getAgentForUser(context, userId, model, undefined, undefined, undefined, { media: true });

            // Create pending message to show user that generation is in progress
            const placeholderStamp = runStampFor(mediaJobStamp(jobId), {
                requestedAt,
                run: { ...(aspectRatio !== undefined && { aspectRatio }), ...(duration !== undefined && { duration }), model },
                userId,
            });
            const { messageId: pendingMessageId } = await savePendingMediaMessage(agent, context, {
                message: {
                    content: [{ text: "__VIDEO_GENERATING__", type: "text" }],
                    role: "assistant",
                },
                metadata: {
                    model,
                    providerMetadata: placeholderStamp,
                    status: "pending",
                },
                promptMessageId,
                threadId,
            });
            // Stop (`chat/media-stop.ts`): asked before the provider is called and again before its clip is stored.
            const stop = watchMediaStop(context, { agent, model, pendingMessageId, providerMetadata: placeholderStamp, requestedAt, run, threadId, userId });
            const stoppedResult = { assets: [], modelId: model, prompt };
            // The chat file this run stored, so a result the reply does not take is not left behind.
            const storedFileIds: string[] = [];

            try {
                // Stopped while it waited on the queue: no provider call, so the allowance unit comes back.
                if (await stop.stopped()) {
                    await stop.settle();

                    return stoppedResult;
                }

                // Inside the try so the pending row above is marked failed with the reason, not left spinning.
                const paidPlan = await gateVideoPlan(context, modelDefinition, userId, organizationId);

                // Enhance prompt with cinema settings if provided
                const enhancedPrompt = buildCinemaPrompt(prompt, cinemaSettings);
                // The person's sensitive terms, when they also cover media (`mediaMaskFor`): the video model gets placeholders for them.
                const mediaMask = await mediaMaskFor(context, { organizationId, threadId: threadId as Id<"threads">, userId });
                // eslint-disable-next-line unicorn/no-declarations-before-early-exit -- the stop check belongs after the preparation it guards
                const mediaPrompt = mediaMask?.mask(enhancedPrompt) ?? enhancedPrompt;

                // Asked again right before the call: the plan read and the masking above take time, and a stop that landed in them must not reach
                // the provider.
                if (await stop.stopped()) {
                    await stop.settle();

                    return stoppedResult;
                }

                let videoData: { mimeType?: string; uint8Array: Uint8Array } | null = null;
                let warnings: any[] | undefined;
                let providerMetadata: any;

                if (modelDefinition.provider === "fal") {
                    const falApiKey = process.env.FAL_API_KEY;

                    if (!falApiKey) {
                        throw new LunoraError("BAD_REQUEST", "FAL_API_KEY not configured");
                    }

                    const endpoint = modelDefinition.modelApiId ?? model;
                    const premium = exceedsFreePlanCap(modelDefinition.modelApiId, args.resolution) && paidPlan;
                    const referenceInput = buildFalReferenceVideoInput(modelDefinition, { referenceAudioUrls, referenceVideoUrls, startFrameUrl });
                    const falInput: FalRequestInput = { prompt: mediaPrompt, ...referenceInput, ...falVideoOptionInput(modelDefinition, args, premium) };

                    // An image-only endpoint needs the start frame, whichever field it takes it under.
                    const startFrameSent = startFrameUrl !== undefined && Object.values(referenceInput).flat().includes(startFrameUrl);

                    if (modelDefinition.supportsImageToVideo && !modelDefinition.supportsTextToVideo && !startFrameSent) {
                        throw new LunoraError("BAD_REQUEST", `Model ${model} requires a startFrameUrl or reference image (image-to-video only).`);
                    }

                    if (aspectRatio && aspectRatio !== "auto" && falAcceptsAspectRatio(modelDefinition)) {
                        falInput.aspect_ratio = aspectRatio;
                    }

                    const falDuration = falDurationInput(modelDefinition, duration);

                    if (falDuration !== undefined) {
                        falInput.duration = falDuration;
                    }

                    await beginProviderCall(run);

                    const falResult = await callFalApi<Parameters<typeof resolveFalVideoUrl>[0]>(endpoint, falInput, falApiKey);

                    const resolvedVideo = resolveFalVideoUrl(falResult);

                    if (!resolvedVideo) {
                        throw new LunoraError("BAD_REQUEST", "FAL response did not include a video URL");
                    }

                    const videoResponse = await fetchWithDeadline(resolvedVideo.url, { timeoutMs: FETCH_TIMEOUT_LONG_MS });

                    if (!videoResponse.ok) {
                        await videoResponse.body?.cancel();

                        throw new LunoraError("BAD_REQUEST", `Failed to download generated video: ${videoResponse.status}`);
                    }

                    const videoBuffer = await videoResponse.arrayBuffer();

                    videoData = {
                        mimeType: resolvedVideo.contentType,
                        uint8Array: new Uint8Array(videoBuffer),
                    };
                    providerMetadata = { fal: { endpoint } };
                } else if (modelDefinition.provider === "openrouter") {
                    const { languageModel } = agent.options;

                    if (!languageModel || typeof languageModel !== "object") {
                        throw new LunoraError("BAD_REQUEST", "The model has no language model");
                    }

                    const baseProviderOptions = {};
                    const videoConfig: { aspect_ratio?: typeof aspectRatio; duration?: typeof duration } = {};

                    if (aspectRatio) {
                        videoConfig.aspect_ratio = aspectRatio;
                    }

                    if (duration !== undefined) {
                        videoConfig.duration = duration;
                    }

                    await beginProviderCall(run);

                    const result = await generateText({
                        model: languageModel as LanguageModel,
                        prompt: mediaPrompt,
                        providerOptions: {
                            openrouter: {
                                ...baseProviderOptions,
                                modalities: ["video", "text"],
                                ...(Object.keys(videoConfig).length > 0 && { video_config: videoConfig }),
                            },
                        },
                    });

                    // Extract video from response (similar to image extraction)
                    const assistantMessage = result.response.messages.at(-1);
                    const responseContent = assistantMessage?.content;

                    if (Array.isArray(responseContent)) {
                        for (const part of responseContent) {
                            if (part.type !== "file") {
                                continue;
                            }

                            // AI SDK v5+ renamed `FilePart.mimeType` to `mediaType`; still
                            // accept the legacy key so a provider passthrough keeps working.
                            const mediaType = part.mediaType ?? (part as { mimeType?: string }).mimeType;

                            // Only inline base64 payloads can be decoded here; a URL/binary
                            // part is handled by the FAL path below.
                            if (!mediaType?.startsWith("video/") || typeof part.data !== "string") {
                                continue;
                            }

                            const uint8Array = Uint8Array.from(atob(part.data), (c) => c.codePointAt(0) ?? 0);

                            videoData = { mimeType: mediaType, uint8Array };
                            break;
                        }
                    }

                    warnings = result.warnings;
                    providerMetadata = result.providerMetadata;
                } else {
                    throw new LunoraError("BAD_REQUEST", `Video generation not supported for provider: ${modelDefinition.provider}`);
                }

                // Stopped while the provider ran: the clip is dropped, not stored and not shown, and the unit stays charged (it was used).
                if (await stop.stopped()) {
                    await stop.settle();

                    return stoppedResult;
                }

                if (!videoData) {
                    throw new LunoraError("BAD_REQUEST", "No video generated");
                }

                const mimeType = videoData.mimeType || "video/mp4";
                const blob = bytesToBlob(videoData.uint8Array, mimeType);
                // The clip is paid for once it is generated. A store that keeps failing is reported, so it can be followed up.
                const { file, filePart } = await retryClipStore(() => storeFile(context, blob, { threadId, userId }), {
                    attempts: 3,
                    onGiveUp: (error) => {
                        context.log.event("workflow.video_clip_not_stored", {
                            error: error instanceof Error ? error.message : String(error),
                            modelId: model,
                            provider: modelDefinition.provider,
                        });
                    },
                });

                storedFileIds.push(file.fileId);

                // Serialize warnings
                const serializedWarnings = warnings?.map((warning: any) => {
                    if (warning.type === "unsupported-setting") {
                        return {
                            details: warning.details,
                            setting: String(warning.setting),
                            type: "unsupported-setting" as const,
                        };
                    }

                    return warning;
                });

                // Update the pending message with the final result
                const { message: savedReply } = await agent.saveMessage(context, {
                    message: {
                        content: [filePart],
                        role: "assistant",
                    },
                    metadata: {
                        fileIds: [file.fileId],
                        model,
                        providerMetadata: withRunRecord(providerMetadata, placeholderStamp),
                        warnings: serializedWarnings,
                    },
                    pendingMessageId,
                    threadId,
                });

                // A Stop that committed after the last check: the save refused to write over the "Stopped" reply, so the clip is taken back.
                if (isStoppedMedia(savedReply.providerMetadata)) {
                    await discardUnsavedFiles(context, storedFileIds);

                    return stoppedResult;
                }

                context.log.event("chat.generate_video", { mimeType, model });

                return {
                    assets: [
                        {
                            fileId: file.fileId,
                            mimeType,
                            videoUrl: file.url,
                        },
                    ],
                    modelId: model,
                    prompt,
                };
            } catch (error) {
                await discardUnsavedFiles(context, storedFileIds);

                // A run its person stopped ends as stopped, whatever stopped it from finishing: it was told to stop.
                if (await stop.stopped().catch(() => false)) {
                    chatLogger.warn("[video_generation] A stopped run ended with an error:", error);
                    await stop.settle();

                    return stoppedResult;
                }

                // Mark pending message as failed
                if (pendingMessageId) {
                    const errorMessage = error instanceof Error ? error.message : "Unknown error";

                    await agent.saveMessage(context, {
                        message: {
                            content: [{ text: `*Video generation failed: ${errorMessage}*`, type: "text" }],
                            role: "assistant",
                        },
                        metadata: {
                            error: errorMessage,
                            model,
                            providerMetadata: withoutRunBy(placeholderStamp),
                            status: "failed",
                        },
                        pendingMessageId,
                        threadId,
                    });
                }

                chatLogger.error("[cvx][video_generation] Error generating video:", error);
                throw new LunoraError("BAD_REQUEST", `Failed to generate video: ${error instanceof Error ? error.message : "Unknown error"}`);
            }
        } catch (error) {
            await run.refundUnused();

            throw error;
        }
    });

// =====================================================================// Music Generation Action (fal.ai)
// =====================================================================
/**
 * Submit a music render to FAL's queue API and poll until completion.
 * Music endpoints take a flat input body (no `{ input: ... }` wrapper),
 * unlike the `callFalApi` helper used by image/video generation.
 */
const runFalMusicGeneration = async (
    endpoint: string,
    inputs: FalRequestInput,
    apiKey: string,
): Promise<{ bytes: Uint8Array; mimeType: string; sampleRate?: number }> => {
    const submitResponse = await fetchWithDeadline(`https://queue.fal.run/${endpoint}`, {
        body: JSON.stringify(inputs),
        headers: {
            Authorization: `Key ${apiKey}`,
            "Content-Type": "application/json",
        },
        method: "POST",
    });

    if (!submitResponse.ok) {
        const text = await submitResponse.text().catch(() => "");

        throw new Error(`FAL submit failed (${submitResponse.status}): ${text.slice(0, 500)}`);
    }

    const submit = (await submitResponse.json()) as { response_url?: string; status_url?: string };

    if (!submit.status_url || !submit.response_url) {
        throw new Error("FAL submit returned malformed response (missing status_url / response_url)");
    }

    // 5-minute cap matches the gateway-side renderer.
    const deadline = Date.now() + 5 * 60 * 1000;

    while (Date.now() < deadline) {
        const statusResponse = await fetchWithDeadline(submit.status_url, {
            headers: { Authorization: `Key ${apiKey}` },
        });

        if (!statusResponse.ok) {
            const text = await statusResponse.text().catch(() => "");

            throw new Error(`FAL status poll failed (${statusResponse.status}): ${text.slice(0, 200)}`);
        }

        const status = (await statusResponse.json()) as { status?: string };

        if (status.status === "COMPLETED") {
            const resultResponse = await fetchWithDeadline(submit.response_url, {
                headers: { Authorization: `Key ${apiKey}` },
            });

            if (!resultResponse.ok) {
                await resultResponse.body?.cancel();

                throw new Error(`FAL response fetch failed: ${resultResponse.status}`);
            }

            const result = (await resultResponse.json()) as FalAudioResponse;
            const audio = extractFalAudioUrl(result);

            if (!audio) {
                throw new Error("FAL music response missing audio.url / audio_file.url");
            }

            const bytesResponse = await fetchWithDeadline(audio.url, { timeoutMs: FETCH_TIMEOUT_LONG_MS });

            if (!bytesResponse.ok) {
                await bytesResponse.body?.cancel();

                throw new Error(`FAL audio download failed: ${bytesResponse.status}`);
            }

            const buffer = await bytesResponse.arrayBuffer();

            return {
                bytes: new Uint8Array(buffer),
                mimeType: audio.contentType ?? bytesResponse.headers.get("content-type") ?? "audio/wav",
                sampleRate: audio.sampleRate,
            };
        }

        if (status.status === "FAILED" || status.status === "CANCELLED") {
            throw new Error(`FAL music render ${status.status.toLowerCase()}`);
        }

        await new Promise<void>((resolve) => {
            setTimeout(resolve, 2000);
        });
    }

    throw new Error("FAL music render timed out");
};

export const generateMusic = internalAction
    .input({
        duration: v.optional(v.number()),
        model: v.string(),
        negativePrompt: v.optional(v.string()),
        organizationId: v.optional(v.union(v.string().max(MAX_LENGTH.id), v.null())),
        prompt: v.string(),
        threadId: v.string(),
        userId: v.string(),
    })
    .output(
        v.object({
            assets: v.array(
                v.object({
                    audioUrl: v.string(),
                    mimeType: v.string(),
                }),
            ),
            modelId: v.string(),
            prompt: v.string(),
        }),
    )
    .action(async ({ args: { duration, model, negativePrompt, organizationId, prompt, threadId, userId }, ctx: context }) => {
        const modelDefinition = requireEnabledModel(model, { mode: "music" }, "music generation");

        await assertOrganizationAllowsModel(context, { modelId: modelDefinition.id, organizationId, threadId, userId });

        if (modelDefinition.provider !== "fal") {
            throw new LunoraError("BAD_REQUEST", `Music generation not supported for provider: ${modelDefinition.provider}`);
        }

        const falApiKey = process.env.FAL_API_KEY;

        if (!falApiKey) {
            throw new LunoraError("BAD_REQUEST", "FAL_API_KEY not configured");
        }

        // The person's sensitive terms, when they also cover media (`mediaMaskFor`): the music model gets placeholders for them.
        const mediaMask = await mediaMaskFor(context, { organizationId, threadId, userId });
        const masked = (text: string): string => mediaMask?.mask(text) ?? text;

        const agent = await getAgentForUser(context, userId, model);

        const { messageId: pendingMessageId } = await agent.saveMessage(context, {
            message: {
                content: [{ text: "__MUSIC_GENERATING__", type: "text" }],
                role: "assistant",
            },
            metadata: {
                model,
                status: "pending",
            },
            threadId,
        });

        try {
            const endpoint = modelDefinition.modelApiId ?? model;
            const inputs: FalRequestInput = { prompt: masked(prompt) };

            if (negativePrompt && modelDefinition.supportsNegativePrompt) {
                inputs.negative_prompt = masked(negativePrompt);
            }

            // Honour the model's max-duration cap silently rather than 422'ing.
            if (duration !== undefined) {
                const maxDuration = modelDefinition.maxMusicDurationSeconds;
                const clamped = maxDuration && maxDuration > 0 ? Math.min(duration, maxDuration) : duration;

                inputs.seconds_total = clamped;
            }

            const audio = await runFalMusicGeneration(endpoint, inputs, falApiKey);
            const blob = bytesToBlob(audio.bytes, audio.mimeType);
            const { file, filePart } = await storeFile(context, blob, { threadId, userId });

            await agent.saveMessage(context, {
                message: {
                    content: [filePart],
                    role: "assistant",
                },
                metadata: {
                    fileIds: [file.fileId],
                    model,
                    providerMetadata: { fal: { endpoint, sampleRate: audio.sampleRate } },
                },
                pendingMessageId,
                threadId,
            });

            return {
                assets: [{ audioUrl: file.url, mimeType: audio.mimeType }],
                modelId: model,
                prompt,
            };
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : "Unknown error";

            if (pendingMessageId) {
                await agent.saveMessage(context, {
                    message: {
                        content: [{ text: `*Music generation failed: ${errorMessage}*`, type: "text" }],
                        role: "assistant",
                    },
                    metadata: {
                        error: errorMessage,
                        model,
                        status: "failed",
                    },
                    pendingMessageId,
                    threadId,
                });
            }

            chatLogger.error("[cvx][music_generation] Error generating music:", error);
            throw new LunoraError("BAD_REQUEST", `Failed to generate music: ${errorMessage}`);
        }
    });

// =====================================================================// Image Transformation Actions (fal.ai)
// =====================================================================
/**
 * Helper to call fal.ai REST API directly.
 */
const callFalApi = async <T>(endpoint: string, input: FalRequestInput, apiKey: string): Promise<T> => {
    const response = await fetchWithDeadline(`https://queue.fal.run/${endpoint}`, {
        body: JSON.stringify({ input }),
        headers: {
            Authorization: `Key ${apiKey}`,
            "Content-Type": "application/json",
        },
        method: "POST",
    });

    if (!response.ok) {
        const error = await response.text();

        throw new Error(`fal.ai API error: ${error}`);
    }

    // `Response.json()` is `Promise<unknown>` — every field read off it was an
    // error. These two shapes are the only parts of fal.ai's queue protocol this
    // function reads; the payload itself stays `T`, supplied by the caller.
    const result = (await response.json()) as { request_id?: string };

    // fal.ai returns a request_id for async operations, poll for result
    if (result.request_id) {
        return pollFalResult<T>(endpoint, result.request_id, apiKey);
    }

    return result as T;
};

/** The fields fal.ai's `/status` endpoint returns that we act on. */
interface FalQueueStatus {
    error?: string;
    status?: string;
}

const pollFalResult = async <T>(endpoint: string, requestId: string, apiKey: string, maxAttempts = 60): Promise<T> => {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
        const response = await fetchWithDeadline(`https://queue.fal.run/${endpoint}/requests/${requestId}/status`, {
            headers: { Authorization: `Key ${apiKey}` },
        });

        const status = (await response.json()) as FalQueueStatus;

        if (status.status === "COMPLETED") {
            const resultResponse = await fetchWithDeadline(`https://queue.fal.run/${endpoint}/requests/${requestId}`, {
                headers: { Authorization: `Key ${apiKey}` },
            });

            return resultResponse.json() as Promise<T>;
        }

        if (status.status === "FAILED") {
            throw new Error(`fal.ai request failed: ${status.error ?? "Unknown error"}`);
        }

        // Wait 1 second between polls
        await new Promise((resolve) => {
            setTimeout(resolve, 1000);
        });
    }

    throw new Error("fal.ai request timed out");
};

export const generateImg2Img = internalAction
    .input({
        imageUrl: v.string(),
        model: v.optional(v.string()),
        negativePrompt: v.optional(v.string()),
        organizationId: v.optional(v.union(v.string().max(MAX_LENGTH.id), v.null())),
        prompt: v.optional(v.string()),
        strength: v.optional(v.number()),
        threadId: v.string(),
        userId: v.string(),
    })
    .output(
        v.object({
            imageUrl: v.string(),
            mimeType: v.string(),
            model: v.string(),
        }),
    )
    .action(async ({ args: { imageUrl, model, negativePrompt, organizationId, prompt, strength, threadId, userId }, ctx: context }) => {
        const mediaMask = await mediaMaskFor(context, { organizationId, threadId: threadId as Id<"threads">, userId });
        const masked = (text: string): string => mediaMask?.mask(text) ?? text;
        const falApiKey = process.env.FAL_API_KEY;

        if (!falApiKey) {
            throw new LunoraError("BAD_REQUEST", "FAL_API_KEY not configured");
        }

        // The node's model, or its kind's default when unset. Refused before any FAL call.
        const modelId = resolveWorkflowModel("img2img", model);
        const modelDefinition = requireEnabledModel(modelId, WORKFLOW_KIND_ACCEPTS.img2img, "image-to-image");

        await assertOrganizationAllowsModel(context, { modelId: modelDefinition.id, organizationId, threadId, userId });

        await assertPaidModel(context, userId, modelDefinition);

        // Use modelApiId as the actual fal.ai endpoint
        const endpoint = modelDefinition.modelApiId ?? modelId;

        chatLogger.debug("[cvx][img2img] Starting transformation", { endpoint, modelId, prompt, strength });

        const input: FalRequestInput = {
            image_url: imageUrl,
            strength: strength ?? 0.75,
        };

        if (prompt) {
            input.prompt = masked(prompt);
        }

        if (negativePrompt && modelDefinition.supportsNegativePrompt) {
            input.negative_prompt = masked(negativePrompt);
        }

        const result = await callFalApi<{ images: { content_type?: string; url: string }[] }>(endpoint, input, falApiKey);

        if (!result.images || result.images.length === 0) {
            throw new LunoraError("BAD_REQUEST", "No images generated");
        }

        // Store the generated image. Bound once: `result.images[0]` is
        // possibly-undefined under `noUncheckedIndexedAccess`, and the emptiness
        // check above does not narrow a repeated index expression.
        const [generatedImage] = result.images;
        const imageResponse = await fetchWithDeadline(generatedImage!.url, { timeoutMs: FETCH_TIMEOUT_LONG_MS });
        const imageBlob = await imageResponse.blob();

        const { file, mediaType } = await storeGeneratedImage(context, new Uint8Array(await imageBlob.arrayBuffer()), imageBlob.type || "image/png", {
            threadId,
            userId,
        });

        return {
            imageUrl: file.url,
            mimeType: mediaType,
            model: modelId,
        };
    });

export const generateUpscale = internalAction
    .input({
        enhanceDetails: v.optional(v.boolean()),
        enhanceFace: v.optional(v.boolean()),
        imageUrl: v.string(),
        model: v.optional(v.string()),
        organizationId: v.optional(v.union(v.string().max(MAX_LENGTH.id), v.null())),
        scale: v.optional(v.number()),
        threadId: v.string(),
        userId: v.string(),
    })
    .output(
        v.object({
            imageUrl: v.string(),
            mimeType: v.string(),
            model: v.string(),
            scale: v.number(),
        }),
    )
    .action(async ({ args: { enhanceDetails, enhanceFace, imageUrl, model, organizationId, scale, threadId, userId }, ctx: context }) => {
        const falApiKey = process.env.FAL_API_KEY;

        if (!falApiKey) {
            throw new LunoraError("BAD_REQUEST", "FAL_API_KEY not configured");
        }

        // The node's model, or its kind's default when unset. Refused before any FAL call.
        const modelId = resolveWorkflowModel("upscale", model);
        const modelDefinition = requireEnabledModel(modelId, WORKFLOW_KIND_ACCEPTS.upscale, "upscale");

        await assertOrganizationAllowsModel(context, { modelId: modelDefinition.id, organizationId, threadId, userId });

        await assertPaidModel(context, userId, modelDefinition);

        // Validate scale factor against model capabilities
        const requestedScale = scale ?? 2;

        if (modelDefinition.upscaleFactors && !modelDefinition.upscaleFactors.includes(requestedScale)) {
            throw new LunoraError(
                "BAD_REQUEST",
                `Model ${modelId} does not support ${requestedScale}x scale. Supported: ${modelDefinition.upscaleFactors.join(", ")}`,
            );
        }

        // Use modelApiId as the actual fal.ai endpoint
        const endpoint = modelDefinition.modelApiId ?? modelId;

        chatLogger.debug("[cvx][upscale] Starting upscale", { endpoint, modelId, scale: requestedScale });

        const input: FalRequestInput = {
            image_url: imageUrl,
            scale: requestedScale,
        };

        // Model-specific options for creative-upscaler
        if (endpoint.includes("creative-upscaler")) {
            input.creativity = enhanceDetails ? 0.5 : 0.2;
            input.detail = enhanceDetails ? 1.5 : 1;
            input.resemblance = 0.8;
        }

        // Face enhancement (only if model supports it)
        if (enhanceFace && modelDefinition.supportsFaceEnhance) {
            input.enable_face_enhancement = true;
        }

        const result = await callFalApi<{ image: { content_type?: string; url: string } }>(endpoint, input, falApiKey);

        if (!result.image) {
            throw new LunoraError("BAD_REQUEST", "No upscaled image generated");
        }

        // Store the upscaled image
        const imageResponse = await fetchWithDeadline(result.image.url, { timeoutMs: FETCH_TIMEOUT_LONG_MS });
        const imageBlob = await imageResponse.blob();

        const { file, mediaType } = await storeGeneratedImage(context, new Uint8Array(await imageBlob.arrayBuffer()), imageBlob.type || "image/png", {
            threadId,
            userId,
        });

        return {
            imageUrl: file.url,
            mimeType: mediaType,
            model: modelId,
            scale: requestedScale,
        };
    });

export const generateInpaint = internalAction
    .input({
        imageUrl: v.string(),
        maskUrl: v.string(),
        model: v.optional(v.string()),
        negativePrompt: v.optional(v.string()),
        organizationId: v.optional(v.union(v.string().max(MAX_LENGTH.id), v.null())),
        prompt: v.string(),
        threadId: v.string(),
        userId: v.string(),
    })
    .output(
        v.object({
            imageUrl: v.string(),
            mimeType: v.string(),
            model: v.string(),
        }),
    )
    .action(async ({ args: { imageUrl, maskUrl, model, negativePrompt, organizationId, prompt, threadId, userId }, ctx: context }) => {
        const mediaMask = await mediaMaskFor(context, { organizationId, threadId: threadId as Id<"threads">, userId });
        const masked = (text: string): string => mediaMask?.mask(text) ?? text;
        const falApiKey = process.env.FAL_API_KEY;

        if (!falApiKey) {
            throw new LunoraError("BAD_REQUEST", "FAL_API_KEY not configured");
        }

        // The node's model, or its kind's default when unset. Refused before any FAL call.
        const modelId = resolveWorkflowModel("inpaint", model);
        const modelDefinition = requireEnabledModel(modelId, WORKFLOW_KIND_ACCEPTS.inpaint, "inpaint");

        await assertOrganizationAllowsModel(context, { modelId: modelDefinition.id, organizationId, threadId, userId });

        await assertPaidModel(context, userId, modelDefinition);

        // Use modelApiId as the actual fal.ai endpoint
        const endpoint = modelDefinition.modelApiId ?? modelId;

        chatLogger.debug("[cvx][inpaint] Starting inpaint", { endpoint, modelId, prompt });

        const input: FalRequestInput = {
            image_url: imageUrl,
            mask_url: maskUrl,
            prompt: masked(prompt),
        };

        if (negativePrompt && modelDefinition.supportsNegativePrompt) {
            input.negative_prompt = masked(negativePrompt);
        }

        const result = await callFalApi<{ images: { content_type?: string; url: string }[] }>(endpoint, input, falApiKey);

        if (!result.images || result.images.length === 0) {
            throw new LunoraError("BAD_REQUEST", "No inpainted image generated");
        }

        // Store the inpainted image
        const [imageSource] = result.images;
        const imageResponse = await fetchWithDeadline(imageSource!.url, { timeoutMs: FETCH_TIMEOUT_LONG_MS });
        const imageBlob = await imageResponse.blob();

        const { file, mediaType } = await storeGeneratedImage(context, new Uint8Array(await imageBlob.arrayBuffer()), imageBlob.type || "image/png", {
            threadId,
            userId,
        });

        return {
            imageUrl: file.url,
            mimeType: mediaType,
            model: modelId,
        };
    });

export const generateCharacterRef = internalAction
    .input({
        aspectRatio: v.optional(v.string()),
        mode: v.string(), // "face" | "style" | "composition"
        model: v.optional(v.string()),
        negativePrompt: v.optional(v.string()),
        organizationId: v.optional(v.union(v.string().max(MAX_LENGTH.id), v.null())),
        prompt: v.optional(v.string()),
        referenceImages: v.array(v.string()),
        strength: v.optional(v.number()),
        threadId: v.string(),
        userId: v.string(),
    })
    .output(
        v.object({
            imageUrl: v.string(),
            mimeType: v.string(),
            mode: v.string(),
            model: v.string(),
        }),
    )
    .action(
        async ({ args: { aspectRatio, mode, model, negativePrompt, organizationId, prompt, referenceImages, strength, threadId, userId }, ctx: context }) => {
            const mediaMask = await mediaMaskFor(context, { organizationId, threadId: threadId as Id<"threads">, userId });
            const masked = (text: string): string => mediaMask?.mask(text) ?? text;
            const falApiKey = process.env.FAL_API_KEY;

            if (!falApiKey) {
                throw new LunoraError("BAD_REQUEST", "FAL_API_KEY not configured");
            }

            if (!referenceImages || referenceImages.length === 0) {
                throw new LunoraError("BAD_REQUEST", "At least one reference image is required");
            }

            // The node's model, or its kind's default when unset. Refused before any FAL call.
            const modelId = resolveWorkflowModel("characterRef", model);
            const modelDefinition = requireEnabledModel(modelId, WORKFLOW_KIND_ACCEPTS.characterRef, "character reference");

            await assertOrganizationAllowsModel(context, { modelId: modelDefinition.id, organizationId, threadId, userId });

            await assertPaidModel(context, userId, modelDefinition);

            // Validate reference image count
            const maxImages = modelDefinition.maxReferenceImages ?? 0;

            if (maxImages === 0) {
                throw new LunoraError("BAD_REQUEST", `Model ${modelId} does not accept reference images`);
            }

            if (referenceImages.length > maxImages) {
                throw new LunoraError("BAD_REQUEST", `Model ${modelId} supports max ${maxImages} reference images`);
            }

            // Use modelApiId as the actual fal.ai endpoint
            const endpoint = modelDefinition.modelApiId ?? modelId;

            chatLogger.debug("[cvx][character-ref] Starting character reference generation", {
                endpoint,
                mode,
                modelId,
                numReferences: referenceImages.length,
            });

            const input: FalRequestInput = {
                image_url: referenceImages[0], // Primary reference
                strength: strength ?? 0.8,
            };

            // Add additional reference images if supported
            if (referenceImages.length > 1) {
                input.image_urls = referenceImages;
            }

            // Add prompt if provided
            if (prompt) {
                input.prompt = masked(prompt);
            }

            // Add negative prompt if model supports it
            if (negativePrompt && modelDefinition.supportsNegativePrompt) {
                input.negative_prompt = masked(negativePrompt);
            }

            // Add aspect ratio if provided
            if (aspectRatio) {
                input.image_size = aspectRatio;
            }

            // Model-specific configurations based on mode
            if (endpoint.includes("redux")) {
                // Flux Pro Redux settings
                input.redux_mode = REDUX_MODE_BY_REFERENCE_MODE[mode] ?? "composition";
            } else if (endpoint.includes("ip-adapter")) {
                // IP-Adapter settings
                input.face_strength = mode === "face" ? (strength ?? 0.8) : 0.3;
            } else if (endpoint.includes("pulid")) {
                // PuLID settings for face
                input.id_weight = strength ?? 0.8;
            }

            const result = await callFalApi<{ images: { content_type?: string; url: string }[] }>(endpoint, input, falApiKey);

            if (!result.images || result.images.length === 0) {
                throw new LunoraError("BAD_REQUEST", "No image generated");
            }

            // Store the generated image. Bound once: `result.images[0]` is
            // possibly-undefined under `noUncheckedIndexedAccess`, and the emptiness
            // check above does not narrow a repeated index expression.
            const [generatedImage] = result.images;
            const imageResponse = await fetchWithDeadline(generatedImage!.url, { timeoutMs: FETCH_TIMEOUT_LONG_MS });
            const imageBlob = await imageResponse.blob();

            const { file, mediaType } = await storeGeneratedImage(context, new Uint8Array(await imageBlob.arrayBuffer()), imageBlob.type || "image/png", {
                threadId,
                userId,
            });

            return {
                imageUrl: file.url,
                mimeType: mediaType,
                mode,
                model: modelId,
            };
        },
    );

export const generateStyleRef = internalAction
    .input({
        contentImageUrl: v.optional(v.string()),
        model: v.optional(v.string()),
        negativePrompt: v.optional(v.string()),
        organizationId: v.optional(v.union(v.string().max(MAX_LENGTH.id), v.null())),
        preserveContent: v.optional(v.boolean()),
        prompt: v.optional(v.string()),
        strength: v.optional(v.number()),
        styleImageUrl: v.string(),
        threadId: v.string(),
        userId: v.string(),
    })
    .output(
        v.object({
            imageUrl: v.string(),
            mimeType: v.string(),
            model: v.string(),
        }),
    )
    .action(
        async ({
            args: { contentImageUrl, model, negativePrompt, organizationId, preserveContent, prompt, strength, styleImageUrl, threadId, userId },
            ctx: context,
        }) => {
            const mediaMask = await mediaMaskFor(context, { organizationId, threadId: threadId as Id<"threads">, userId });
            const masked = (text: string): string => mediaMask?.mask(text) ?? text;
            const falApiKey = process.env.FAL_API_KEY;

            if (!falApiKey) {
                throw new LunoraError("BAD_REQUEST", "FAL_API_KEY not configured");
            }

            if (!styleImageUrl) {
                throw new LunoraError("BAD_REQUEST", "Style image URL is required");
            }

            // The node's model, or its kind's default when unset. Refused before any FAL call.
            const modelId = resolveWorkflowModel("styleRef", model);
            const modelDefinition = requireEnabledModel(modelId, WORKFLOW_KIND_ACCEPTS.styleRef, "style reference");

            await assertOrganizationAllowsModel(context, { modelId: modelDefinition.id, organizationId, threadId, userId });

            await assertPaidModel(context, userId, modelDefinition);

            // Use modelApiId as the actual fal.ai endpoint
            const endpoint = modelDefinition.modelApiId ?? modelId;

            chatLogger.debug("[cvx][style-ref] Starting style reference generation", {
                endpoint,
                hasContentImage: !!contentImageUrl,
                modelId,
                preserveContent,
            });

            const input: FalRequestInput = {
                strength: strength ?? 0.8,
                style_image_url: styleImageUrl,
            };

            // Add content image if provided (for style transfer)
            if (contentImageUrl) {
                input.image_url = contentImageUrl;
                input.content_image_url = contentImageUrl;
            }

            // Add prompt if provided
            if (prompt) {
                input.prompt = masked(prompt);
            }

            // Add negative prompt if model supports it
            if (negativePrompt && modelDefinition.supportsNegativePrompt) {
                input.negative_prompt = masked(negativePrompt);
            }

            // Preserve content structure setting
            if (preserveContent !== undefined) {
                input.preserve_content = preserveContent;
                input.content_weight = preserveContent ? 0.7 : 0.3;
            }

            // Model-specific configurations
            if (endpoint.includes("redux")) {
                // Flux Pro Redux settings for style transfer
                input.redux_mode = "style_transfer";
                input.image_url = styleImageUrl;

                if (contentImageUrl) {
                    input.image_urls = [styleImageUrl, contentImageUrl];
                }
            } else if (endpoint.includes("style-transfer")) {
                // Classic style transfer settings
                input.style_strength = strength ?? 0.8;
            } else if (endpoint.includes("ip-adapter")) {
                // IP-Adapter style mode
                input.image_url = styleImageUrl;
                input.style_strength = strength ?? 0.8;
            }

            const result = await callFalApi<{ images: { content_type?: string; url: string }[] }>(endpoint, input, falApiKey);

            if (!result.images || result.images.length === 0) {
                throw new LunoraError("BAD_REQUEST", "No image generated");
            }

            // Store the generated image. Bound once: `result.images[0]` is
            // possibly-undefined under `noUncheckedIndexedAccess`, and the emptiness
            // check above does not narrow a repeated index expression.
            const [generatedImage] = result.images;
            const imageResponse = await fetchWithDeadline(generatedImage!.url, { timeoutMs: FETCH_TIMEOUT_LONG_MS });
            const imageBlob = await imageResponse.blob();

            const { file, mediaType } = await storeGeneratedImage(context, new Uint8Array(await imageBlob.arrayBuffer()), imageBlob.type || "image/png", {
                threadId,
                userId,
            });

            return {
                imageUrl: file.url,
                mimeType: mediaType,
                model: modelId,
            };
        },
    );

export const generateParallelCompare = internalAction
    .input({
        aspectRatio: v.optional(v.string()),
        models: v.array(v.string()), // 2-4 model IDs
        negativePrompt: v.optional(v.string()),
        organizationId: v.optional(v.union(v.string().max(MAX_LENGTH.id), v.null())),
        prompt: v.string(),
        threadId: v.string(),
        userId: v.string(),
    })
    .output(
        v.object({
            prompt: v.string(),
            results: v.array(
                v.object({
                    error: v.optional(v.string()),
                    imageUrl: v.union(v.string(), v.null()),
                    mimeType: v.union(v.string(), v.null()),
                    modelId: v.string(),
                    modelName: v.string(),
                    success: v.boolean(),
                }),
            ),
            successCount: v.number(),
            totalModels: v.number(),
        }),
    )
    .action(async ({ args: { aspectRatio, models, negativePrompt, organizationId, prompt, threadId, userId }, ctx: context }) => {
        const mediaMask = await mediaMaskFor(context, { organizationId, threadId: threadId as Id<"threads">, userId });
        const masked = (text: string): string => mediaMask?.mask(text) ?? text;
        const falApiKey = process.env.FAL_API_KEY;

        if (!falApiKey) {
            throw new LunoraError("BAD_REQUEST", "FAL_API_KEY not configured");
        }

        if (!models || models.length < 2) {
            throw new LunoraError("BAD_REQUEST", "At least 2 models required for comparison");
        }

        if (models.length > 4) {
            throw new LunoraError("BAD_REQUEST", "Maximum 4 models allowed for comparison");
        }

        if (!prompt) {
            throw new LunoraError("BAD_REQUEST", "Prompt is required");
        }

        chatLogger.debug("[cvx][parallel-compare] Starting parallel comparison", {
            models,
            numModels: models.length,
        });

        // A stored id is resolved per entry and repeats collapse, so legacy ids still run the node's other models.
        const modelIds = [...new Set(models.map((modelId) => resolveWorkflowModel("image", modelId)))];

        if (modelIds.length < 2) {
            throw new LunoraError("BAD_REQUEST", "At least 2 different models required for comparison");
        }

        // Every id is checked, and paid rows cleared, before the first FAL call, so one hidden id refuses the whole comparison.
        const definitions = modelIds.map((modelId) => requireEnabledModel(modelId, FAL_IMAGE, "image generation"));

        await Promise.all(
            definitions.map(async (definition) => await assertOrganizationAllowsModel(context, { modelId: definition.id, organizationId, threadId, userId })),
        );

        await Promise.all(definitions.map((modelDefinition) => assertPaidModel(context, userId, modelDefinition)));

        // Run all models in parallel
        const results = await Promise.allSettled(
            definitions.map(async (modelDefinition) => {
                const modelId = modelDefinition.id;

                const endpoint = modelDefinition.modelApiId ?? modelId;
                const input: FalRequestInput = {
                    prompt: masked(prompt),
                };

                // Add negative prompt if supported
                if (negativePrompt && modelDefinition.supportsNegativePrompt) {
                    input.negative_prompt = masked(negativePrompt);
                }

                // Add aspect ratio
                if (aspectRatio) {
                    input.image_size = aspectRatio;
                }

                const result = await callFalApi<{ images: { content_type?: string; url: string }[] }>(endpoint, input, falApiKey);

                if (!result.images || result.images.length === 0) {
                    throw new LunoraError("INTERNAL", "No image generated");
                }

                // Store the generated image
                const [imageSource] = result.images;
                const imageResponse = await fetchWithDeadline(imageSource!.url, { timeoutMs: FETCH_TIMEOUT_LONG_MS });
                const imageBlob = await imageResponse.blob();

                const { file, mediaType } = await storeGeneratedImage(context, new Uint8Array(await imageBlob.arrayBuffer()), imageBlob.type || "image/png", {
                    threadId,
                    userId,
                });

                return {
                    imageUrl: file.url,
                    mimeType: mediaType,
                    modelId,
                    modelName: modelDefinition.name ?? modelId,
                    success: true,
                };
            }),
        );

        // Process results - include both successes and failures
        const processedResults = results.map((result, index) => {
            if (result.status === "fulfilled") {
                return result.value;
            }

            return {
                error: result.reason instanceof Error ? result.reason.message : "Generation failed",
                imageUrl: null,
                mimeType: null,
                // `results` is `Promise.allSettled(definitions.map(...))`, so it is
                // index-aligned with `modelIds` and this is always in range. The
                // `| undefined` is noUncheckedIndexedAccess, not a real case —
                // and the declared output types both as required strings.
                modelId: modelIds[index]!,
                modelName: modelIds[index]!,
                success: false,
            };
        });

        return {
            prompt,
            results: processedResults,
            successCount: processedResults.filter((r) => r.success).length,
            totalModels: modelIds.length,
        };
    });

// =====================================================================// Outpaint, Background Removal, Object Edit, Image-to-Video, ControlNet, Transcription
// =====================================================================
export const generateOutpaint = internalAction
    .input({
        expandDirection: v.string(),
        expandPixels: v.optional(v.number()),
        imageUrl: v.string(),
        model: v.optional(v.string()),
        negativePrompt: v.optional(v.string()),
        organizationId: v.optional(v.union(v.string().max(MAX_LENGTH.id), v.null())),
        prompt: v.optional(v.string()),
        threadId: v.string(),
        userId: v.string(),
    })
    .output(
        v.object({
            imageUrl: v.string(),
            mimeType: v.string(),
            model: v.string(),
        }),
    )
    .action(async ({ args: { expandDirection, expandPixels, imageUrl, model, negativePrompt, organizationId, prompt, threadId, userId }, ctx: context }) => {
        const mediaMask = await mediaMaskFor(context, { organizationId, threadId: threadId as Id<"threads">, userId });
        const masked = (text: string): string => mediaMask?.mask(text) ?? text;
        const modelDefinition = requireEnabledModel(resolveWorkflowModel("outpaint", model), WORKFLOW_KIND_ACCEPTS.outpaint, "outpaint");

        await assertOrganizationAllowsModel(context, { modelId: modelDefinition.id, organizationId, threadId, userId });

        await assertPaidModel(context, userId, modelDefinition);
        const falApiKey = process.env.FAL_API_KEY;

        if (!falApiKey) {
            throw new LunoraError("BAD_REQUEST", "FAL_API_KEY not configured");
        }

        // The endpoint takes `expand_*` pixels and a required prompt, so an empty prompt is sent when none was given.
        const endpoint = modelDefinition.modelApiId;

        chatLogger.debug("[cvx][outpaint] Starting outpaint", { endpoint, expandDirection, expandPixels });

        const pixels = expandPixels ?? 256;
        const input: FalRequestInput = {
            image_url: imageUrl,
            prompt: masked(prompt ?? ""),
        };

        if (negativePrompt) {
            input.negative_prompt = masked(negativePrompt);
        }

        // Set expand dimensions based on direction
        switch (expandDirection) {
            case "all": {
                input.expand_top = pixels;
                input.expand_bottom = pixels;
                input.expand_left = pixels;
                input.expand_right = pixels;

                break;
            }
            case "bottom": {
                input.expand_bottom = pixels;

                break;
            }
            case "left": {
                input.expand_left = pixels;

                break;
            }
            case "right": {
                input.expand_right = pixels;

                break;
            }
            case "top": {
                input.expand_top = pixels;

                break;
            }
            // No default
            default: {
                break;
            }
        }

        const result = await callFalApi<{ images: { content_type?: string; url: string }[] }>(endpoint, input, falApiKey);

        if (!result.images || result.images.length === 0) {
            throw new LunoraError("BAD_REQUEST", "No outpainted image generated");
        }

        const [imageSource] = result.images;
        const imageResponse = await fetchWithDeadline(imageSource!.url, { timeoutMs: FETCH_TIMEOUT_LONG_MS });
        const imageBlob = await imageResponse.blob();

        const { file, mediaType } = await storeGeneratedImage(context, new Uint8Array(await imageBlob.arrayBuffer()), imageBlob.type || "image/png", {
            threadId,
            userId,
        });

        return {
            imageUrl: file.url,
            mimeType: mediaType,
            model: endpoint,
        };
    });

export const generateBackgroundRemoval = internalAction
    .input({
        backgroundColor: v.optional(v.string()),
        imageUrl: v.string(),
        model: v.optional(v.string()),
        organizationId: v.optional(v.union(v.string().max(MAX_LENGTH.id), v.null())),
        outputFormat: v.optional(v.string()),
        refineMask: v.optional(v.boolean()),
        threadId: v.string(),
        userId: v.string(),
    })
    .output(
        v.object({
            imageUrl: v.string(),
            mimeType: v.string(),
            model: v.string(),
        }),
    )
    .action(async ({ args: { imageUrl, model, organizationId, outputFormat, refineMask, threadId, userId }, ctx: context }) => {
        const modelDefinition = requireEnabledModel(
            resolveWorkflowModel("backgroundRemoval", model),
            WORKFLOW_KIND_ACCEPTS.backgroundRemoval,
            "background removal",
        );

        await assertOrganizationAllowsModel(context, { modelId: modelDefinition.id, organizationId, threadId, userId });

        await assertPaidModel(context, userId, modelDefinition);
        const falApiKey = process.env.FAL_API_KEY;

        if (!falApiKey) {
            throw new LunoraError("BAD_REQUEST", "FAL_API_KEY not configured");
        }

        const endpoint = modelDefinition.modelApiId;

        chatLogger.debug("[cvx][bg-removal] Starting background removal", { endpoint });

        const input: FalRequestInput = {
            image_url: imageUrl,
            output_format: outputFormat ?? "png",
        };

        // birefnet takes no replacement colour, so the node's backgroundColor is not sent.
        if (refineMask !== undefined) {
            input.refine_foreground = refineMask;
        }

        const result = await callFalApi<{ image: { content_type?: string; url: string } }>(endpoint, input, falApiKey);

        if (!result.image) {
            throw new LunoraError("BAD_REQUEST", "No result from background removal");
        }

        const imageResponse = await fetchWithDeadline(result.image.url, { timeoutMs: FETCH_TIMEOUT_LONG_MS });
        const imageBlob = await imageResponse.blob();

        const { file, mediaType } = await storeGeneratedImage(context, new Uint8Array(await imageBlob.arrayBuffer()), imageBlob.type || "image/png", {
            threadId,
            userId,
        });

        return {
            imageUrl: file.url,
            mimeType: mediaType,
            model: endpoint,
        };
    });

export const generateObjectEdit = internalAction
    .input({
        imageUrl: v.string(),
        maskUrl: v.string(),
        mode: v.string(), // "remove" | "add"
        model: v.optional(v.string()),
        negativePrompt: v.optional(v.string()),
        organizationId: v.optional(v.union(v.string().max(MAX_LENGTH.id), v.null())),
        prompt: v.optional(v.string()),
        threadId: v.string(),
        userId: v.string(),
    })
    .output(
        v.object({
            imageUrl: v.string(),
            mimeType: v.string(),
            model: v.string(),
        }),
    )
    .action(async ({ args: { imageUrl, maskUrl, mode, model, negativePrompt, organizationId, prompt, threadId, userId }, ctx: context }) => {
        const mediaMask = await mediaMaskFor(context, { organizationId, threadId: threadId as Id<"threads">, userId });
        const masked = (text: string): string => mediaMask?.mask(text) ?? text;
        // LaMa for removal, an inpaint row for adding. The kind decides which capability the row must carry.
        const kind = mode === "remove" ? "objectRemove" : "inpaint";
        const objectModel = requireEnabledModel(
            resolveWorkflowModel(kind, model),
            WORKFLOW_KIND_ACCEPTS[kind],
            mode === "remove" ? "object removal" : "inpaint",
        );

        await assertOrganizationAllowsModel(context, { modelId: objectModel.id, organizationId, threadId, userId });

        await assertPaidModel(context, userId, objectModel);
        const falApiKey = process.env.FAL_API_KEY;

        if (!falApiKey) {
            throw new LunoraError("BAD_REQUEST", "FAL_API_KEY not configured");
        }

        const endpoint = objectModel.modelApiId;

        chatLogger.debug("[cvx][object-edit] Starting object edit", { endpoint, mode });

        const input: FalRequestInput = { [falMaskField(endpoint)]: maskUrl, image_url: imageUrl };

        if (mode === "add") {
            if (!prompt) {
                throw new LunoraError("BAD_REQUEST", "Prompt required for add mode");
            }

            input.prompt = masked(prompt);

            if (negativePrompt) {
                input.negative_prompt = masked(negativePrompt);
            }
        }

        const result = await callFalApi<{
            image?: { content_type?: string; url: string };
            images?: { content_type?: string; url: string }[];
        }>(endpoint, input, falApiKey);

        // LaMa returns { image }, inpaint models return { images }
        const outputUrl = result.image?.url ?? result.images?.[0]?.url;

        if (!outputUrl) {
            throw new LunoraError("BAD_REQUEST", "No result from object editing");
        }

        const imageResponse = await fetchWithDeadline(outputUrl, { timeoutMs: FETCH_TIMEOUT_LONG_MS });
        const imageBlob = await imageResponse.blob();

        const { file, mediaType } = await storeGeneratedImage(context, new Uint8Array(await imageBlob.arrayBuffer()), imageBlob.type || "image/png", {
            threadId,
            userId,
        });

        return {
            imageUrl: file.url,
            mimeType: mediaType,
            model: endpoint,
        };
    });

export const generateImageToVideo = internalAction
    .input({
        ...videoOptionFields,
        duration: v.optional(v.number()),
        fps: v.optional(v.number()),
        imageUrl: v.string(),
        loop: v.optional(v.boolean()),
        model: v.optional(v.string()),
        motionStrength: v.optional(v.number()),
        /** See `generateVideo`. */
        organizationId: v.optional(v.union(v.string().max(MAX_LENGTH.id), v.null())),
        prompt: v.optional(v.string()),
        referenceAudioUrls: v.optional(
            v.array(v.string().max(MAX_LENGTH.url)).check((value) => value.length <= REFERENCE_MEDIA_CAPS.audios, { message: "Too many reference files" }),
        ),
        referenceVideoUrls: v.optional(
            v.array(v.string().max(MAX_LENGTH.url)).check((value) => value.length <= REFERENCE_MEDIA_CAPS.videos, { message: "Too many reference files" }),
        ),
        threadId: v.string(),
        userId: v.string(),
    })
    .output(
        v.object({
            /** The stored clip (`chatFiles`): a downstream node reads it from our storage, not the provider URL. */
            fileId: v.string(),
            mimeType: v.string(),
            model: v.string(),
            videoUrl: v.string(),
        }),
    )
    .action(async ({ args, ctx: context }) => {
        const { duration, fps, imageUrl, loop, model, motionStrength, organizationId, prompt, referenceAudioUrls, referenceVideoUrls, threadId, userId } = args;
        // The person's sensitive terms, when they also cover media (`mediaMaskFor`): the video model gets placeholders for them.
        const mediaMask = await mediaMaskFor(context, { organizationId, threadId: threadId as Id<"threads">, userId });
        const masked = (text: string): string => mediaMask?.mask(text) ?? text;
        const falApiKey = process.env.FAL_API_KEY;

        if (!falApiKey) {
            throw new LunoraError("BAD_REQUEST", "FAL_API_KEY not configured");
        }

        // Unset is the workflow's default; a set model must be an enabled fal row that takes an image input, and its endpoint is the registry's.
        const modelDefinition = requireEnabledModel(resolveWorkflowModel("imageToVideo", model), WORKFLOW_KIND_ACCEPTS.imageToVideo, "image-to-video");

        await assertOrganizationAllowsModel(context, { modelId: modelDefinition.id, organizationId, threadId, userId });
        const endpoint = modelDefinition.modelApiId;
        const paidPlan = await gateVideoPlan(context, modelDefinition, userId, organizationId);

        chatLogger.debug("[cvx][img2video] Starting image-to-video", { duration, endpoint });

        const premium = exceedsFreePlanCap(modelDefinition.modelApiId, args.resolution) && paidPlan;
        const input: FalRequestInput = {
            ...buildFalReferenceVideoInput(modelDefinition, { referenceAudioUrls, referenceVideoUrls, startFrameUrl: imageUrl }),
            ...falVideoOptionInput(modelDefinition, args, premium),
        };

        if (prompt) {
            input.prompt = masked(prompt);
        }

        if (duration) {
            const falDuration = falDurationInput(modelDefinition, duration);

            if (falDuration !== undefined) {
                input.duration = falDuration;
            }
        }

        if (motionStrength !== undefined) {
            input.motion_strength = motionStrength;
        }

        if (fps) {
            input.fps = fps;
        }

        if (loop !== undefined) {
            input.loop = loop;
        }

        const result = await callFalApi<Parameters<typeof resolveFalVideoUrl>[0]>(endpoint, input, falApiKey);
        const resolvedVideo = resolveFalVideoUrl(result);

        if (!resolvedVideo) {
            throw new LunoraError("BAD_REQUEST", "No video generated from image");
        }

        const videoResponse = await fetchOk(resolvedVideo.url, { errorPrefix: "Failed to download generated video", timeoutMs: FETCH_TIMEOUT_LONG_MS });
        const mimeType = resolvedVideo.contentType;
        const videoBlob = bytesToBlob(new Uint8Array(await videoResponse.arrayBuffer()), mimeType);
        // The clip is paid for once it is generated. A store that keeps failing is reported, so it can be followed up.
        const { file } = await retryClipStore(() => storeFile(context, videoBlob, { threadId, userId }), {
            attempts: 3,
            onGiveUp: (error) => {
                context.log.event("workflow.video_clip_not_stored", {
                    error: error instanceof Error ? error.message : String(error),
                    modelId: endpoint,
                    provider: "fal",
                });
            },
        });

        return {
            fileId: file.fileId,
            mimeType,
            model: endpoint,
            videoUrl: file.url,
        };
    });

export const generateControlNet = internalAction
    .input({
        controlType: v.string(), // "pose" | "depth" | "canny" | "normal" | "softedge"
        endPercent: v.optional(v.number()),
        imageUrl: v.string(),
        model: v.optional(v.string()),
        organizationId: v.optional(v.union(v.string().max(MAX_LENGTH.id), v.null())),
        preprocessor: v.optional(v.string()),
        prompt: v.optional(v.string()),
        startPercent: v.optional(v.number()),
        strength: v.optional(v.number()),
        threadId: v.string(),
        userId: v.string(),
    })
    .output(
        v.object({
            controlType: v.string(),
            imageUrl: v.string(),
            mimeType: v.string(),
            model: v.string(),
        }),
    )
    .action(async ({ args: { controlType, imageUrl, model, organizationId, prompt, strength, threadId, userId }, ctx: context }) => {
        const controlNetModel = requireEnabledModel(resolveWorkflowModel("controlnet", model), WORKFLOW_KIND_ACCEPTS.controlnet, "ControlNet");

        await assertOrganizationAllowsModel(context, { modelId: controlNetModel.id, organizationId, threadId, userId });

        await assertPaidModel(context, userId, controlNetModel);
        const falApiKey = process.env.FAL_API_KEY;

        if (!falApiKey) {
            throw new LunoraError("BAD_REQUEST", "FAL_API_KEY not configured");
        }

        const endpoint = controlNetModel.modelApiId;

        // The endpoint takes the control image in one field per control type. A type it has no field for is refused,
        // not sent unconditioned. Its guidance window and the node's preprocessor have no field, so they are not sent.
        const imageField = controlNetImageField(endpoint, controlType);

        if (!imageField) {
            throw new LunoraError("BAD_REQUEST", `${controlType} control is not supported by ${controlNetModel.name ?? controlNetModel.id}`);
        }

        chatLogger.debug("[cvx][controlnet] Starting ControlNet generation", { controlType, endpoint });

        // The person's sensitive terms, when they also cover media (`mediaMaskFor`): the ControlNet model gets placeholders for them.
        const mediaMask = await mediaMaskFor(context, { organizationId, threadId, userId });
        const input: FalRequestInput = {
            controlnet_conditioning_scale: strength ?? 0.8,
            [imageField]: imageUrl,
            prompt: mediaMask?.mask(prompt ?? "") ?? prompt ?? "",
        };

        const result = await callFalApi<{ images: { content_type?: string; url: string }[] }>(endpoint, input, falApiKey);

        if (!result.images || result.images.length === 0) {
            throw new LunoraError("BAD_REQUEST", "No ControlNet image generated");
        }

        const [imageSource] = result.images;
        const imageResponse = await fetchWithDeadline(imageSource!.url, { timeoutMs: FETCH_TIMEOUT_LONG_MS });
        const imageBlob = await imageResponse.blob();

        const { file, mediaType } = await storeGeneratedImage(context, new Uint8Array(await imageBlob.arrayBuffer()), imageBlob.type || "image/png", {
            threadId,
            userId,
        });

        return {
            controlType,
            imageUrl: file.url,
            mimeType: mediaType,
            model: endpoint,
        };
    });

export const generateTranscription = internalAction
    .input({
        audioUrl: v.string(),
        language: v.optional(v.string()),
        model: v.optional(v.string()),
        organizationId: v.optional(v.union(v.string().max(MAX_LENGTH.id), v.null())),
        threadId: v.string(),
        userId: v.string(),
    })
    .output(
        v.object({
            chunks: v.array(
                v.object({
                    text: v.string(),
                    timestamp: v.array(v.number()),
                }),
            ),
            model: v.string(),
            text: v.string(),
        }),
    )
    .action(async ({ args: { audioUrl, language, model, organizationId, threadId, userId }, ctx: context }) => {
        const transcriptionModel = requireEnabledModel(resolveWorkflowModel("transcription", model), WORKFLOW_KIND_ACCEPTS.transcription, "speech-to-text");

        await assertOrganizationAllowsModel(context, { modelId: transcriptionModel.id, organizationId, threadId, userId });
        const falApiKey = process.env.FAL_API_KEY;

        if (!falApiKey) {
            throw new LunoraError("BAD_REQUEST", "FAL_API_KEY not configured");
        }

        const endpoint = transcriptionModel.id;

        chatLogger.debug("[cvx][transcription] Starting transcription", { endpoint });

        const input: FalRequestInput = {
            audio_url: audioUrl,
        };

        if (language) {
            input.language = language;
        }

        const result = await callFalApi<{
            chunks?: { text: string; timestamp: [number, number] }[];
            text: string;
        }>(endpoint, input, falApiKey);

        if (!result.text && result.text !== "") {
            throw new LunoraError("BAD_REQUEST", "No transcription result");
        }

        return {
            chunks: result.chunks ?? [],
            model: endpoint,
            text: result.text,
        };
    });

/**
 * Action to test an MCP server connection and discover its tools.
 * Called from the MCP settings UI to validate a server before/after saving.
 */
// Output declared and handler annotated so codegen prints a SELF-CONTAINED type.
// Left to inference it emitted `import("./lib/mcp-tools").MCPTestResult` into `_generated/api.ts` — a
// specifier resolved against this file's directory, which means nothing from
// `_generated/`.
export const testMCPServerConnection = authAction
    // `mcp/proxy`, not `"default"`. There is no `default` entry in
    // RATE_LIMIT_CONFIGS — the name only compiled because the table was annotated
    // `Record<string, RateLimitConfig>`, which collapsed `RateLimitName` to plain
    // `string`. Both MCP actions were running with NO limit, and the mcp/proxy
    // entry exists precisely because outbound MCP connections are a pool-DoS
    // vector (its own comment says so).
    .use(rateLimit("mcp/proxy"))
    .input({
        headers: v.optional(v.array(v.object({ key: v.string().max(MAX_LENGTH.key), value: v.string().max(MAX_LENGTH.text) }))),
        name: v.string().max(MAX_LENGTH.short),
        protocol: v.union(v.literal("sse"), v.literal("http")),
        url: v.string().max(MAX_LENGTH.url),
    })
    .output(
        v.object({
            error: v.optional(v.string()),
            latencyMs: v.number(),
            ok: v.boolean(),
            /** The server wants OAuth (401, or protected-resource metadata): offer "Sign in". */
            requiresOAuth: v.optional(v.boolean()),
            /** The test used the caller's stored sign-in for this server. */
            signedIn: v.optional(v.boolean()),
            tools: v.array(v.string()),
        }),
    )
    .action(async ({ args: { headers, name, protocol, url }, ctx: context }) => {
        const { testMCPServer } = await import("./lib/mcp-tools");
        const { withMcpServerGrants } = await import("../connectors/lib/grant-runtime");
        const { probeRequiresOAuth } = await import("../connectors/lib/mcp-oauth");

        // A saved server's header secrets (`requestSecret`) are server-only, so the form cannot send them: add them here.
        const secretHeaders = await context
            .runQuery(internal.auth.functions.getMcpSecretHeadersQuery, { name, url, userId: context.user.userId })
            .catch(() => []);
        const allHeaders = headersForConnectionTest(headers, secretHeaders);
        const config: import("./lib/mcp-tools").MCPServerConfig = { enabled: true, ...(allHeaders.length > 0 && { headers: allHeaders }), name, protocol, url };
        // A saved server the user signed in to is tested WITH its token (same name
        // and url only), never pruning: this is one server, not the whole list.
        const [withGrant] = await withMcpServerGrants(context, context.user.userId, [config]).catch(() => [config]);
        const signedIn = withGrant?.oauth !== undefined;
        const result = await testMCPServer(withGrant ?? config);

        context.log.event("chat.test_mcp_server_connection", { ok: result.ok, signedIn, toolCount: result.tools.length });

        if (result.ok) {
            return { ...result, ...(signedIn && { signedIn }) };
        }

        return { ...result, requiresOAuth: await probeRequiresOAuth(url), ...(signedIn && { signedIn }) };
    });

/**
 * Action to list MCP tool metadata (including _meta.ui.resourceUri) for all enabled servers.
 * Used by the frontend to know which tools have MCP Apps UI support.
 */
export const listMCPToolsMeta = authAction
    .use(rateLimit("mcp/proxy"))
    .input({
        serverNames: v.optional(v.array(v.string().max(MAX_LENGTH.short))),
        /** The chat the tool results are shown in: its project's choice of servers (the caller's own) narrows what is connected. Read server-side, never a project id from the client. */
        threadId: v.optional(v.string().max(MAX_LENGTH.id)),
    })
    .output(
        v.object({
            servers: v.array(
                v.object({
                    error: v.union(v.string(), v.null()),
                    name: v.string(),
                    tools: v.array(v.object({ name: v.string(), resourceUri: v.union(v.string(), v.null()) })),
                }),
            ),
        }),
    )
    .action(async ({ args: { serverNames, threadId }, ctx: context }) => {
        // The user's servers (with their sign-in tokens) AND connected connectors,
        // so connector tools with ui:// resources render as MCP Apps too.
        const { resolveUserMcpServers } = await import("../connectors/lib/user-mcp-servers");
        const { userId } = context.user;
        // The person's own choice of servers for the chat's project, as the MCP app proxy applies it: decided before any server's token is
        // read or refreshed, so a server it leaves out is never connected. The project is read where the chat lives, so only a chat on the
        // caller's own shard that is theirs is read; any other (a shared chat on its owner's shard), like a call naming no chat, cannot tell
        // its project, and lists nothing while the person keeps a choice for a project they can still read. A failed read lists nothing too.
        const chat =
            threadId === undefined
                ? null
                : await context.runQuery(internal.agent.threads.getThreadInternal, { threadId: threadId as Id<"threads"> }).catch(() => null);
        let keep: ServerKeep | undefined;

        if (threadId !== undefined && chat?.userId === userId) {
            const filter = await readRunProjectToolChoice(context, { threadId, userId });

            keep = filter.narrows ? { connector: filter.keepsConnector, server: filter.keepsServer } : undefined;
        } else if (await context.runQuery(internal.projects.tool_choice.hasProjectToolChoice, { userId }).catch(() => true)) {
            return { servers: [] };
        }

        const resolved = await resolveUserMcpServers(context, userId, keep);
        // The lookup only withholds the token of a server the choice leaves out and returns it as saved, so the list is narrowed here too:
        // a left-out server is never connected. A saved address shared by two servers names neither (`sharedServerKeys`, of the list read).
        const sharedAddresses = sharedServerKeys(resolved.filter((server) => server.connectorSlug === undefined).map((server) => server.url));
        const allServers = keep
            ? resolved.filter(
                  (server) =>
                      (server.connectorSlug === undefined ? keep?.server?.(server, sharedAddresses) : keep?.connector?.(server.connectorSlug)) !== false,
              )
            : resolved;

        const servers =
            serverNames && serverNames.length > 0 ? allServers.filter((s) => s.enabled && serverNames.includes(s.name)) : allServers.filter((s) => s.enabled);

        if (servers.length === 0) {
            return { servers: [] };
        }

        const { createMCPClient } = await import("@ai-sdk/mcp");
        const { assertSafeMcpUrl, headersToRecord } = await import("./lib/mcp-tools");
        const { mcpTransport } = await import("./lib/mcp-transport");

        const serverResults = await Promise.allSettled(
            servers.map(async (config) => {
                assertSafeMcpUrl(config.url);

                const headers = headersToRecord(config.headers);
                const client = await createMCPClient({ transport: mcpTransport(config, headers) });

                try {
                    const { tools } = await client.listTools();

                    return {
                        error: null,
                        name: config.name,
                        tools: tools.map((t) => {
                            return {
                                name: t.name,
                                resourceUri: (t._meta as { ui?: { resourceUri?: string } } | undefined)?.ui?.resourceUri ?? null,
                            };
                        }),
                    };
                } finally {
                    await client.close().catch(() => {});
                }
            }),
        );

        context.log.event("chat.list_mcp_tools_meta", {
            failedCount: serverResults.filter((result) => result.status === "rejected").length,
            serverCount: serverResults.length,
        });

        return {
            servers: serverResults.map((result, i) => {
                if (result.status === "fulfilled") {
                    return result.value;
                }

                return {
                    error: String((result as PromiseRejectedResult).reason?.message ?? result.reason),
                    name: servers[i]!.name,
                    tools: [],
                };
            }),
        };
    });

// ---------------------------------------------------------------------------
// Image Editing (fal.ai)
// ---------------------------------------------------------------------------

const FAL_MODELS: Record<string, string> = {
    face_enhance: "fal-ai/gfpgan",
    inpaint: "fal-ai/flux/dev/inpainting",
    remove_background: "fal-ai/birefnet",
    style_transfer: "fal-ai/flux/dev/image-to-image",
    upscale: "fal-ai/clarity-upscaler",
};

export const editImage = internalAction
    .input({
        imageUrl: v.string(),
        mask: v.optional(v.string()),
        operation: v.string(),
        prompt: v.optional(v.string()),
    })
    .action(async ({ args: { imageUrl, mask, operation, prompt }, ctx: _context }) => {
        const { FAL_API_KEY } = await import("../env");

        if (!FAL_API_KEY) {
            throw new LunoraError("BAD_REQUEST", "FAL_API_KEY is not configured");
        }

        const modelId = FAL_MODELS[operation];

        if (!modelId) {
            throw new LunoraError("BAD_REQUEST", `Unknown image editing operation: ${operation}`);
        }

        // Build per-operation input payload
        let input: FalRequestInput;

        switch (operation) {
            case "face_enhance": {
                input = { image_url: imageUrl };
                break;
            }
            case "inpaint": {
                input = { image_url: imageUrl, prompt, ...(mask && { mask_url: mask }) };
                break;
            }
            case "remove_background": {
                input = { image_url: imageUrl };
                break;
            }
            case "style_transfer": {
                input = { image_url: imageUrl, prompt, strength: 0.65 };
                break;
            }
            case "upscale": {
                input = { image_url: imageUrl, scale: 2 };
                break;
            }
            default: {
                throw new LunoraError("BAD_REQUEST", `Unknown image editing operation: ${operation}`);
            }
        }

        const response = await fetchWithDeadline(`https://queue.fal.run/${modelId}`, {
            body: JSON.stringify(input),
            headers: {
                Authorization: `Key ${FAL_API_KEY}`,
                "Content-Type": "application/json",
            },
            method: "POST",
        });

        if (!response.ok) {
            const errorText = await response.text();

            throw new LunoraError("BAD_REQUEST", `fal.ai API error: ${response.status} ${errorText}`);
        }

        const data = (await response.json()) as {
            image?: { content_type?: string; url: string };
            images?: { content_type?: string; url: string }[];
        };

        const resultUrl = data.images?.[0]?.url ?? data.image?.url;

        if (!resultUrl) {
            throw new LunoraError("BAD_REQUEST", "No image returned from fal.ai");
        }

        return { resultUrl };
    });
