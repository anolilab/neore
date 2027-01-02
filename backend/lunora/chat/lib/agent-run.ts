/**
 * What every agent run shares, so the entry points cannot drift apart:
 *
 * - `chat/execute.ts` — `runStreamingAgent` (a fresh turn) and
 *   `continueAfterToolApproval` (the same run, resumed from its
 *   `toolApprovalRuns` snapshot);
 * - `chat/group/run.ts` — each group-chat speaker, and its resumption;
 * - `lib/headless-run.ts` (`runHeadlessAgent`) — triggers, tasks and messenger replies.
 *
 * Here: resolving the model's endpoint, the per-user context a run reads
 * (`loadRunContext`), the streamText arguments, the tail that records a pause
 * and flushes the stream, the post-run bookkeeping (`afterRun`), resuming an
 * approved run (`resumeApprovedRun`) and the error cleanup.
 */
import { isThreadLocked } from "../../lib/thread-lock";
import { GOAL_CONTINUATION_AGENT } from "../goals/shared";
import { messageCarriesGuestText } from "./attached-text";
import { assistantText } from "./assistant-text";
import { effortForRun, MODEL_LOOKUP, type ModelDefinition, type ModelFilterRules, parseCustomModelId } from "@neore/ai/models";
import type { UserPersonalization } from "@neore/ai/prompts";
import { buildLearnedProceduresContext, buildMemoryContext, withoutMemoryContext } from "@neore/ai/prompts";

import { internal } from "../../_generated/internal";
import type { Id } from "../../_generated/dataModel";
import type { ActionCtx } from "../../_generated/server";
import type { ContextHandler, TakeSteer } from "../../agent/client/types";
import type { ConnectorStatePart } from "../../agent/connector-state-shape";
import type { ResearchDepth, RunTurn } from "../../agent/client/create-tool";
import { MAX_ATTACHED_FILES } from "../../agent/file-attach-claim";
import { lastRowOf, SUMMARY_IDLE_MS, SUMMARY_MIN_ORDER } from "../../agent/thread-summary-logic";
import { LEFT_ORGANIZATION_MESSAGE } from "../../auth/lib/organization-policy";
import type { MessageDoc } from "../../agent/validators";
import { streamLogger } from "../../lib/logger";
import { buildAgentTools, type ProcedureOffer } from "./agent-tools";
import { offerLoadedToolsEachStep } from "./tool-discovery";
import { answerFilesMessage, filesTheModelReads, loadAskUserFiles, modelReads, withAnswerFiles } from "./ask-user-files";
import { loadModelFilterRules, organizationModelListApplies } from "./model-filter-rules";
import { OrganizationModelPolicyError, threadPolicySpace } from "./policy-space";
import { BUILTIN_TOOLS_NEEDING_A_PERSON, PROCEDURE_READ_TOOL } from "./person-tools";
import type { LastStep } from "./tool-permissions";
import { backupCanServe, backupCapabilities, backupFilterRejection, eligibleBackupModels, supportsBackupFallback } from "./backup-model";
import { allowsPaidModel, byokPaysFor, paidModelRefusal } from "./paid-model";
import { compressContextMessages, getFallbackContextWindow, getMaxSteps } from "./auto-continue";
import { isLocalBrowserProvider, ORGANIZATION_ENDPOINT_MESSAGE, toGatewayFormat } from "./custom-providers";
import type { GatewayCustomProviderConfig } from "./gateway-language-model";
import { DEFAULT_USAGE_LIMIT_PREFERENCES, type UsageLimitPreferences, usageLimitPreferencesOf } from "./usage-limit-settings";
import { gatewayFetch } from "../../lib/services";
import getAgent from "./get-agent";
import type { ConnectorSignInCalls } from "./connector-sign-in-pause";
import { readLeadMode } from "./lead-mode";
import type { AutoApprovals } from "./low-risk-approval";
import { sharedBatchMaskFor } from "./shared-thread-mask";
import { countSearchWords, MIN_SEARCH_WORDS } from "./search-words";
import { systemContextKinds } from "./system-context-kinds";
import { injectsUntrustedContext } from "./low-risk-approval";
import { TEAMMATE_STEERING } from "../../env";
import { isRunReplaced } from "./run-epoch";
import { type RunLatch, toolsUnderLatch } from "./run-latch";
import { createLiveToolCalls } from "./live-tool-calls";
import type { McpToolLabels } from "./mcp-tool-labels";
import { labelMcpToolCalls } from "./mcp-tool-labels";
import { closeMCPClients } from "./mcp-tools";
import { mcpToolDrift, mcpToolDriftReason, mcpToolOriginDrift } from "./mcp-tool-fingerprint";
import { measuredSoFar, reportContinuationEnd } from "./measured-run";
import { scheduleRepliesUsage } from "./pause-usage";
import {
    asRefusedWrite,
    isStreamWriteRefused,
    originalWriteError,
    pipeToPersistentChunks,
    type PipedStream,
    type StreamText,
    stopWhenStopped,
    toolProgressSink,
} from "./persist-stream";
import { buildReasoningProviderOptions } from "./reasoning-options";
import { ASK_USER_TOOL_NAME } from "../tools/ask-user-constants";
import type { AskUserQuestionAnswer } from "../tools/ask-user-constants";
import { REQUEST_SECRET_TOOL_NAME } from "../tools/request-secret-constants";
import { collectApprovalRequestIds, collectAskUserApprovalIds, collectConnectorSignIns } from "./tool-approval-claim";
import { collectQuestionPreviews } from "./request-preview";
import type { SearchMode } from "./tool-builder";
import type { ToolRunConfig } from "./tool-run-config";
import { policyOrganizationOf } from "../../auth/lib/run-settings";
import { ActionCache } from "../../lib/action-cache";
import { callOnShard } from "../../lib/cross-shard";
import { setMemoryReplayGuard } from "./memory-replay-guard";
import { carriesPrivateTool, withholdPrivateReplay } from "./private-tool-results";
import { servesUser } from "../../lib/shard-context";
import { runAfterOnShard } from "../../lib/shard-scheduler";
import { shouldNoteBriefActivity } from "../../notifications/daily-brief-logic";
import { buildKnowledgeCitations, type KnowledgeSource } from "../../knowledge/citations";
import { EXTRACTION_USER_MESSAGE_CHARS } from "../../memory/gate";
import type { ReplySkill } from "../../usage/activity-logic";
import type { RunEnding } from "../../usage/run-analytics-logic";
import { chainMayAskQuestions, type DispatchOrigin, stopWhenRequested } from "../../sub-agents/logic";
import { localDayOf, resolveTimeZone } from "../../memory/reflection-logic";
import { MAX_AUTO_INJECT, type ScopePair, scopesOf } from "../../memory/retrieve-ranking";
import { timeWindowOf } from "../../memory/time-window";
import { learnedCaptureArgsOf } from "../../skills/learned-capture-logic";
import { writeLoopStopNotice } from "../loop-stop";
import { type LoopFinding, type RepeatedCallGuard, repeatedCallGuard } from "./repeated-call-guard";
import { INSTRUCTION_READ_TOOL, renderInstructionList, type RunInstruction } from "../../projects/rule-files";
import { withoutTeamNotes } from "../../project-notes/frame";
import { loadTeamNotes, NO_TEAM_NOTES, teamNotesStillCurrent } from "../../project-notes/load";
import { TEAM_RESERVED } from "../../project-notes/select";

/** Registry providers carry an `internal-` prefix the provider-keyed options do not. */
export const INTERNAL_PREFIX_RE = /^internal-/;

/**
 * - `skill`: a skill that exists but cannot run (disabled, missing variables).
 *   Its message is ours and safe to show.
 * - `custom-endpoint`: a `custom:<providerId>/<modelId>` model whose endpoint
 *   was deleted or disabled.
 * - `local-endpoint`: a `local-browser` endpoint, which only the user's
 *   browser can reach. Its message is ours and safe to show.
 * - `stale-approval`: the approval a continuation was scheduled for is no
 *   longer answerable — the conversation moved on, or the tool is gone.
 * - `plan-required`: a model outside the free tier, asked for without a paid
 *   plan or the user's own key for its provider. Its message is ours and safe to show.
 * - `organization-policy`: a model of the user's own endpoint (or one that runs in their browser) in an organization whose policy
 *   lists the models it allows. Its message is ours and safe to show.
 * - `account-closed`: a run of a suspended account, or of one an organization's directory closed. It may open again, so nothing is stopped for good.
 *   Its message is ours and safe to show.
 * - `left-organization`: a headless run (trigger, task, eval, sub-agent) whose owner
 *   is no longer a member of the organization it was created in. It fails the same
 *   way every time, so its trigger or task stops. Its message is ours and safe to show.
 */
export type AgentRunErrorKind =
    | "account-closed"
    | "custom-endpoint"
    | "left-organization"
    | "local-endpoint"
    | "organization-policy"
    | "plan-required"
    | "skill"
    | "stale-approval";

export { LEFT_ORGANIZATION_MESSAGE } from "../../auth/lib/organization-policy";

/** A failure a run raised itself, so the catch branches on `kind` rather than on message text. */
export class AgentRunError extends Error {
    public readonly kind: AgentRunErrorKind;

    public constructor(kind: AgentRunErrorKind, message: string) {
        super(message);
        this.kind = kind;
        this.name = "AgentRunError";
    }
}

export const isAgentRunError = (error: unknown, kind: AgentRunErrorKind): error is AgentRunError => error instanceof AgentRunError && error.kind === kind;

/** The kinds whose message is written for the person: it says what would have to change, which a retry does not. */
const READABLE_RUN_ERRORS: ReadonlySet<AgentRunErrorKind> = new Set<AgentRunErrorKind>([
    "account-closed",
    "left-organization",
    "local-endpoint",
    "organization-policy",
    "plan-required",
    "skill",
]);

/** The run's own words for its failure, when they may be shown as they are; `undefined` for an error to map or to word otherwise. */
export const readableRunError = (error: unknown): string | undefined =>
    error instanceof OrganizationModelPolicyError || (error instanceof AgentRunError && READABLE_RUN_ERRORS.has(error.kind)) ? error.message : undefined;

/**
 * What a failed approval continuation tells the person and a waiting parent run. A request no longer pending and a refusal
 * of the run's own say why, since retrying would fail the same way; anything else is a failure worth retrying.
 */
export const continuationFailureMessage = (error: unknown): string => {
    if (isAgentRunError(error, "stale-approval")) {
        return "This tool request is no longer pending.";
    }

    return readableRunError(error) ?? "An error occurred while continuing the response. Please try again.";
};

export interface RunModel {
    /** Unknown models often reject tool definitions outright; a custom endpoint gets tools only when the user said it supports them. */
    allowTools: boolean;
    customProvider: GatewayCustomProviderConfig | undefined;
    /** Few tools up front, the rest found on demand (`BuildAgentToolsOptions.lean`): the endpoint's owner chose it. */
    leanTools: boolean;
}

/** What a run's gate reads of the user's plan: admins run any model, and a paid tier opens the paid ones. */
export interface RunPlan {
    isAdmin: boolean;
    plan: "premium" | null;
}

/**
 * The plan a run is gated on. Omit `organizationId` for the user's plan in ANY organization they belong
 * to (a run with no session, such as a trigger). Pass one for the run's own account: its tier when the
 * user is still a member, the user's own Pro otherwise, `null` for a personal run.
 */
export const readRunPlan = async (ctx: Pick<ActionCtx, "runQuery">, userId: string, organizationId?: string | null): Promise<RunPlan> =>
    organizationId === undefined
        ? await ctx.runQuery(internal.auth.functions.getUserRunPlanQuery, { userId })
        : await ctx.runQuery(internal.auth.billing.getRunPlanForOrganizationQuery, { organizationId, userId });

/**
 * Whether a run may use `definition`: the one paid-model rule, for every run path. A model outside the
 * free tier (`requiresPaidPlan`) needs an admin, a paid plan, or the user's own key for the provider.
 *
 * A key exempts only where `byokPaysFor` says the user's key pays for the call. `plan` is the run's
 * pre-resolved plan (see `readRunPlan`).
 */
export const canRunPaidModel = async (ctx: Pick<ActionCtx, "runQuery">, userId: string, definition: ModelDefinition, plan?: RunPlan): Promise<boolean> =>
    await allowsPaidModel(
        definition,
        async () => plan ?? (await readRunPlan(ctx, userId)),
        async () => {
            const keys = await loadUserProviderKeys(ctx, userId);

            return Boolean(keys?.[definition.provider]);
        },
    );

/** Refuses a paid-plan model for a run that cannot pay for it (`canRunPaidModel`). Every run resolves its model here. */
const assertModelAllowed = async (ctx: Pick<ActionCtx, "runQuery">, model: string, userId: string, plan?: RunPlan): Promise<void> => {
    const definition = MODEL_LOOKUP.get(model);

    if (!definition || (await canRunPaidModel(ctx, userId, definition, plan))) {
        return;
    }

    throw new AgentRunError("plan-required", paidModelRefusal(definition.name ?? definition.id, byokPaysFor(definition)));
};

/**
 * The user's backup models for a run on `model` (`FallbackLanguageModel`), in order: each one that is still a
 * registry text model, is not the run's own model, passes the user's model filters, and is one the user's plan
 * can run — a backup must not open a paid model the run's own gate (`canRunPaidModel`) would refuse.
 */
export const resolveBackupModelIds = async (
    ctx: Pick<ActionCtx, "runQuery">,
    userId: string,
    backupModels: ReadonlyArray<string> | undefined,
    model: string,
    filterRules: ModelFilterRules,
): Promise<string[]> => {
    const definitions = supportsBackupFallback(model) ? eligibleBackupModels(backupModels ?? [], model) : [];

    if (definitions.length === 0) {
        return [];
    }

    // The run's own rules, organization's model list included: a backup must honour the filters as much as the chosen model.
    const rules = filterRules;
    const allowed: string[] = [];

    for (const definition of definitions) {
        if (backupFilterRejection(definition, rules) === null && (await canRunPaidModel(ctx, userId, definition))) {
            allowed.push(definition.id);
        }
    }

    return allowed;
};

/**
 * `rules` are the run's (`loadModelFilterRules`, required): an organization's model list holds for a model of the user's own endpoint
 * too, which the gateway's filter never sees, so a run in such an organization is refused one (a browser-run one included).
 */
export const resolveRunModel = async (
    ctx: Pick<ActionCtx, "runQuery">,
    model: string,
    userId: string,
    rules: ModelFilterRules,
    plan?: RunPlan,
): Promise<RunModel> => {
    // `custom:<providerId>/<modelId>` — the user's own endpoint. Resolved up front
    // so a deleted/disabled endpoint fails loudly instead of silently falling back
    // to a platform model the user did not pick.
    const customModel = parseCustomModelId(model);

    if (customModel && organizationModelListApplies(rules)) {
        throw new AgentRunError("organization-policy", ORGANIZATION_ENDPOINT_MESSAGE);
    }

    if (!customModel) {
        await assertModelAllowed(ctx, model, userId, plan);

        return { allowTools: true, customProvider: undefined, leanTools: false };
    }

    const provider = await ctx.runQuery(internal.chat.custom_providers.getDecryptedCustomProvider, { providerId: customModel.providerId, userId });

    if (!provider) {
        throw new AgentRunError("custom-endpoint", "Custom endpoint missing or disabled");
    }

    // A loopback endpoint the user's browser calls — this server cannot reach it.
    if (isLocalBrowserProvider(provider.type)) {
        throw new AgentRunError("local-endpoint", "This model runs on your own computer and can only be used from the chat window in your browser");
    }

    return {
        allowTools: provider.supportsTools,
        customProvider: {
            ...(provider.accessKeyId && { accessKeyId: provider.accessKeyId }),
            apiKey: provider.apiKey,
            ...(provider.apiVersion && { apiVersion: provider.apiVersion }),
            baseUrl: provider.baseUrl,
            format: toGatewayFormat(provider.type),
            id: provider.id,
            ...(provider.region && { region: provider.region }),
        },
        leanTools: provider.leanTools,
    };
};

/**
 * `researchDepth` arrives as a plain string; tools index their depth tables
 * with the `ResearchDepth` union, so an unknown value would read as `undefined`
 * inside `webSearch`/`deepResearch`.
 */
export const toResearchDepth = (value: string | undefined): ResearchDepth => (value === "speed" || value === "thorough" ? value : "balanced");

/** The agent forwards the action ctx to tools as their `ToolCtx`, which declares `researchDepth`; the action ctx has no such field. */
export const setResearchDepth = (ctx: object, researchDepth: ResearchDepth): void => {
    (ctx as { researchDepth?: ResearchDepth }).researchDepth = researchDepth;
};

/** The agent forwards the action ctx to tools as their `ToolCtx`, which declares `chainSource`; the action ctx has no such field. */
export const setChainSource = (ctx: object, chainSource: string | undefined, chainTaskRunId?: string): void => {
    Object.assign(ctx, { chainSource, chainTaskRunId });
};

/** The agent forwards the action ctx to tools as their `ToolCtx`, which declares `dispatchOrigin`; the action ctx has no such field. */
export const setDispatchOrigin = (ctx: object, origin: DispatchOrigin): void => {
    (ctx as { dispatchOrigin?: DispatchOrigin }).dispatchOrigin = origin;
};

/**
 * A paused sub-agent child's last step offers no tool that would ask for approval: a request made there would have no step left
 * to answer it, so it could never be answered. Those are the tools its permissions set to `ask` (`requiresApproval`, from
 * `buildAgentTools`) and the built-ins that always need a person. Picked by permission, never by `needsApproval`: every
 * `createTool` tool carries a `needsApproval` function, most of which never ask. Every other tool stays, and the earlier
 * steps keep them all. `lastStep` (the tools' own, `applyToolPermissions`) is marked there, so a call that would still ask (its
 * arguments hide text) is refused instead.
 */
export const withoutAskToolsOnLastStep = (
    args: Record<string, unknown>,
    toolNames: ReadonlyArray<string>,
    requiresApproval: ReadonlyArray<string> | undefined,
    maxSteps: number,
    lastStep?: LastStep,
): void => {
    const asking = new Set([...(requiresApproval ?? []), ...BUILTIN_TOOLS_NEEDING_A_PERSON]);
    const plain = toolNames.filter((name) => !asking.has(name));
    const narrows = plain.length !== toolNames.length;

    if (!narrows && lastStep === undefined) {
        return;
    }

    const inner = args.prepareStep as ((step: { stepNumber: number }) => unknown) | undefined;

    args.prepareStep = async (step: { stepNumber: number }) => {
        const adjusted = (await inner?.(step)) as Record<string, unknown> | undefined;
        const isLast = step.stepNumber >= maxSteps - 1;

        if (lastStep) {
            lastStep.reached = isLast;
        }

        return isLast && narrows ? { ...adjusted, activeTools: plain } : adjusted;
    };
};

/**
 * Keeps `toolName` out of what the model is offered, on every step, while it stays in the agent's tools. A tool that was only put
 * there to run the call just approved (an answered question) is thereby never called again; the approved call itself runs outside
 * the model loop. It only removes, so wrap it before the hooks that filter further.
 */
export const withoutToolOffered = (args: Record<string, unknown>, toolNames: ReadonlyArray<string>, toolName: string): void => {
    const inner = args.prepareStep as ((step: unknown) => unknown) | undefined;

    args.prepareStep = async (step: unknown) => {
        const adjusted = (await inner?.(step)) as { activeTools?: ReadonlyArray<string> } | undefined;

        return { ...adjusted, activeTools: (adjusted?.activeTools ?? toolNames).filter((name) => name !== toolName) };
    };
};

/** The agent forwards the action ctx to tools as their `ToolCtx`, which declares `headless`; the action ctx has no such field. */
export const setHeadlessRun = (ctx: object): void => {
    (ctx as { headless?: boolean }).headless = true;
};

/** The agent forwards the action ctx to tools as their `ToolCtx`, which declares `replyKey`; the action ctx has no such field. */
export const setRunReplyKey = (ctx: object, replyKey: string): void => {
    (ctx as { replyKey?: string }).replyKey = replyKey;
};

/** The agent forwards the action ctx to tools as their `ToolCtx`, which declares `startedBy`; the action ctx has no such field. */
export const setRunStartedBy = (ctx: object, startedBy: string | undefined): void => {
    (ctx as { startedBy?: string }).startedBy = startedBy;
};

/**
 * The agent forwards the action ctx to tools as their `ToolCtx`, which declares `runTurn`. Set only when every field is
 * known: a run started before `/chat/start` recorded impersonation, or a snapshot written before these fields, sets none.
 */
export const setRunTurn = (ctx: object, turn: Partial<RunTurn> | undefined): void => {
    const { impersonated, promptMessageId, systemContext } = turn ?? {};

    (ctx as { runTurn?: RunTurn }).runTurn =
        impersonated === undefined || promptMessageId === undefined || systemContext === undefined
            ? undefined
            : { impersonated, promptMessageId, systemContext };
};

/**
 * The agent forwards the action ctx to tools as their `ToolCtx`, which declares `runToolSources`: the source of each tool
 * the run offers, read off its permission key (`builtin:…`, `mcp:…`, `connector:…`, `device:…`), never off its name; a
 * key with no source reads as `unknown`. A continuation passes the keys its snapshot recorded too, so a tool the step
 * that made the call was offered still counts after it is gone; a snapshot that recorded none sets none.
 */
export const setRunToolSources = (ctx: object, ...permissionKeys: ReadonlyArray<Record<string, string> | undefined>): void => {
    (ctx as { runToolSources?: ReadonlyArray<string> }).runToolSources = permissionKeys.includes(undefined)
        ? undefined
        : permissionKeys.flatMap((keys) => Object.values(keys ?? {}).map((key) => (key.includes(":") ? key.slice(0, key.indexOf(":")) : "unknown")));
};

/**
 * The organization whose policy caps this run's tools. A sub-agent it dispatches records it when the parent thread has no
 * stored organization, so the child is capped as the run was.
 */
export const setRunOrganizationId = (ctx: object, organizationId: string | null | undefined): void => {
    (ctx as { organizationId?: string | null }).organizationId = organizationId ?? null;
};

/**
 * That the space the caller's session is in could not be confirmed (`readSessionOrganization`): a thread with no organization of its
 * own is read without its idle notes, as no organization's lock can be ruled out. Read where the thread's context is built.
 */
export const setRunSessionOrganizationUnknown = (ctx: object, unknown: boolean | undefined): void => {
    (ctx as { sessionOrganizationUnknown?: boolean }).sessionOrganizationUnknown = unknown === true;
};

/** Whether the run's session organization could not be confirmed (`setRunSessionOrganizationUnknown`): what a fact it learns must not be filed under. */
const runSessionOrganizationUnknown = (ctx: object): boolean => (ctx as { sessionOrganizationUnknown?: boolean }).sessionOrganizationUnknown === true;

/**
 * A reply ended for good — drop the ciphertext of that reply's saved secret references (`requestSecret`). Best
 * effort: it must never fail or delay the end of a run, and what it misses waits for the housekeeping sweep.
 */
export const discardRunSecrets = async (ctx: Pick<ActionCtx, "runMutation">, run: { streamId: string; threadId: string }): Promise<void> => {
    try {
        await ctx.runMutation(internal.chat.request_secret.discardSecretsOfThread, { streamId: run.streamId, threadId: run.threadId as Id<"threads"> });
    } catch {
        // Swept later.
    }
};

/**
 * Whether memory is on for a run that acts on the OWNER's memory (their chat's replay, procedures and extraction) for the person
 * who started the turn: both their switches must be on, so a collaborator's opt-in never lifts the owner's opt-out.
 */
export const memoryOnForOwnerChat = (prefs: { memoryEnabled: boolean; ownerMemoryEnabled?: boolean }): boolean =>
    prefs.memoryEnabled === true && prefs.ownerMemoryEnabled !== false;

/** Personalization only when the user set any of it; `undefined` otherwise, so the prompt carries no empty block. */
export const toPersonalization = (prefs: {
    aboutMe?: string;
    customInstructions?: string;
    nickname?: string;
    profession?: string;
}): UserPersonalization | undefined => {
    const { aboutMe, customInstructions, nickname, profession } = prefs;

    return nickname || profession || aboutMe || customInstructions ? { aboutMe, customInstructions, nickname, profession } : undefined;
};

/** The user's own provider keys, or `undefined` when they set none. */
export const loadUserProviderKeys = async (ctx: Pick<ActionCtx, "runQuery">, userId: string): Promise<Record<string, string> | undefined> => {
    const keys = await ctx.runQuery(internal.auth.functions.getDecryptedProviderKeysQuery, { userId });

    return Object.keys(keys).length > 0 ? keys : undefined;
};

/** At most this much of the prompt is embedded for memory and knowledge-base retrieval. */
const RETRIEVAL_TEXT_LENGTH = 2000;

/** A memory injected into a reply's prompt — recorded on the reply for the "why was this used" view. */
export type RetrievedMemoryRef = { memoryId: string; score: number };

/** A memory as retrieval returns it, for the per-minute cache. */
type RetrievedMemory = {
    category: string;
    confidence: number;
    eventEnd?: string;
    eventStart?: string;
    /** Unset on an entry cached before retrieval returned it. */
    lastConfirmedAt?: number;
    memory: string;
    memoryId: string;
    /** A sign-in not the owner's own wrote it (`memories.othersWroteAt`): a run that injects it marks its chat. */
    othersWrote?: true;
    score: number;
    validUntil?: string;
};

const MEMORY_RETRIEVAL_CACHE_TTL_MS = 60_000;
// How long a search may run between setting the cache lifetime and writing the result.
const RETRIEVAL_SEARCH_MARGIN_MS = 30_000;

/** The cache lives for at most a minute, and never past the user's next local midnight: a fact that expires then must not be served. */
const retrievalCacheTtl = (timeZone: string | null | undefined): number => {
    const now = Date.now();
    const day = localDayOf(now, timeZone);
    let instant = now;

    // Looks a margin past the full lifetime, so a midnight hours away leaves the whole minute.
    while (instant - now < MEMORY_RETRIEVAL_CACHE_TTL_MS + RETRIEVAL_SEARCH_MARGIN_MS && localDayOf(instant, timeZone) === day) {
        instant += 1000;
    }

    // The lifetime is set before the search runs and the result is written after it, so a search of up to 30 s can end past midnight.
    return Math.max(0, Math.min(MEMORY_RETRIEVAL_CACHE_TTL_MS, instant - now - RETRIEVAL_SEARCH_MARGIN_MS));
};

/**
 * The memory block for the system prompt, built when the prompt is put together: each memory's day is read from its
 * time in the run's timezone, so a cached retrieval never carries a day of another timezone, and `now` is the run's.
 */
const memoryBlock = (memories: RetrievedMemory[], timeZone: string | null | undefined, now: number): string | undefined => {
    if (memories.length === 0) {
        return undefined;
    }

    const dated = memories.map((m) => {
        return { ...m, ...(m.lastConfirmedAt !== undefined && { confirmedOn: localDayOf(m.lastConfirmedAt, timeZone) }) };
    });

    // The system prompt states the date only with a timezone (`getSystemPrompt`): without one, the block says the day.
    return buildMemoryContext(dated, timeZone ? {} : { today: localDayOf(now, "UTC") });
};

/** The memories for the system prompt, and which of them go into it. */
const retrieveMemories = async (
    ctx: ActionCtx,
    userId: string,
    searchText: string,
    botId?: string,
    timeZone?: string | null,
    organizationId?: string | null,
): Promise<{ memories: RetrievedMemory[]; refs: RetrievedMemoryRef[] }> => {
    // A prompt of two words or fewer ("thanks", "ok", "yes") has nothing to match
    // a memory against, so it skips the embedding and the vector search. One naming
    // a day that exists ("tomorrow?", not "31 February") is searched: an appointment
    // is found by its date alone.
    if (countSearchWords(searchText) < MIN_SEARCH_WORDS && timeWindowOf(searchText, localDayOf(Date.now(), timeZone)) === undefined) {
        return { memories: [], refs: [] };
    }

    try {
        // Only the caller's own memories, read on their own shard (`servesUser`). A
        // collaborator's turn on the owner's shard never gets here: memory is read
        // only in a chat that is the caller's alone (`memoryAllowedInChat`).
        //
        // The run's own organization always goes to the search: its gate judges that space's policy (an organization that
        // lists no embedding model reads by keyword) and the person's membership itself, on the primary, so a read that
        // failed here must never make the search believe the run is personal.
        //
        // The same question twice in a minute (a regenerate, a retry) is answered
        // from a 60 s cache. A memory deleted in that minute can still reach one
        // reply, which is the cost of skipping the embedding call. A run in an organization reads and writes that cache
        // only once the person is confirmed a member NOW (`getMemoryOrganization`, failing closed): a member who was removed,
        // or whose membership could not be read, is answered by the search itself and never from what an entry holds from
        // when they belonged.
        let memories: RetrievedMemory[];

        if (servesUser(userId)) {
            const member = organizationId
                ? await ctx.runQuery(internal.memory.functions.getMemoryOrganization, { organizationId, userId }).catch(() => null)
                : null;
            const retrieval = {
                botId,
                localDay: timeZone === undefined ? undefined : localDayOf(Date.now(), timeZone),
                // Part of the cache key: a space whose policy turns memory off must not be served what another space cached.
                ...(organizationId && { organizationId }),
                searchText: searchText.trim().toLowerCase(),
                // Read with the preferences: `null` is "none stored", so retrieval does not read it again.
                timeZone: timeZone ?? null,
                userId,
            };

            memories =
                organizationId && member === null
                    ? await ctx.runAction(internal.memory.retrieve.retrieveRelevantMemories, retrieval)
                    : await new ActionCache<typeof retrieval, RetrievedMemory[]>(undefined, {
                          action: internal.memory.retrieve.retrieveRelevantMemories,
                          name: "memory/retrieve",
                          ttl: retrievalCacheTtl(timeZone),
                      }).fetch(ctx, retrieval);
        } else {
            memories = await callOnShard(
                internal.memory.retrieve.retrieveRelevantMemories,
                { botId, ...(organizationId && { organizationId }), searchText, timeZone: timeZone ?? null, userId },
                { shardKey: userId },
            );
        }

        return {
            memories,
            refs: memories.map(({ memoryId, score }) => {
                return { memoryId, score };
            }),
        };
    } catch (error) {
        streamLogger.warn("[AgentRun] Memory retrieval failed:", error);

        return { memories: [], refs: [] };
    }
};

/**
 * Whether a run in `threadId` may read `userId`'s memory: only in a chat that is theirs alone (`getMemoryChatRefusal`; a
 * locked chat is). A failed check reads none, and the run goes on without memory.
 */
export const memoryAllowedInChat = async (ctx: Pick<ActionCtx, "runQuery">, threadId: string, userId: string): Promise<boolean> => {
    try {
        return (await ctx.runQuery(internal.chat.memory_chat.getMemoryChatRefusal, { now: Date.now(), threadId: threadId as Id<"threads">, userId })) === null;
    } catch (error) {
        streamLogger.warn("[AgentRun] Memory chat check failed, reading no memory:", error);

        return false;
    }
};

/** What a resumed run's replay may still carry: `chat`, the chat is still the owner's alone; `memory`, and memory is on. */
interface ReplayReadable {
    chat: boolean;
    memory: boolean;
}

/** The private-chat-only tools that answer by the memory block's own check (`getMemoryChatRefusal`): a step in a chat no longer the owner's alone is not offered them. */
const MEMORY_CHAT_TOOLS: ReadonlySet<string> = new Set([PROCEDURE_READ_TOOL, "searchMemory", "searchPastChats"]);

/**
 * Checks the chat again before each step of a run after its first, which goes on the check the run made at its start: once the
 * chat is no longer `userId`'s alone (shared while the reply runs; a failed check counts), that step and every later one goes
 * out without the memory block in its instructions (`withoutMemoryContext`) and without {@link MEMORY_CHAT_TOOLS}, with no
 * further check. A step in a chat still theirs alone gets what the inner `prepareStep` returned, as it was.
 *
 * Wraps `args.prepareStep` (call it after every wrapper that changes the step) only when `system` holds a memory block or
 * `toolNames` one of those tools, so a run with neither costs no query. The returned check is for a call outside the step
 * loop (the step-cap wrap-up), on the same terms; `undefined` when nothing was wrapped.
 */
export const recheckMemoryEachStep = (
    ctx: Pick<ActionCtx, "runQuery">,
    args: Record<string, unknown>,
    run: {
        /**
         * A resumed run's history is replayed too: it holds the results of memory tools from before the pause, which go out only while
         * the same check passes. `firstStep` answers for its first step (the check made at the resume, `memoryOn` included); each
         * later one asks the chat again and needs `memoryOn` too. They are withheld BEFORE any compression of the history, which
         * would copy them into plain text: the run's other compressions (the call's first and its retry) go through the guard set on `ctx`.
         */
        replay?: { firstStep: () => Promise<ReplayReadable>; memoryOn: Promise<boolean> };
        system: string | undefined;
        threadId: string;
        toolNames: ReadonlyArray<string>;
        userId: string;
    },
): (() => Promise<boolean>) | undefined => {
    const { replay, system, threadId, toolNames, userId } = run;
    const holdsBlock = system !== undefined && withoutMemoryContext(system) !== system;
    const hasMemoryTool = toolNames.some((name) => MEMORY_CHAT_TOOLS.has(name));

    if (!holdsBlock && !replay && !hasMemoryTool) {
        return undefined;
    }

    let refused = false;
    let firstStep = true;
    const allowed = async (): Promise<boolean> => {
        if (!refused && !(await memoryAllowedInChat(ctx, threadId, userId))) {
            refused = true;
            streamLogger.info("[AgentRun] The chat is not the owner's alone: the run's next steps go without memory");
        }

        return !refused;
    };
    const inner = args.prepareStep as ((step: unknown) => unknown) | undefined;

    if (replay) {
        // Before the first step this is the check made at the resume; after it, the chat is asked again, as for a step.
        const readable = async (): Promise<ReplayReadable> => {
            if (firstStep) {
                return await replay.firstStep();
            }

            const chat = await allowed();

            return { chat, memory: chat && (await replay.memoryOn) };
        };

        setMemoryReplayGuard(ctx, async (messages) => {
            if (!carriesPrivateTool(messages)) {
                return messages;
            }

            const verdict = await readable();

            return verdict.chat && verdict.memory ? messages : (withholdPrivateReplay(messages, verdict) as typeof messages);
        });
    }

    args.prepareStep = async (step: { instructions?: unknown; messages?: ReadonlyArray<unknown> }) => {
        const first = firstStep;
        const replayed = replay !== undefined && step.messages !== undefined && carriesPrivateTool(step.messages) ? step.messages : undefined;
        // A step with nothing of memory in it asks nothing, as a run without a block or a memory tool never did.
        // The first call the run makes goes on the check at its start; a later run of the same arguments (a goal round, a retry) is checked.
        const stepAllowed = first || (!holdsBlock && replayed === undefined && !hasMemoryTool) || (await allowed());

        firstStep = false;

        let incoming = step;

        if (replay && replayed) {
            const readable = first ? await replay.firstStep() : { chat: stepAllowed, memory: stepAllowed && (await replay.memoryOn) };

            if (!readable.chat || !readable.memory) {
                incoming = { ...step, messages: withholdPrivateReplay(replayed, readable) };
            }
        }

        const adjusted = (await inner?.(incoming)) as
            | { activeTools?: ReadonlyArray<string>; instructions?: unknown; messages?: ReadonlyArray<unknown> }
            | undefined;
        // What the compression of the inner step left, else what was withheld above.
        const history = incoming === step || adjusted?.messages !== undefined ? adjusted : { ...adjusted, messages: incoming.messages };

        if (stepAllowed) {
            return history;
        }

        const current = adjusted?.instructions ?? step.instructions;
        // Instructions held as system messages are never built here: the run's own prompt stands in for them.
        const instructions = typeof current === "string" ? current : system;

        return {
            ...history,
            activeTools: (adjusted?.activeTools ?? toolNames).filter((name) => !MEMORY_CHAT_TOOLS.has(name)),
            ...(instructions !== undefined && { instructions: withoutMemoryContext(instructions) }),
        };
    };

    return allowed;
};

export const retrieveMemoryContext = async (
    ctx: ActionCtx,
    userId: string,
    searchText: string,
    botId?: string,
    timeZone?: string | null,
    organizationId?: string | null,
): Promise<string | undefined> => {
    const { memories } = await retrieveMemories(ctx, userId, searchText, botId, timeZone, organizationId);

    return memoryBlock(memories, timeZone, Date.now());
};

/**
 * Knowledge-base excerpts for the prompt, numbered for citation, and the
 * `source` documents that back the numbers (`knowledge/citations.ts`).
 */
const retrieveKnowledgeContext = async (
    ctx: Pick<ActionCtx, "runAction">,
    args: { admittedRun?: boolean; organizationId?: string; query: string; threadId: string; userId: string },
): Promise<{ context: string | undefined; sources: KnowledgeSource[] }> => {
    try {
        return buildKnowledgeCitations(await ctx.runAction(internal.knowledge.retrieve.search, args));
    } catch (error) {
        streamLogger.warn("[AgentRun] Knowledge base retrieval failed:", error);

        return { context: undefined, sources: [] };
    }
};

/**
 * Characters of the longest context a run of `context` may append: which of its two kinds it sends is known only once its
 * tools are built (`instruction_read` may be removed), so an Auto route, chosen before, is sized for the longer.
 */
export const longestContextCharacters = (context: {
    contextParts: string[];
    contextPartsWithoutInstructions: string[];
    /** The learned procedures block, which the run adds only while its tools keep `procedure_read`. */
    proceduresBlock?: string;
}): number =>
    Math.max(context.contextParts.join("\n\n").length, context.contextPartsWithoutInstructions.join("\n\n").length) +
    (context.proceduresBlock ? context.proceduresBlock.length + 2 : 0);

/** A learned procedure the run lists: the id and title the tool matches, and the line the prompt shows. */
interface ListedProcedureRow {
    _id: string;
    /** Edited from a sign-in not the owner's own (`learnedSkills.editedByImpersonator`). */
    editedByImpersonator?: true;
    title: string;
    whenToUse: string;
}

/**
 * The owner's learned procedures in `scopes`: none unless learned procedures and memory are both on and the chat is the owner's
 * alone (`allowed`, memory's own check). A failed read lists none, so a run goes on without them.
 */
const listProcedureRows = async (
    ctx: Pick<ActionCtx, "runQuery">,
    run: {
        allowed: () => Promise<boolean>;
        prefs: { learnedSkillsEnabled?: boolean; memoryEnabled: boolean; ownerMemoryEnabled?: boolean };
        scopes: ReadonlyArray<ScopePair>;
        userId: string;
    },
): Promise<ListedProcedureRow[]> => {
    if (!run.prefs.learnedSkillsEnabled || !memoryOnForOwnerChat(run.prefs) || !(await run.allowed())) {
        return [];
    }

    try {
        return await ctx.runQuery(internal.skills.learned_run.listRunProcedures, {
            scopes: run.scopes as { botId: Id<"bots"> | null; projectId: Id<"projects"> | null }[],
            userId: run.userId,
        });
    } catch (error) {
        streamLogger.warn("[AgentRun] Learned procedures read failed, listing none:", error);

        return [];
    }
};

const readLocalPreferences = (ctx: Pick<ActionCtx, "runQuery">, run: { organizationId?: string | null; threadId: string; userId: string }) =>
    ctx.runQuery(internal.auth.functions.getUserPreferencesQuery, {
        ...(run.organizationId && { organizationId: run.organizationId }),
        threadId: run.threadId as Id<"threads">,
        userId: run.userId,
    });

type RunPreferences = Awaited<ReturnType<typeof readLocalPreferences>> & {
    /** The run user's own memory setting, as the thread's organization policy leaves it, when `memoryEnabled` is the sender's instead. */
    ownerMemoryEnabled?: boolean;
};

/** What a managed setting reads as when nobody could say what the person chose: off, as a failed read of them is. */
const UNREAD_MANAGED = { memoryEnabled: false, resumeInterruptedRuns: false, threadSummariesEnabled: false } as const;

/**
 * The run user's preferences for a run in `threadId`. The read on the thread's shard is the one every run makes: what the
 * person set that shapes the prompt (personalization, language, timezone) and the organization's locks. For a collaborator's
 * turn on someone else's thread their own `userSettings` row lives on their own shard, so that read cannot see an opt-out they
 * made: the three settings a policy manages (memory, idle-chat notes, resuming an interrupted run) are read there, with the
 * thread's organization and owner deciding the policy, and replace the local ones. Nothing else comes from that read: a
 * collaborator's personalization never enters the owner's thread prompt.
 *
 * `sender`: whose switches those are when they are not `userId`'s: a continuation runs as the thread's owner, and the person
 * who started the turn it continues is `startedBy`. Then `ownerMemoryEnabled` keeps the owner's own memory setting beside the
 * sender's, since what the owner's chat may replay needs both. A cross-shard read that fails keeps the locks read for the sender on
 * this shard; when that fails too, their switches read as off.
 */
export const readRunPreferences = async (
    ctx: Pick<ActionCtx, "runQuery">,
    run: { organizationId?: string | null; sender?: string; threadId: string; userId: string },
): Promise<RunPreferences> => {
    const { organizationId, threadId, userId } = run;
    const sender = run.sender ?? userId;
    // Side by side: the thread read adds no wait to the preferences read. A thread that cannot be read is taken for the person's own.
    const [prefs, thread] = await Promise.all([
        readLocalPreferences(ctx, { organizationId, threadId, userId }),
        ctx.runQuery(internal.agent.threads.getThreadInternal, { threadId: threadId as Id<"threads"> }).catch(() => null),
    ]);

    if (!thread?.userId || thread.userId === sender) {
        return prefs;
    }

    const space = policyOrganizationOf(thread, organizationId);
    // The narrow read: the sender's personalization has no business reaching this shard.
    const managed = await callOnShard(
        internal.auth.functions.getManagedPreferencesQuery,
        { ...(space && { organizationId: space }), policyUserId: thread.userId, userId: sender },
        { shardKey: sender },
    ).catch(async (error: unknown) => {
        streamLogger.warn("[AgentRun] The collaborator's own settings could not be read; the thread's shard answers with the locks only:", error);

        // The run's own read is already the sender's when they are the run's user; else the locks are read for them here.
        return sender === userId ? undefined : await readLocalPreferences(ctx, { organizationId, threadId, userId: sender }).catch(() => UNREAD_MANAGED);
    });

    if (!managed) {
        return prefs;
    }

    return {
        ...prefs,
        memoryEnabled: managed.memoryEnabled,
        ...(sender !== userId && { ownerMemoryEnabled: prefs.memoryEnabled }),
        resumeInterruptedRuns: managed.resumeInterruptedRuns,
        threadSummariesEnabled: managed.threadSummariesEnabled,
    };
};

/**
 * The per-user context an interactive run reads before it starts: preferences
 * and personalization, the thread's settings, the user's provider keys, and the
 * extra system-prompt context — relevant memories, knowledge-base excerpts,
 * the project's context and the thread's own instructions.
 *
 * Retrieval runs only for a non-empty `promptText` (a resumed group turn has
 * none). `customSystemPrompt` is the request's; the thread's setting wins.
 */
export const loadRunContext = async (
    ctx: ActionCtx,
    args: {
        /** Set only by a caller whose run was admitted by the stream gate: a locked chat's knowledge scope is empty without it. */
        admittedRun?: boolean;
        customSystemPrompt?: string;
        /** The files the run's message attaches: the project's rule files applied by pattern match their names. */
        fileIds?: string[];
        /** The space the run is in (`policyOrganizationOf`): its organization's policy applies to the settings read here. Omit for a personal run. */
        organizationId?: string | null;
        /**
         * List the owner's learned procedures (`procedure_read`): only the interactive chat run asks. A group turn, a headless or trigger
         * run, a sub-agent's run and a recovered reply never do, so none of them pays the reads or carries the taint.
         */
        procedures?: boolean;
        promptText?: string;
        researchDepth?: string;
        /** Read the sub-agent role catalog: only a run that may hand work to one asks (a group turn does not). */
        roleCatalog?: boolean;
        /** Who started the turn, when that is not `userId` (a resumed group turn runs as the owner): team notes need both to read them. */
        startedBy?: string;
        threadId: string;
        threadLanguage?: string;
        userId: string;
    },
) => {
    const { organizationId, threadId, userId } = args;
    const retrievalText = args.promptText?.slice(0, RETRIEVAL_TEXT_LENGTH);
    // This is on the wait for the first token, so nothing waits on a read it
    // does not use: the knowledge base needs neither preferences nor settings
    // and starts at once, memory waits only for the opt-in in the preferences,
    // and the project only for the thread settings that name it.
    const prefsPromise = readRunPreferences(ctx, { organizationId, threadId, userId });
    const threadSettingsPromise = ctx.runQuery(internal.chat.functions.getThreadSettings, { threadId });
    // A missing or foreign bot reads as null: the chat runs as the plain assistant,
    // on the user's own memories.
    const botPromise = threadSettingsPromise.then(async (settings) => {
        if (!settings?.botId) {
            return null;
        }

        const bot = await ctx.runQuery(internal.bots.functions.getBotForRun, { botId: settings.botId, userId });

        return bot ? { ...bot, botId: settings.botId } : null;
    });
    // One answer for memory and for the procedures list: a run that reads both asks once.
    let chatAllowed: Promise<boolean> | undefined;
    const chatAllowedForMemory = (): Promise<boolean> => {
        chatAllowed ??= memoryAllowedInChat(ctx, threadId, userId);

        return chatAllowed;
    };
    const proceduresPromise = args.procedures
        ? Promise.all([prefsPromise, threadSettingsPromise, botPromise]).then(
              async ([loaded, settings, proceduresBot]): Promise<{ rows: ListedProcedureRow[]; scopes: ScopePair[] } | undefined> => {
                  const scopes = scopesOf({ botId: proceduresBot?.botId, includeUserWide: true, projectId: settings?.projectId });
                  const rows = await listProcedureRows(ctx, { allowed: chatAllowedForMemory, prefs: loaded, scopes, userId });

                  return rows.length > 0 ? { rows, scopes } : undefined;
              },
          )
        : undefined;
    // The project's team notes, by the access of the people the turn is for. Beside personal memory they take at most their
    // reserved places; the memory chat check is the one memory asks.
    const teamNotesPromise = threadSettingsPromise.then(async (settings) => {
        if (!settings?.projectId) {
            return NO_TEAM_NOTES;
        }

        const { memoryEnabled } = await prefsPromise;
        const besideMemory = Boolean(retrievalText) && memoryEnabled && (await chatAllowedForMemory());

        return await loadTeamNotes(ctx, {
            besideMemory,
            projectId: settings.projectId,
            searchText: retrievalText ?? "",
            ...(args.startedBy !== undefined && { startedBy: args.startedBy }),
            userId,
        });
    });
    const [prefs, threadSettings, userProviderKeys, retrieved, knowledgeContext, project, bot, roleCatalog, procedures, teamNotes] = await Promise.all([
        prefsPromise,
        threadSettingsPromise,
        loadUserProviderKeys(ctx, userId),
        prefsPromise.then(async (loaded) => {
            if (!loaded.memoryEnabled || !retrievalText) {
                return undefined;
            }

            // Memory reaches the model only in a chat that is the user's alone: checked here, beside the bot read, for the
            // run's first step, and again before each later one (`recheckMemoryEachStep`).
            const [allowed, memoryBot] = await Promise.all([chatAllowedForMemory(), botPromise]);

            if (!allowed) {
                return undefined;
            }

            return await retrieveMemories(ctx, userId, retrievalText, memoryBot?.botId, loaded.timezone, organizationId);
        }),
        retrievalText
            ? retrieveKnowledgeContext(ctx, {
                  ...(args.admittedRun && { admittedRun: true }),
                  ...(organizationId && { organizationId }),
                  query: retrievalText,
                  threadId,
                  userId,
              })
            : undefined,
        threadSettingsPromise.then(async (settings) =>
            settings?.projectId
                ? await ctx.runQuery(internal.projects.functions.getProjectContextForRun, {
                      ...(args.fileIds && args.fileIds.length > 0 && { fileIds: args.fileIds.slice(0, MAX_ATTACHED_FILES) as Id<"chatFiles">[] }),
                      projectId: settings.projectId as Id<"projects">,
                      userId,
                  })
                : null,
        ),
        botPromise,
        // Alongside the project read, so it adds no wait of its own.
        args.roleCatalog ? ctx.runQuery(internal.sub_agents.role_settings.getRoleCatalogForRun, { threadId, userId }) : null,
        proceduresPromise,
        teamNotesPromise,
    ]);

    // The team notes take their places from memory's: with none, memory keeps all of its own.
    const memoryPlaces = MAX_AUTO_INJECT - Math.min(TEAM_RESERVED, teamNotes.count);
    // Built here, as the prompt is put together, so its "today" is this run's.
    const injectedMemories = retrieved?.memories.slice(0, memoryPlaces) ?? [];
    const memoryContext = memoryBlock(injectedMemories, prefs.timezone, Date.now());
    const proceduresBlock = procedures
        ? buildLearnedProceduresContext(
              procedures.rows.map((row) => {
                  return { id: row._id, title: row.title, whenToUse: row.whenToUse };
              }),
          )
        : undefined;
    const customSystemPrompt = threadSettings?.customSystemPrompt ?? args.customSystemPrompt;
    const partsWith = (projectText: string | null | undefined): string[] =>
        [
            memoryContext,
            knowledgeContext?.context,
            projectText ? `PROJECT CONTEXT:\n${projectText}` : undefined,
            teamNotes.block,
            bot ? `BOT (${bot.name}) INSTRUCTIONS:\n${bot.instructions}` : undefined,
            customSystemPrompt ? `ADDITIONAL INSTRUCTIONS:\n${customSystemPrompt}` : undefined,
        ].filter((part): part is string => !!part);
    const contextParts = partsWith(project?.text);

    const personalization = toPersonalization(prefs);
    // The thread's stored instructions win over the request's (`customSystemPrompt` above).
    const systemPromptSource = threadSettings?.customSystemPrompt === undefined ? "request" : "thread";

    return {
        /** The bot this chat runs as, when it resolves; its memory is written in that scope. */
        botId: bot?.botId,
        /** Appended to the agent's instructions, in this order, by a run that lists the project's `auto` files. */
        contextParts,
        /**
         * The same parts for a run that lists none of them (`projectInstructions` unused): its project text is chosen without the
         * list's cost (`projectRunContext`), so the list never takes room from files that run is given.
         */
        contextPartsWithoutInstructions: project?.textWithoutInstructions === undefined ? contextParts : partsWith(project.textWithoutInstructions),
        /** `contextParts` holds a team notes block: a pause's snapshot names the project, so its continuation can check it. */
        hasTeamNotes: teamNotes.block !== undefined,
        /** The passages behind the `[n]` citations; `afterRun` records them on the reply. */
        knowledgeSources: knowledgeContext?.sources ?? [],
        memoryEnabled: prefs.memoryEnabled,
        prefs: {
            autoCompactThreshold: prefs.autoCompactThreshold,
            backupModels: prefs.backupModels,
            language: args.threadLanguage || prefs.language,
            learnedSkillsEnabled: prefs.learnedSkillsEnabled,
            location: prefs.location,
            personalization,
            threadSummariesEnabled: prefs.threadSummariesEnabled,
            timezone: prefs.timezone,
        },
        procedures: procedures?.rows ?? [],
        proceduresBlock,
        /**
         * The learned procedures the run may list (`procedure_read`), from the same read as `proceduresBlock`: a run puts the block in its
         * prompt only while its tools keep that tool. Empty when none were listed, whatever the reason.
         */
        procedureScopes: procedures?.scopes ?? [],
        /**
         * The project's `auto` rule files, from the same read: a run whose tools keep `instruction_read` over them
         * (`buildAgentTools`) lists them after `contextParts` (`renderInstructionList`); one that does not leaves them out.
         */
        projectInstructions: project?.instructions ?? [],
        researchDepth: toResearchDepth(args.researchDepth),
        /** Memories injected above; `afterRun` records them on the reply. */
        retrievedMemories: retrieved?.refs.slice(0, memoryPlaces) ?? [],
        /** The sub-agent roles that have a model (`sub-agents/roles.ts`); the run adds it only while it can delegate. */
        roleCatalog: roleCatalog ?? undefined,
        /** One kind per piece of the system prompt above, for the saved-login verdict (`system-context-kinds.ts`). */
        systemContext: systemContextKinds({
            bot,
            knowledge: Boolean(knowledgeContext?.context),
            learnedProcedures: Boolean(proceduresBlock),
            learnedProceduresByOthers: procedures?.rows.some((row) => row.editedByImpersonator === true) === true,
            memories: Boolean(memoryContext),
            // Only the injected ones: a memory cut for the team notes never reaches the prompt.
            memoriesByOthers: injectedMemories.some((memory) => memory.othersWrote === true),
            personalization: personalization !== undefined || Boolean(prefs.location) || Boolean(prefs.language),
            personalizationByImpersonator: prefs.personalizationByImpersonator,
            project: Boolean(project),
            projectByOthers: project !== null && project !== undefined && project.byOthers !== false,
            systemPrompt: customSystemPrompt ? systemPromptSource : undefined,
            teamNotes: teamNotes.block !== undefined,
            threadLanguage: Boolean(args.threadLanguage),
        }),
        threadSettings,
        /**
         * Knowledge, memory, learned procedures or project context is in the prompt: the quick check for low-risk tool calls never runs
         * (`low-risk-approval.ts`). Set whenever a procedure was listed, even if the run's tools later lose `procedure_read`.
         */
        untrustedContext: injectsUntrustedContext({
            knowledge: knowledgeContext?.context,
            memory: memoryContext,
            procedures: proceduresBlock,
            project: [project?.text, renderInstructionList(project?.instructions ?? [])].filter(Boolean).join("\n\n") || undefined,
            teamNotes: teamNotes.block,
            threadPrompt: threadSettings?.customSystemPrompt,
        }),
        userProviderKeys,
    };
};

export type RunContext = Awaited<ReturnType<typeof loadRunContext>>;

/**
 * The `auto` rule files of `projectId`, the project a paused run listed them from, for `userId` (`getProjectContextForRun`,
 * with its access check): none when the run recorded no project, or the user can no longer reach it. Read anew, they may hold another
 * member's words the paused run never had (an accepted suggestion meanwhile): the run's chat is marked before the tool can read them, and
 * a failed mark fails the read.
 */
const readProjectInstructions = async (ctx: ActionCtx, projectId: string | undefined, run: { threadId: string; userId: string }): Promise<RunInstruction[]> => {
    if (!projectId) {
        return [];
    }

    const project = await ctx.runQuery(internal.projects.functions.getProjectContextForRun, { projectId: projectId as Id<"projects">, userId: run.userId });

    if (project?.byOthers === true && project.instructions.length > 0) {
        await ctx.runMutation(internal.agent.others_words_mark.markOthersWordsOfRun, run);
    }

    return project?.instructions ?? [];
};

/**
 * The learned procedures a paused run offered `procedure_read` over, listed anew in the scopes it recorded with the same checks as
 * a fresh run. Any refusal or failed read lists none, so the tool is still built but finds nothing.
 */
const readResumeProcedures = async (
    ctx: ActionCtx,
    scopes: ReadonlyArray<ScopePair>,
    threadId: string,
    userId: string,
    preferences: ReturnType<typeof readRunPreferences>,
): Promise<ProcedureOffer> => {
    const prefs = await preferences.catch(() => undefined);
    const rows = prefs ? await listProcedureRows(ctx, { allowed: async () => await memoryAllowedInChat(ctx, threadId, userId), prefs, scopes, userId }) : [];

    return {
        listed: rows.map(({ _id, title }) => {
            return { _id, title };
        }),
        scopes,
    };
};

/** A message the user sent into a running reply, and when they sent it. */
interface SteeredText {
    /** The saved message row the steer was delivered in (`deliverSteers`); steers delivered together share it. */
    messageId?: string;
    /** The owner did not type it (`notTypedSteers`): an admin's, an extension's or a draft from outside. Never quoted as their words, never shown to extraction. */
    notTyped?: boolean;
    /** When the user sent it (`steerRun`), not when the run took it. */
    sentAt: number;
    text: string;
}

/**
 * Where each steer starts in the prompt-and-steers text extraction reads (joined a blank line apart, each as
 * `texts` gives it: day label included), with when it was sent and the message it was saved in, so a memory quoting it
 * links there.
 */
const steerOffsets = (
    prompt: string,
    steered: ReadonlyArray<SteeredText>,
    texts: ReadonlyArray<string>,
): { at: number; from: number; messageId?: string; notTyped?: true }[] => {
    // An empty prompt (an approval continuation extracts only its steers) leaves no separator before the first steer.
    let from = prompt.length > 0 ? prompt.length + 2 : 0;

    return steered.map((part, index) => {
        const offset = {
            at: part.sentAt,
            from,
            ...(part.messageId !== undefined && { messageId: part.messageId }),
            ...(part.notTyped === true && { notTyped: true as const }),
        };

        from += (texts[index] ?? part.text).length + 2;

        return offset;
    });
};

/**
 * The steers as memory extraction reads them: one sent on another local day than `sinceAt` (the prompt's) starts with
 * `[sent on YYYY-MM-DD]`, so "tomorrow" in it is read against its own day (`EXTRACTION_SYSTEM_PROMPT`).
 */
export const labelSentDays = (
    texts: ReadonlyArray<string>,
    sentAt: ReadonlyArray<number> | undefined,
    sinceAt: number | undefined,
    timeZone: string | undefined,
): string[] => {
    const since = sinceAt === undefined ? undefined : localDayOf(sinceAt, timeZone);

    return texts.map((text, index) => {
        const at = sentAt?.[index];
        const day = at === undefined ? undefined : localDayOf(at, timeZone);

        return day === undefined || since === undefined || day === since ? text : `[sent on ${day}] ${text}`;
    });
};
/**
 * Bookkeeping after a streamed run: the reply's timing (awaited before this
 * returns, so the action does not end with it in flight), the memories its
 * prompt carried, and — when `extractMemory` is set — memory extraction from
 * the exchange plus the activity stamp nightly reflection schedules from
 * (`memory/reflection.ts`). Billing is not here; the LLM Gateway usage webhook
 * owns it.
 */

export const afterRun = async (
    ctx: Pick<ActionCtx, "runMutation" | "scheduler">,
    args: {
        /** The bot the run is for, so its memory extraction stays in that bot's scope. */
        botId?: string;
        /** The connectors this run could not use; left as a note on the reply's first row (`chat/connector-state.ts`). */
        connectorStates?: ReadonlyArray<ConnectorStatePart>;
        extractMemory: boolean;
        firstTokenTime: number | undefined;
        /** From `loadRunContext`; recorded on the reply's first row as citation sources. */
        knowledgeSources?: ReadonlyArray<KnowledgeSource>;
        /**
         * The replying user's `learnedSkillsEnabled`, passed only for a reply that ended (not one paused on an approval: its
         * continuation carries no prompt). Absent or off schedules no capture job; the job's claim re-checks every rule.
         */
        learnedSkills?: boolean;
        /** The space the run is in (`policyOrganizationOf`): its policy applies to the memory and summary jobs this schedules. */
        organizationId?: string | null;
        /** The thread's owner, sent with the memory job: it runs on the sender's shard, which cannot read the thread, and the owner's membership decides the policy. */
        policyUserId?: string;
        /** The run's project, the scope a procedure captured outside a bot is saved in. */
        projectId?: string;
        prompt: string;
        /** When the user sent the prompt (its row's `_creationTime`): "tomorrow" in it is read against that day, and a memory quoting it is dated by it. */
        promptAt?: number;
        /** The user's message row the prompt was saved as; a memory learned from it links there. */
        promptMessageId?: string;
        /** The part of the prompt the user typed (`typedTextOf`): the only text a memory's quote may come from. */
        quotablePrompt?: string;
        /** `false` when the caller records the reply's usage itself (the watchdog's close does, inside its transaction). */
        recordUsage?: boolean;
        /** From `loadRunContext`; recorded on the reply's first row, the id its UI message carries. */
        retrievedMemories?: ReadonlyArray<RetrievedMemoryRef>;
        savedMessages: ReadonlyArray<MessageDoc> | undefined;
        /** The skill that answered, for the usage page's per-skill breakdown; absent for the plain assistant. */
        skill?: ReplySkill;
        /**
         * What the user sent into the reply while it ran, each with when they sent it (`createRunSteering`): memory extraction
         * reads it with the prompt, and "tomorrow" in one sent after midnight means the day after.
         */
        steered?: ReadonlyArray<SteeredText>;
        /**
         * The replying user's `threadSummariesEnabled`. Off (the default) schedules no summary job at all; the job
         * re-checks the thread owner's own setting, which is the one that decides.
         */
        summarizeThread: boolean;
        threadId: string;
        /** The user's IANA zone, so the usage heatmap files the reply under their calendar day. */
        timeZone?: string;
        /** Absent for a reply recovered after its worker died: when it started is not known, so no timing is recorded. */
        timingStart?: number;
        userId: string;
    },
): Promise<void> => {
    const { firstTokenTime, savedMessages = [], timingStart } = args;
    const lastAssistantMessage = savedMessages.findLast((m) => !m.tool);

    // Started first so it runs beside the scheduling below, awaited last so a
    // returning action never leaves it in flight. A failed patch only loses a timing.
    const timing =
        lastAssistantMessage && timingStart !== undefined
            ? (async () =>
                  ctx.runMutation(internal.agent.messages.patchMessageTiming, {
                      durationMs: Date.now() - timingStart,
                      messageId: lastAssistantMessage._id as Id<"messages">,
                      ...(firstTokenTime !== undefined && { ttftMs: firstTokenTime - timingStart }),
                  }))().catch((error: unknown) => {
                  streamLogger.warn("[afterRun] Recording the reply's timing failed:", error);
              })
            : undefined;

    try {
        const results = await scheduleAfterRun(ctx, args);

        for (const result of results) {
            if (result.status === "rejected") {
                streamLogger.warn("[afterRun] Scheduling the post-run work failed:", result.reason);
            }
        }
    } catch (error) {
        streamLogger.warn("[afterRun] Scheduling the post-run work failed:", error);
    }

    await timing;
};

/** Schedules every post-run job and settles once each `runAfter` has; a rejected one is in the result, not thrown. */
const scheduleAfterRun = async (ctx: Pick<ActionCtx, "scheduler">, args: Parameters<typeof afterRun>[1]): Promise<PromiseSettledResult<unknown>[]> => {
    const { prompt, savedMessages = [], steered = [], threadId, userId } = args;
    const scheduled: Promise<unknown>[] = [];

    const firstReplyRow = savedMessages.find((m) => m.message?.role !== "user");

    // The citation chips behind the reply's `[n]`. Messages live on the thread's
    // shard, which is where this runs.
    if (firstReplyRow && args.knowledgeSources && args.knowledgeSources.length > 0) {
        scheduled.push(
            ctx.scheduler.runAfter(0, internal.knowledge.functions.recordKnowledgeSources, {
                messageId: firstReplyRow._id as Id<"messages">,
                sources: [...args.knowledgeSources],
            }),
        );
    }

    // The card for a connector that needs signing in again, on the reply the run wrote. Only this run writes it: the mutation is internal.
    if (firstReplyRow && args.connectorStates && args.connectorStates.length > 0) {
        scheduled.push(
            ctx.scheduler.runAfter(0, internal.chat.connector_state.recordConnectorState, {
                connectors: args.connectorStates.map(({ kind, name, slug, source }) => {
                    return { kind, name, slug, ...(source && { source }) };
                }),
                messageId: firstReplyRow._id as Id<"messages">,
                userId,
            }),
        );
    }

    // The "memories used" popover reads the memory rows on the THREAD's shard;
    // a collaborator's memories are on their own, so theirs are not recorded.
    if (firstReplyRow && args.retrievedMemories && args.retrievedMemories.length > 0 && servesUser(userId)) {
        scheduled.push(
            ctx.scheduler.runAfter(0, internal.memory.functions.recordRetrievedMemories, {
                memories: [...args.retrievedMemories],
                messageId: firstReplyRow._id as Id<"messages">,
                userId,
            }),
        );
    }

    // A long thread's older turns are summarised once it has been idle (`agent/thread-summaries.ts`). The job
    // names this reply's last row; a newer reply makes it a no-op, which is the debounce. It belongs to the thread,
    // so it runs on the thread's shard whoever replied.
    const lastSaved = lastRowOf(savedMessages);

    if (args.summarizeThread && lastSaved && lastSaved.order >= SUMMARY_MIN_ORDER) {
        scheduled.push(
            ctx.scheduler.runAfter(SUMMARY_IDLE_MS, internal.agent.thread_summaries.runThreadSummary, {
                afterMessageId: lastSaved._id as Id<"messages">,
                ...(args.organizationId && { organizationId: args.organizationId }),
                threadId: threadId as Id<"threads">,
            }),
        );
    }

    // Daily Brief (`notifications/daily-brief.ts`): activity keeps the next
    // morning's run scheduled for users who opted in. Throttled per isolate — the
    // job is a no-op read for everyone else, and scheduling it on every reply
    // would put one job per reply on the user's lane.
    if (servesUser(userId) && shouldNoteBriefActivity(userId)) {
        scheduled.push(ctx.scheduler.runAfter(0, internal.notifications.daily_brief.noteDailyBriefActivity, { userId }));
    }

    // Usage heatmap + per-skill breakdown (`usage/activity.ts`), on the user's own shard.
    // One record per reply: a steered run saved two (`repliesByOrder`).
    if (args.recordUsage !== false) {
        scheduleRepliesUsage(ctx.scheduler as never, savedMessages, {
            at: Date.now(),
            userId,
            ...(args.skill && { skill: args.skill }),
            ...(args.timeZone && { timeZone: args.timeZone }),
        });
    }

    if (!args.extractMemory || (!prompt && steered.length === 0)) {
        return await Promise.allSettled(scheduled);
    }

    // Memory is the USER's: in a thread someone shared, the extraction runs on
    // the collaborator's own shard, not the owner's this turn ran on.
    const memoryShard = servesUser(userId) ? undefined : userId;
    const scheduleMemory = async <A extends Record<string, unknown>>(target: { __lunoraRef: string }, jobArgs: A): Promise<string> =>
        memoryShard === undefined
            ? await ctx.scheduler.runAfter(0, target as never, jobArgs as never)
            : await runAfterOnShard(ctx.scheduler, 0, target, jobArgs, memoryShard);

    scheduled.push(scheduleMemory(internal.memory.reflection.noteMemoryActivity, { userId }));

    // A learned procedure (`skills/learned-capture.ts`) from the owner's own reply, on their own shard: a collaborator's is not
    // captured. Only typed words and step kinds go into the job (`learnedCaptureArgsOf`).
    const capture =
        args.learnedSkills === true && args.promptMessageId !== undefined && servesUser(userId)
            ? learnedCaptureArgsOf({
                  ...(args.botId && { botId: args.botId }),
                  prompt,
                  ...(args.projectId && { projectId: args.projectId }),
                  promptMessageId: args.promptMessageId,
                  quotablePrompt: args.quotablePrompt ?? "",
                  savedMessages,
                  steered,
                  threadId,
                  userId,
              })
            : null;

    if (capture) {
        scheduled.push(
            ctx.scheduler.runAfter(0, internal.skills.learned_capture.captureLearnedProcedure, {
                ...capture,
                ...(args.organizationId && { organizationId: args.organizationId }),
                ...(capture.botId !== undefined && { botId: capture.botId as Id<"bots"> }),
                ...(capture.projectId !== undefined && { projectId: capture.projectId as Id<"projects"> }),
                promptMessageId: capture.promptMessageId as Id<"messages">,
                threadId: capture.threadId as Id<"threads">,
            }),
        );
    }

    const replyText = savedMessages
        .filter((m) => !m.tool && m.message?.role === "assistant")
        // A streamed step saves its reply as parts; only the text parts are the reply, never reasoning or a tool's output.
        .map((m) => assistantText(m.message?.content))
        .filter(Boolean)
        .join("\n");

    if (replyText.length === 0) {
        return await Promise.allSettled(scheduled);
    }

    // Each steer as extraction reads it: one sent on another day than the prompt carries that day (`labelSentDays`).
    const steeredTexts = labelSentDays(
        steered.map((part) => part.text),
        steered.map((part) => part.sentAt),
        args.promptAt ?? args.timingStart,
        args.timeZone,
    );

    scheduled.push(
        scheduleMemory(internal.memory.extract.extractMemories, {
            ...(args.botId && { botId: args.botId }),
            assistantResponse: replyText.slice(0, 4000),
            // When it was said, not when the reply ended or the job runs: a reply or a pause can cross midnight.
            messageAt: args.promptAt ?? args.timingStart ?? Date.now(),
            ...(args.organizationId && { organizationId: args.organizationId }),
            ...(args.policyUserId && { policyUserId: args.policyUserId }),
            ...(runSessionOrganizationUnknown(ctx) && { sessionOrganizationUnknown: true }),
            ...(args.promptAt !== undefined && { promptAt: args.promptAt }),
            ...(args.promptMessageId && { promptMessageId: args.promptMessageId }),
            // Extraction reads only the start of the prompt, so a quote comes from there; the cap keeps a long prompt from doubling the job's payload.
            ...(args.quotablePrompt !== undefined && { quotablePrompt: args.quotablePrompt.slice(0, 2 * EXTRACTION_USER_MESSAGE_CHARS) }),
            threadId: threadId as Id<"threads">,
            // The timezone the message was sent in, UTC when none is set: a change before the job runs does not move its dates.
            timeZone: resolveTimeZone(args.timeZone),
            userId,
            // A steer can carry the very fact worth keeping ("actually, I'm vegetarian"); `steeredFrom` keeps it whole when a long prompt is cut.
            userMessage: [...(prompt ? [prompt] : []), ...steeredTexts].join("\n\n"),
            ...(steered.length > 0 && {
                steeredAt: Math.max(...steered.map((part) => part.sentAt)),
                steeredFrom: prompt.length > 0 ? prompt.length + 2 : 0,
                steers: steerOffsets(prompt, steered, steeredTexts),
            }),
        }),
    );

    return await Promise.allSettled(scheduled);
};

/**
 * The streamText arguments every run shares: provider-keyed reasoning options
 * and, for auto-continue, context compression between steps. Callers add their
 * own prompt / system fields on top.
 */
export const buildRunStreamArgs = (options: {
    backupModelIds?: ReadonlyArray<string>;
    /** Whether the calls carry tools: a backup that cannot call them is skipped for such a call, so it does not size the prompt. */
    hasTools?: boolean;
    model: string;
    reasoningEffort: number | undefined;
    shouldAutoContinue?: boolean;
}): Record<string, unknown> => {
    const { backupModelIds = [], hasTools, model, reasoningEffort } = options;
    const modelDefinition = MODEL_LOOKUP.get(model);
    const supportsReasoningEffort =
        modelDefinition?.filterCapabilities?.includes("effort_control") || modelDefinition?.filterCapabilities?.includes("reasoning");

    // Provider-keyed, because that is what the AI SDK and the gateway's
    // `filterProviderOptions` index. See `reasoning-options.ts` for the three
    // separate reasons the previous flat bag never reached a provider.
    const providerOptions = buildReasoningProviderOptions(
        effortForRun(model, reasoningEffort),
        modelDefinition?.provider?.replace(INTERNAL_PREFIX_RE, "") || "",
        supportsReasoningEffort,
    );

    // `enabledFeatures` is not a provider option and never was: no provider
    // allowlists it, so nesting it under one would only get it stripped.
    const streamTextArgs: Record<string, unknown> = providerOptions && Object.keys(providerOptions).length > 0 ? { providerOptions } : {};

    // Every run compresses between steps, not only auto-continue ones: a 5-step
    // run's tool results pile up after the one-shot check in `applyLateCompression`.
    // `shouldAutoContinue` no longer changes this; it stays in the type so callers
    // need no edit.
    const backups = backupModelIds.map((id) => {
        const definition = MODEL_LOOKUP.get(id);

        return { id, traits: definition ? backupCapabilities(definition) : undefined };
    });

    streamTextArgs.prepareStep = ({ messages }: { messages: unknown[] }) => {
        // Sized for every backup that could take the call (same rule as the wrapper's switch): a run that lands on any of them must fit.
        const sizedFor = backups.filter(({ traits }) => !traits || backupCanServe(traits, { hasTools: hasTools === true, messages })).map(({ id }) => id);
        const compressed = compressContextMessages(messages as never, getFallbackContextWindow(model, sizedFor));

        return compressed === messages ? undefined : { messages: compressed };
    };

    return streamTextArgs;
};

/** Whether a finished run mines its prompt for memory: never a locked chat, a goal round or a guest's note (not the owner's words). */
export const mayExtractMemory = (
    memoryEnabled: boolean,
    thread: Parameters<typeof isThreadLocked>[0] | null,
    prompt: { agentName?: string; message?: unknown } | null | undefined,
): boolean =>
    memoryEnabled &&
    thread !== null &&
    !isThreadLocked(thread) &&
    !messageCarriesGuestText(prompt?.message as Parameters<typeof messageCarriesGuestText>[0]) &&
    prompt?.agentName !== GOAL_CONTINUATION_AGENT;

/**
 * What a run that may pause carries in its approval snapshot: that it was mined for memory, and for
 * which bot. The run extracts its own prompt and steers at the pause (`afterRun`), so an approval that
 * never completes loses nothing; the continuation extracts only the messages steered into it.
 * Nothing when the run is not mined.
 */
export const memoryToCarry = (run: { botId?: string; extractMemory: boolean; prompt: string }): ToolRunConfig["memory"] =>
    run.extractMemory && run.prompt ? { ...(run.botId && { botId: run.botId }) } : undefined;

/**
 * What a run says about teammates on its own stream row, before its model call: `latched` when it starts latched, `open`
 * when it is the owner's own turn and holds itself to the owner once it takes a message (`teammate-steering.ts`). A
 * failure is logged: the run's own latch does not rest on the row, and a run not declared open is offered nothing.
 */
export const declareRunTeammateState = async (
    ctx: Pick<ActionCtx, "runMutation">,
    run: { latched: boolean; open: boolean; runEpoch: number; streamId: string },
): Promise<void> => {
    if (!run.latched && !run.open) {
        return;
    }

    try {
        await ctx.runMutation(internal.chat.teammate_steering.declareTeammateState, {
            latched: run.latched,
            open: run.open,
            runEpoch: run.runEpoch,
            streamId: run.streamId as Id<"persistentStreams">,
        });
    } catch (error) {
        streamLogger.warn("[AgentRun] Could not declare the run's teammate state:", error);
    }
};

/**
 * Steering for one interactive run (`chat/steering.ts`). `takeSteer` is the
 * agent's step-boundary hook; `steeredBefore` tells the stream pipe that a
 * message was delivered before the step now starting, so it writes the
 * `restart` marker (`persist-stream.ts`) once per delivery. Deliveries made
 * before the pipe reached their step are counted: each call answers one.
 *
 * A failed delivery is logged and the run carries on: its steers stay queued,
 * and the client sends them after the reply as ordinary messages.
 */
export const createRunSteering = (
    ctx: Partial<Pick<ActionCtx, "runQuery">> & Pick<ActionCtx, "runMutation">,
    // `latch`: the run's own, told to each delivery, so what is steered into a latched reply is marked even where the
    // stream row does not say. `takesTeammates`: only such a run is offered a teammate's message, under its `runEpoch`.
    run: { latch?: RunLatch; runEpoch?: number; streamId: string; takesTeammates?: boolean; threadId: string; userId: string },
): { delivered: () => boolean; steered: () => SteeredText[]; steeredBefore: () => boolean; takeSteer: TakeSteer } => {
    let restartsDue = 0;
    let deliveries = 0;
    const steered: SteeredText[] = [];
    const { latch, takesTeammates } = run;

    return {
        /** Whether any steer reached the reply, a teammate's included, which `steered` leaves out. */
        delivered: () => deliveries > 0,
        steered: () => [...steered],
        steeredBefore: () => {
            const due = restartsDue > 0;

            if (due) {
                restartsDue -= 1;
            }

            return due;
        },
        takeSteer: async ({ pendingMessageId }) => {
            try {
                const delivered = await ctx.runMutation(internal.chat.steering.deliverSteers, {
                    pendingMessageId,
                    streamId: run.streamId as Id<"persistentStreams">,
                    ...(latch?.teammate && { latched: true }),
                    ...(takesTeammates && { teammate: { runEpoch: run.runEpoch ?? 0 } }),
                    threadId: run.threadId as Id<"threads">,
                    userId: run.userId,
                });

                if (delivered) {
                    restartsDue += 1;
                    deliveries += 1;

                    if (latch && delivered.teammate === true) {
                        latch.teammate = true;
                    } else {
                        // One entry per steer the delivery joined, each with when the user sent it and the row it was saved in.
                        // A teammate's message, or one steered in after it, is left out: nothing of such a reply is mined.
                        steered.push(
                            ...delivered.parts.map((part) => {
                                return { ...part, messageId: delivered.messageId };
                            }),
                        );
                    }
                }

                return delivered;
            } catch (error) {
                streamLogger.warn("[AgentRun] Steer delivery failed:", error);

                // The delivery may have committed with only its answer lost: the stream says, and unreadable counts as taken.
                if (takesTeammates && latch && !latch.teammate) {
                    try {
                        latch.teammate =
                            (await ctx.runQuery?.(internal.chat.teammate_steering.isStreamLatched, { streamId: run.streamId as Id<"persistentStreams"> })) !==
                            false;
                    } catch {
                        latch.teammate = true;
                    }
                }

                return null;
            }
        },
    };
};

/**
 * Whether the person lets a run of theirs resume after its worker dies (`userSettings.resumeInterruptedRuns`, absent = on),
 * under the policy of the run's organization (`organizationId`; none for a personal run).
 * Read ON THEIR OWN shard: a collaborator's prompt on a shared thread runs on the thread owner's, which holds no
 * `userSettings` row for them. A failed read leaves it OFF: the run is then not resumed, which costs a convenience, where
 * resuming a run the person opted out of would not.
 */
export const readResumeInterruptedRuns = async (userId: string, organizationId?: string | null, ownerId?: string): Promise<boolean> =>
    await callOnShard(
        internal.auth.functions.getUserPreferencesQuery,
        { ...(organizationId && { organizationId }), ...(ownerId && { policyUserId: ownerId }), userId },
        { shardKey: userId },
    )
        .then((prefs) => prefs.resumeInterruptedRuns !== false)
        .catch(() => false);

/**
 * The person's usage-limit settings (`usage-limit-settings.ts`), read on their own shard as `readResumeInterruptedRuns` is.
 * A failed read is the default (resume on, no snooze), as an absent setting is.
 */
export const readUsageLimitPreferences = async (userId: string): Promise<UsageLimitPreferences> =>
    await callOnShard(internal.auth.functions.getUserPreferencesQuery, { userId }, { shardKey: userId })
        .then(usageLimitPreferencesOf)
        .catch(() => DEFAULT_USAGE_LIMIT_PREFERENCES);

/** What `stampSavedToolCalls` needs of a run: its labels and auto-approvals, and the rows it saved. */
export interface SavedToolCallStamp {
    autoApprovals?: AutoApprovals;
    mcpLabels: McpToolLabels;
    /** The run that stamps (`run-epoch.ts`): a stamp from one a newer run replaced is refused. */
    run?: { epoch: number; streamId: Id<"persistentStreams"> };
    savedMessages: ReadonlyArray<{ _id: string; message?: { content?: unknown; role?: string } }> | undefined;
    userId: string;
}

/**
 * Stamps the run's saved MCP tool calls with their real names and the record of each call the quick check let run
 * unasked (`labelMcpToolCalls`). Idempotent: a call that is already stamped is left alone, so every end of a run may
 * call it.
 */
export const stampSavedToolCalls = async (ctx: Pick<ActionCtx, "runMutation">, stamp: SavedToolCallStamp): Promise<void> => {
    const { autoApprovals = {}, mcpLabels, run, savedMessages, userId } = stamp;
    const labelledIds = (savedMessages ?? []).flatMap((m) => (labelMcpToolCalls(m.message?.content, mcpLabels, autoApprovals) ? [m._id] : []));

    if (labelledIds.length > 0) {
        await ctx.runMutation(internal.chat.mcp_tool_labels.labelToolCalls, {
            autoApprovals,
            labels: mcpLabels,
            messageIds: labelledIds,
            ...(run && { run }),
            userId,
        });
    }
};

/** Stamps like `stampSavedToolCalls` for a run that is ending anyway (a stop or a failure): a failed stamp is logged and never masks how the run ended. */
const stampSavedToolCallsQuietly = async (ctx: Pick<ActionCtx, "runMutation">, stamp: SavedToolCallStamp): Promise<void> => {
    try {
        await stampSavedToolCalls(ctx, stamp);
    } catch (error) {
        streamLogger.warn("[AgentRun] Could not stamp the saved tool calls:", error);
    }
};

/**
 * The end of a streamed run, in order: MCP tool calls are labelled with their
 * real server and tool (`lib/mcp-tool-labels.ts`), a run that paused on `ask`
 * tools records a snapshot of itself per approval BEFORE the stream closes
 * (without it `respondToToolApproval` fails closed), then the remaining text is
 * flushed and the stream marked done.
 *
 * `keepOpenUnlessPaused` is for a group-chat turn with more speakers to come:
 * the text is flushed but the stream stays open — unless this speaker paused
 * for an approval, which ends the turn. Returns whether it paused.
 */
export const finishRun = async (
    ctx: Pick<ActionCtx, "runMutation">,
    args: {
        /** Calls the quick check let run unasked (`BuildAgentToolsResult.autoApprovals`), stamped onto the saved calls. */
        autoApprovals?: AutoApprovals;
        /** Calls the run paused as a connector sign-in request (`BuildAgentToolsResult.connectorSignInCalls`), recorded with their approval rows. */
        connectorSignInCalls?: ConnectorSignInCalls;
        keepOpenUnlessPaused?: boolean;
        mcpLabels: McpToolLabels;
        /**
         * Set when the run has no step left to answer a request with: one saved anyway is not recorded as a pause, and the
         * run ends. The last step offers no tool that asks (`withoutAskToolsOnLastStep`), so this is a backstop.
         */
        noStepLeft?: boolean;
        pending: { reasoning: string; text: string };
        /** The run's epoch (`run-epoch.ts`): a run a newer one replaced finishes nothing and gets `RUN_REPLACED`. */
        runEpoch?: number;
        savedMessages: ReadonlyArray<{ _id: string; message?: { content?: unknown; role?: string } }> | undefined;
        snapshot: ToolRunConfig;
        streamId: string;
        /** A sub-agent continuation's resume (`continuingRun`): a further pause moves the run to `awaiting` bound to it. */
        subAgentResumedWith?: number;
        threadId: string;
        /** Text written since the run's last finished step: with `pending`, what a stop leaves owed to the reply. */
        unsaved?: StreamText;
        userId: string;
    },
): Promise<{ awaitingInput: AwaitingInput | undefined; paused: boolean; subAgentWaits?: boolean }> => {
    const {
        autoApprovals = {},
        connectorSignInCalls,
        keepOpenUnlessPaused,
        mcpLabels,
        noStepLeft = false,
        pending,
        runEpoch,
        savedMessages,
        snapshot,
        streamId,
        subAgentResumedWith,
        threadId,
        unsaved = { reasoning: "", text: "" },
        userId,
    } = args;

    // A run a newer one replaced does none of this: each write below checks the epoch in its own mutation.
    const run = runEpoch === undefined ? undefined : { epoch: runEpoch, streamId: streamId as Id<"persistentStreams"> };

    await stampSavedToolCalls(ctx, { autoApprovals, mcpLabels, run, savedMessages, userId });

    // Each row the run saved is stamped with whether the run ran on the device, now: the suggestion job reads that stamp (`stampRunLocality`).
    // Best effort, as the tool-call stamp is: a row left unstamped falls back to its endpoint's current type, and the reply is kept.
    if (savedMessages?.length) {
        try {
            await ctx.runMutation(internal.agent.followup_suggestions.stampRunLocality, {
                messageIds: savedMessages.map((m) => m._id),
                model: snapshot.model,
                userId,
            });
        } catch (error) {
            streamLogger.warn("[AgentRun] Could not stamp the run's locality:", error);
        }
    }

    // With no step left to answer it, a request is not a pause: nothing could resume the run past it.
    const approvalIds = noStepLeft ? [] : collectApprovalRequestIds(savedMessages);
    const askUserApprovalIds = noStepLeft ? [] : collectAskUserApprovalIds(savedMessages, ASK_USER_TOOL_NAME);
    // A sub-agent's further pause: whether its run waits again, decided where the requests are recorded, before any notification.
    let subAgentWaits: boolean | undefined;

    if (approvalIds.length > 0) {
        const secretApprovalIds = collectAskUserApprovalIds(savedMessages, REQUEST_SECRET_TOOL_NAME);
        const { connectorSignIns, serverSignIns } = collectConnectorSignIns(savedMessages, connectorSignInCalls);
        const questionPreviews = collectQuestionPreviews(savedMessages, ASK_USER_TOOL_NAME);

        const recorded = await ctx.runMutation(internal.chat.tool_permissions.recordPendingToolApprovals, {
            approvalIds,
            ...(askUserApprovalIds.length > 0 && { askUserApprovalIds }),
            config: snapshot,
            ...(connectorSignIns.length > 0 && { connectorSignIns }),
            ...(questionPreviews.length > 0 && { questionPreviews }),
            ...(serverSignIns.length > 0 && { serverSignIns }),
            ...(run && { run }),
            streamId: streamId as Id<"persistentStreams">,
            ...(secretApprovalIds.length > 0 && { secretApprovalIds }),
            ...(subAgentResumedWith !== undefined && { subAgentResumedWith }),
            threadId,
            userId,
        });

        if (snapshot.subAgentRunId !== undefined) {
            subAgentWaits = recorded;
        }
    }

    const paused = approvalIds.length > 0;

    try {
        await ctx.runMutation(internal.chat.streaming.persistent.library.addChunk, {
            final: paused || keepOpenUnlessPaused !== true,
            // A run that ends here (not paused, not a group turn going on) is recorded in the Events log by the chunk that ends it.
            ...(!paused && keepOpenUnlessPaused !== true && { runEnd: "succeeded" as const }),
            reasoning: pending.reasoning || undefined,
            ...(runEpoch !== undefined && { runEpoch }),
            streamId: streamId as Id<"persistentStreams">,
            text: pending.text,
        });
    } catch (error) {
        // A stop can end the stream between the pipe and this write: what was owed is then the unsaved text plus `pending`.
        throw asRefusedWrite(error, { reasoning: unsaved.reasoning + pending.reasoning, text: unsaved.text + pending.text });
    }

    // A pause keeps the references (a consumer set to ask resumes the run); only a final end drops them. A group turn that
    // goes on with the next speaker (`keepOpenUnlessPaused`) is not over either.
    if (!paused && keepOpenUnlessPaused !== true) {
        await discardRunSecrets(ctx, { streamId, threadId });
    }

    // A question when every pending call waits on the person's own input (askUser, or a secret card); any other tool
    // in the set is an approval.
    let awaitingInput: AwaitingInput | undefined;

    if (paused) {
        const secretPending = collectAskUserApprovalIds(savedMessages, REQUEST_SECRET_TOOL_NAME).length;

        awaitingInput = askUserApprovalIds.length + secretPending === approvalIds.length ? "question" : "approval";
    }

    return { awaitingInput, paused, ...(subAgentWaits !== undefined && { subAgentWaits }) };
};

/**
 * A sidebar stop refused one of this run's chunk writes. The text the reply still owes is saved first
 * (`finishStoppedReply`), and only then is the model call aborted: the agent marks its pending row failed on
 * abort, which would undo the save. The aborted result is then drained, so a step the agent was saving when the
 * stop landed is written before this returns. A save that is rejected still aborts and drains before its error is rethrown. Any other error, and a refusal that was not a stop, is rethrown as it was.
 *
 * Returns the ids of the rows this saved (none when no text was owed).
 */
export const endStoppedRun = async (
    ctx: Pick<ActionCtx, "runMutation" | "runQuery">,
    error: unknown,
    args: {
        agentName?: string;
        /** A continuation's reply takes its own order (`order`) and branches from the tool result (`promptMessageId`). */
        continuation: boolean;
        order: number | undefined;
        promptMessageId: string | undefined;
        result: { consumeStream: () => PromiseLike<unknown>; savedMessages?: SavedToolCallStamp["savedMessages"] };
        /** Stamps the run's auto-approved calls (and labels) onto the rows saved before the stop, once the aborted result is drained. */
        stamp?: Omit<SavedToolCallStamp, "savedMessages">;
        stop: AbortController;
        streamId: string;
        threadId: string;
        /** The person whose run this is: in a shared thread the owed text is stored masked with their terms. */
        userId: string;
    },
): Promise<string[]> => {
    if (!isStreamWriteRefused(error)) {
        throw error;
    }

    // The metadata is set on every streamText result; without it the reply has no place to be saved.
    if (args.order === undefined || args.promptMessageId === undefined) {
        throw originalWriteError(error);
    }

    // What the run wrote is its author's text with the terms restored; in a shared thread the owed text is stored masked.
    const shared = await sharedBatchMaskFor(ctx, args.threadId as Id<"threads">, args.userId);
    const maskText = (text: string) => (shared ? shared.mask.mask(text) : text);

    const stopped = await ctx
        .runMutation(internal.chat.streaming.persistent.library.finishStoppedReply, {
            ...(args.agentName !== undefined && { agentName: args.agentName }),
            continuation: args.continuation,
            ...(shared && { maskOwner: shared.owner }),
            order: args.order,
            pendingReasoning: maskText(error.pending.reasoning),
            pendingText: maskText(error.pending.text),
            promptMessageId: args.promptMessageId,
            streamId: args.streamId as Id<"persistentStreams">,
        })
        .catch(async (saveError: unknown) => {
            // The save was rejected (an owed text past the stored-document limit): the run is over all the same, so the model call must not keep going.
            args.stop.abort();
            await args.result.consumeStream();

            throw saveError;
        });

    if (!stopped.stopped) {
        throw originalWriteError(error);
    }

    args.stop.abort();
    // Errors are reported on the result, not thrown; the abort ends the stream, so this returns once the save is done.
    await args.result.consumeStream();
    await discardRunSecrets(ctx, { streamId: args.streamId, threadId: args.threadId });

    if (args.stamp) {
        await stampSavedToolCallsQuietly(ctx, { ...args.stamp, savedMessages: args.result.savedMessages });
    }

    return stopped.messageId === undefined ? [] : [stopped.messageId];
};

/**
 * The system prompt a paused run saved, as its continuation sends it: without the memory block when the chat is no longer
 * `userId`'s alone (shared during the pause; `memoryAllowedInChat`, which a failed check fails closed), as saved otherwise.
 * A prompt with no block is sent as saved, without a check.
 */
const replayedInstructions = async (saved: string, replayReadable: () => Promise<ReplayReadable>): Promise<string> => {
    const withoutMemory = withoutMemoryContext(saved);

    if (withoutMemory === saved) {
        return saved;
    }

    const readable = await replayReadable();

    if (readable.memory) {
        return saved;
    }

    streamLogger.info("[AgentRun] The chat is no longer the owner's alone, or memory is off: the resumed run's prompt goes without its memory block");

    return withoutMemory;
};

/**
 * What a resumed run's first step may send again of what its owner's chat holds: `chat`, the chat is still theirs alone
 * (`memoryAllowedInChat`), and `memory`, that and memory is on (`memoryOn`). Memory may have been locked off, or the switch turned
 * off, while the run waited; the chat may have been shared. Asked once, the first time something needs it: the saved prompt's
 * block and the saved history share the answer, and each later step goes on `recheckMemoryEachStep`'s own.
 */
const replayReadableOnResume = (
    ctx: Pick<ActionCtx, "runQuery">,
    run: { threadId: string; userId: string },
    memoryOn: Promise<boolean>,
): (() => Promise<ReplayReadable>) => {
    let answer: Promise<ReplayReadable> | undefined;

    return async () => {
        answer ??= Promise.all([memoryAllowedInChat(ctx, run.threadId, run.userId), memoryOn]).then(([chat, on]) => {
            return { chat, memory: chat && on };
        });

        return await answer;
    };
};

/**
 * A paused run's saved prompt, with its team notes block only while it may still be sent: the people the turn is for may read the
 * notes of the project the snapshot names, and every entry in the block still reads the same. Else it goes without the block.
 */
const withTeamNotesRechecked = async (
    ctx: Pick<ActionCtx, "runQuery">,
    saved: string,
    config: Pick<ToolRunConfig, "projectId" | "startedBy">,
    userId: string,
): Promise<string> => {
    const without = withoutTeamNotes(saved);

    if (without === saved) {
        return saved;
    }

    const { projectId, startedBy } = config;
    const current =
        projectId !== undefined && (await teamNotesStillCurrent(ctx, { projectId, prompt: saved, ...(startedBy !== undefined && { startedBy }), userId }));

    return current ? saved : without;
};

/**
 * Resume a run that paused on a tool-approval request: rebuild it from its
 * snapshot, check the approval is still the open one, let the agent execute
 * (or deny) the call and pipe the continuation into the stream.
 *
 * The rebuild uses the same servers and never more than the same tools; the
 * user's CURRENT permissions still apply, so a tool switched off since the
 * pause stays off. The system prompt is the paused run's FINAL one
 * (personalisation, memory, project and custom instructions included), not a
 * re-derived one, without its memory block when the chat is no longer the
 * owner's alone ({@link replayedInstructions}).
 *
 * - `agentName`: the name saved rows carry (a group participant).
 * - `beforeStream`: runs once the approval is confirmed, before any text.
 * - `afterSaved`: the continuation's saved row ids, plus the tool-result row the
 *   agent saved before it (not among `savedMessages`; the first continuation
 *   row names it as its branch parent).
 * - `contextHandler`: replaces the agent's default context.
 * - `keepOpenUnlessPaused`: as for {@link finishRun}.
 * - `steerable`: the continuation takes steered messages (`createRunSteering`).
 *   Interactive one-assistant runs only, never a group participant.
 */
export const resumeApprovedRun = async (
    ctx: ActionCtx,
    args: {
        /** An approved `askUser` call's answer, or a saved `requestSecret`'s reference: the resumed tool returns it as its result. */
        answer?: string;
        /** Files an `askUser` answer carries, read as the owner for this one call (`lib/ask-user-files.ts`). */
        answerFileIds?: string[];
        /** The answers to a multi-question `askUser` call, one per question: the resumed tool returns them as its result. */
        answers?: AskUserQuestionAnswer[];
        approvalId: string;
        approved: boolean;
        config: ToolRunConfig;
        /** Passed to a denied call instead of the default denial reason. */
        denyReason?: string;
        streamId: string;
        threadId: string;
        userId: string;
    },
    options: {
        /**
         * The caller passed the stream gate for this run (`streamRunThread`), so the knowledge tool may
         * search the chat's own files. Only a continuation that passed the gate may set it.
         */
        admittedRun?: boolean;
        afterSaved?: (saved: { messageIds: string[]; toolResultId: string | undefined }) => Promise<void>;
        agentName?: string;
        beforeStream?: () => Promise<void>;
        contextHandler?: ContextHandler;
        keepOpenUnlessPaused?: boolean;
        steerable?: boolean;
        /** A sub-agent child's resume (`continuingRun`): a further pause waits bound to it ({@link finishRun}). */
        subAgentResumedWith?: number;
    } = {},
): Promise<{
    awaitingInput?: AwaitingInput;
    lastMessageId: string | undefined;
    /** The repeated-call loop the run ended on, when its guard ended it (its reply is finished and its notice written). */
    looped?: LoopFinding;
    messageIds?: string[];
    paused: boolean;
    /** Whether the continuation saved an assistant row, not only tool results: what a finished reply after an approval is judged by. */
    savedReply?: boolean;
    stopped: boolean;
    /** A sub-agent child that paused again: whether its run now waits (false: it was refused or ended, its requests closed). */
    subAgentWaits?: boolean;
}> => {
    const { answer, answerFileIds, answers, approvalId, approved, config, denyReason, streamId, threadId, userId } = args;
    const runOrganizationId = config.organizationId ?? config.group?.organizationId ?? null;
    // The rules this continuation runs under, the organization's model list included: its space is the thread's, else the run's.
    const policySpace = await threadPolicySpace(ctx, threadId, runOrganizationId);
    const modelFilterRules = await loadModelFilterRules(ctx, userId, policySpace);
    const { customProvider, leanTools } = await resolveRunModel(ctx, config.model, userId, modelFilterRules);
    // A sub-agent child is not interactive: no person is in its chat, so it resumes with the refusals its paused run had
    // (its workers and device calls) and keeps its `ask` tools, which the approval being answered needs.
    const subAgentChild = config.subAgentRunId !== undefined;

    // A sub-agent child is refused for an owner who left its organization when it starts (`runHeadlessAgent`). Answering its
    // pending approval must not get it past that: it is refused the same way, before any tool is rebuilt or the call runs.
    if (
        subAgentChild &&
        runOrganizationId &&
        !(await ctx.runQuery(internal.auth.organization_policy.isOrganizationMemberQuery, { organizationId: runOrganizationId, userId }))
    ) {
        throw new AgentRunError("left-organization", LEFT_ORGANIZATION_MESSAGE);
    }

    // Where the paused run found its bot (a headless one keeps it, as its thread may not name the bot), else this thread's.
    // A named bot must still be the owner's (`readRunToolSelection`), so one deleted or handed on meanwhile leaves no tools.
    const storedLookup = config.botLookup ?? { threadId };
    const botLookup = { ...storedLookup, ...(storedLookup.botId !== undefined && { ownerId: userId }) };

    // A sub-agent child is rebuilt under its chain's bot's mode, as it ran (`runHeadlessAgent`); a failed read fails closed.
    const childBotMode = subAgentChild
        ? await ctx.runQuery(internal.bots.functions.getBotPermissionModeForRun, { ...storedLookup, userId }).catch((error: unknown) => {
              console.warn("[agent-run] bot permission mode unavailable, using supervised", error);

              return "supervised" as const;
          })
        : null;

    // And at least as strictly as the chat that started it, as that chat is now: the child's own thread leads there.
    const leadMode = subAgentChild ? await readLeadMode(ctx, { organizationId: runOrganizationId, threadId, userId }) : null;
    const childMode = leadMode ?? childBotMode;

    // A paused run that offered `instruction_read` offers it again, over the `auto` files of the project it listed them from
    // (`config.projectId`), read anew: never the project the thread was moved to meanwhile. A file removed since, or a
    // project no longer reachable, is answered as not found, never an unknown tool. Built with the other tools, so the
    // permissions that apply now still remove it.
    const resumeInstructions = config.toolNames.includes(INSTRUCTION_READ_TOOL)
        ? readProjectInstructions(ctx, config.projectId, { threadId, userId })
        : undefined;

    // A run whose tools are all removed never awaits it; a failed read still fails a run that does.
    resumeInstructions?.catch(() => undefined);

    // Set by the run that paused, or by a teammate's message this one takes (`run-latch.ts`): read by the tools at every call.
    const latch: RunLatch = { teammate: config.teammateSteered === true };
    const resumePreferences = readRunPreferences(ctx, { organizationId: runOrganizationId, sender: config.startedBy, threadId, userId });
    // Likewise for `procedure_read`: offered again over the learned procedures listed anew in the scopes the paused run recorded.
    const resumeProcedures =
        config.toolNames.includes(PROCEDURE_READ_TOOL) && config.procedureScopes
            ? readResumeProcedures(ctx, config.procedureScopes, threadId, userId, resumePreferences)
            : undefined;
    // Whether memory is on as the policy and the person's own switch now leave it, for the person who started the turn AND the owner
    // whose chat it is: either one that cannot be read is off.
    const memoryOn = resumePreferences.then((prefs) => memoryOnForOwnerChat(prefs)).catch(() => false);
    const replayReadable = replayReadableOnResume(ctx, { threadId, userId }, memoryOn);
    const [toolResult, userProviderKeys, preferences, instructions] = await Promise.all([
        buildAgentTools(ctx, {
            ...(options.admittedRun && { admittedRun: true }),
            autoMediaEnrichment: config.autoMediaEnrichment,
            botLookup,
            // The paused child's chain: a task's project narrows its servers as before the pause.
            ...(subAgentChild && config.chainSource !== undefined && { chainSource: config.chainSource, chainTaskRunId: config.chainTaskRunId }),
            // A person just answered in the chat; a sub-agent child is still rebuilt headless below.
            deviceThreadId: threadId,
            // An admin's answer to the approval marks the continuation too (`tool-approval-claim.ts`).
            impersonated: config.impersonated,
            ...(resumeInstructions && { instructions: resumeInstructions }),
            ...(resumeProcedures && { procedures: resumeProcedures }),
            ...(subAgentChild && {
                headless: true,
                headlessCanAsk: true,
                // Read from the snapshot, as the first run read it from its claim: an answer never widens what the child had.
                ...(chainMayAskQuestions(config.chainSource, config.dispatchOrigin) && { headlessMayQuestion: true }),
                ...(config.headlessApproved && leadMode === null && { headlessApproved: config.headlessApproved }),
                ...(childMode && { unattendedMode: childMode }),
            }),
            // As the paused run: what it had found is in its messages, and stays offered.
            ...(leanTools && { lean: true }),
            mcpProgress: toolProgressSink(ctx, streamId),
            model: config.model,
            // The person's own chat answering, not a group speaker or a sub-agent child.
            ...(config.group === undefined && !subAgentChild && { pauseForConnectorSignIn: true }),
            // The paused run's organization, for a thread that has no stored one (see BuildAgentToolsOptions.organizationId).
            // A group speaker's snapshot keeps it under `group`.
            organizationId: runOrganizationId,
            origin: config.dispatchOrigin,
            // The run resumes as the owner; the mode is the one the person who started the turn gets (none named: nobody's `full`).
            permissionModeUserId: config.startedBy ?? "",
            searchMode: config.searchMode as SearchMode,
            snapshot: { mcpServerNames: config.mcpServerNames, toolNames: config.toolNames },
            threadId,
            // The paused run's prompt is reused as it was; a snapshot that does not say counts as carrying such context.
            untrustedContext: config.untrustedContext ?? true,
            userId,
        }),
        loadUserProviderKeys(ctx, userId),
        resumePreferences,
        config.instructions === undefined
            ? undefined
            : withTeamNotesRechecked(ctx, config.instructions, config, userId).then((checked) => replayedInstructions(checked, replayReadable)),
    ]);

    // Set once the continuation has a result: a run that fails after it still leaves the record of its auto-approved calls.
    let started: { savedMessages?: SavedToolCallStamp["savedMessages"] } | undefined;
    const reportEnd = (outcome: RunEnding): void => {
        reportContinuationEnd(ctx, { config, organizationId: policySpace.organizationId, outcome, rows: started?.savedMessages ?? [], userId });
    };

    // A tool that only delivers the answer just given: the model is not offered it, as the run's permissions do not offer it.
    let answeredOnly: string | undefined;

    // The answered files the model reads, on every step of the continuation (`answerFilesMessage`); never saved.
    let answerFiles: ReturnType<typeof answerFilesMessage>;

    try {
        // Checked against our own state rather than inferred from the agent
        // library's error text: the request must still be the open one on the
        // latest turn, and an approved tool must still be in the rebuilt set.
        const pending = await ctx.runQuery(internal.chat.tool_permissions.getPendingToolApproval, { approvalId, threadId, userId });

        if (!pending) {
            throw new AgentRunError("stale-approval", "Approval is no longer pending on the latest turn");
        }

        // The approval was given for the MCP tool as the paused run offered it. One that changed or went away since is not
        // run under it: the call is answered as denied with the reason, so the model can call the tool again, which asks again.
        // Nor is one whose name now stands for another server's tool (`mcpToolOriginDrift`), fingerprinted or not.
        const offered = pending.toolName !== null && Object.hasOwn(toolResult.tools, pending.toolName);
        const fingerprintDrift =
            approved && pending.toolName !== null
                ? mcpToolDrift(config.mcpToolFingerprints, toolResult.mcpToolFingerprints, pending.toolName, offered)
                : "unchanged";
        const drift =
            fingerprintDrift === "unchanged" && approved && pending.toolName !== null
                ? mcpToolOriginDrift(config.mcpToolOrigins, toolResult.mcpToolOrigins, pending.toolName, offered)
                : fingerprintDrift;
        let runApproved = approved && drift === "unchanged";
        let runDenyReason = drift === "unchanged" ? denyReason : mcpToolDriftReason(drift);

        if (drift !== "unchanged") {
            streamLogger.warn(`[ToolApproval] Approved MCP tool ${pending.toolName} is ${drift} since the pause; the call is not run`);
        }

        // Any other tool that left the rebuilt set after the pause (its organization's cap, or the member's own setting) is
        // denied, not refused: the approval is already claimed, so a refusal here would leave the request unanswerable. An
        // answered question or secret request is not one: its handler below replaces the tool with one that only returns
        // what the person submitted, so nothing runs that the cap took away.
        if (
            runApproved &&
            pending.toolName !== null &&
            pending.toolName !== ASK_USER_TOOL_NAME &&
            pending.toolName !== REQUEST_SECRET_TOOL_NAME &&
            !Object.hasOwn(toolResult.tools, pending.toolName)
        ) {
            runApproved = false;
            runDenyReason = `Tool ${pending.toolName} is no longer available`;
        }

        // An answered question: the approved call executes a copy of the tool
        // that returns the answer, so the answer is the call's tool result.
        if (runApproved && pending.toolName === ASK_USER_TOOL_NAME) {
            if (answer === undefined && answers === undefined) {
                throw new AgentRunError("stale-approval", "A question can only be resumed with an answer");
            }

            // Loaded here, not at the top: the tool module pulls in the agent client.
            const { createAnsweredAskUserTool } = await import("../tools/ask-user");
            const definition = MODEL_LOOKUP.get(config.model);
            const capabilities = definition ? backupCapabilities(definition) : undefined;
            // Read only what the model can take: a file it cannot read is named in the answer, but costs no bytes or budget.
            const loaded = answerFileIds?.length
                ? await loadAskUserFiles(ctx, { fileIds: answerFileIds, threadId, userId }, (mediaType) => modelReads(capabilities, mediaType))
                : [];
            const readableFiles = filesTheModelReads(loaded, capabilities);

            // The answer is delivered either way (the approved call runs from the agent's own tools), but a question the rebuilt set no
            // longer offers (the member's setting, the organization's cap, the child's allowlist) is not offered to the model again.
            answeredOnly = Object.hasOwn(toolResult.tools, ASK_USER_TOOL_NAME) ? undefined : ASK_USER_TOOL_NAME;
            toolResult.tools[ASK_USER_TOOL_NAME] = createAnsweredAskUserTool(
                answers ?? (answer as string),
                loaded,
                readableFiles,
            ) as (typeof toolResult.tools)[string];
            answerFiles = answerFilesMessage(readableFiles);
        }

        // An answered secret request: the call's result is the stored value's reference, never the value.
        if (runApproved && pending.toolName === REQUEST_SECRET_TOOL_NAME) {
            if (answer === undefined) {
                throw new AgentRunError("stale-approval", "A secret request can only be resumed with a reference");
            }

            const { createAnsweredRequestSecretTool } = await import("../tools/request-secret");

            toolResult.tools[REQUEST_SECRET_TOOL_NAME] = createAnsweredRequestSecretTool(answer) as (typeof toolResult.tools)[string];
        }

        // A sub-agent child's continuation runs only what is left of its run's budget, and none once it is spent: refused
        // here, before the approved call or any model step runs. An interactive continuation gets a full budget, as always.
        const childStepsLeft = subAgentChild ? config.stepsLeft : undefined;
        const maxSteps = childStepsLeft ?? getMaxSteps(config.shouldAutoContinue);

        if (childStepsLeft !== undefined && maxSteps <= 0) {
            throw new AgentRunError("stale-approval", "The run that paused has no steps left of its budget");
        }

        const backupModelIds = await resolveBackupModelIds(ctx, userId, preferences.backupModels, config.model, modelFilterRules);
        const agent = await getAgent(config.model, {
            backupModelIds,
            customProvider,
            gateway: gatewayFetch(ctx),
            maxSteps,
            modelFilterRules,
            threadId,
            tools: toolsUnderLatch(toolResult.tools, latch),
            userId,
            userProviderKeys,
        });

        if (options.agentName !== undefined) {
            agent.options.name = options.agentName;
        }

        // Set on the agent rather than passed per call, so both paths share it.
        if (instructions !== undefined) {
            agent.options.instructions = instructions;
        }

        if (options.contextHandler) {
            agent.options.contextHandler = options.contextHandler;
        }

        setResearchDepth(ctx, config.researchDepth);
        // The snapshot keeps what started the run: a person answering an approval does not make it the lead's.
        setDispatchOrigin(ctx, config.dispatchOrigin ?? "lead");
        // And the chain it belongs to, so what it delegates next still counts toward its task's or trigger's limit.
        setChainSource(ctx, config.chainSource, config.chainTaskRunId);

        if (subAgentChild) {
            setHeadlessRun(ctx);
        }

        // The continuation runs as the owner; who started the turn it resumes is in the snapshot (none for a snapshot that predates it).
        setRunStartedBy(ctx, config.startedBy);
        // And what the saved-login verdict needs of that turn: a snapshot without any of it sets none.
        setRunTurn(ctx, { impersonated: config.impersonated, promptMessageId: config.promptMessageId, systemContext: config.systemContext });
        setRunToolSources(ctx, config.toolPermissionKeys, toolResult.permissionKeys);
        setRunOrganizationId(ctx, config.organizationId ?? config.group?.organizationId);
        setRunReplyKey(ctx, config.replyKey ?? streamId);

        const stopping = new AbortController();
        const streamTextArgs = buildRunStreamArgs({
            backupModelIds,
            hasTools: Object.keys(toolResult.tools).length > 0,
            model: config.model,
            reasoningEffort: config.reasoningEffort,
            shouldAutoContinue: config.shouldAutoContinue,
        });

        streamTextArgs.abortSignal = stopping.signal;
        // The repeated-call guard ends a looping turn here too, not only in the chat runner (`execute.ts`). Its closing line is
        // written below once the continuation has finished, and the caller reads the loop it ended on (`looped`).
        const loopGuard = repeatedCallGuard();

        streamTextArgs.stopWhen = [
            ...stopWhenStopped(ctx, streamId, maxSteps),
            (guardInput: Parameters<RepeatedCallGuard["stop"]>[0]) => loopGuard.stop(guardInput),
        ];

        // A sub-agent child is also stopped from its run (a parent's Stop, `cancelRun`, the reaper), not only from its own
        // stream, as its headless loop is. A failed read is not a stop.
        if (subAgentChild && config.subAgentRunId !== undefined) {
            const { subAgentRunId } = config;

            streamTextArgs.stopWhen = [
                ...(streamTextArgs.stopWhen as unknown[]),
                stopWhenRequested(
                    async () =>
                        await ctx.runQuery(internal.sub_agents.functions.shouldRunStop, { runId: subAgentRunId }).catch((error: unknown) => {
                            streamLogger.warn(`[AgentRun] Sub-agent run ${subAgentRunId}: could not check for a stop request:`, error);

                            return false;
                        }),
                ),
            ];
        }

        if (answerFiles) {
            // Every step of the continuation reads the files, so a tool call inside it does not cost the model the
            // images. The saved history never holds them: this shapes only the model's input.
            const compressStep = streamTextArgs.prepareStep as ((options: unknown) => unknown) | undefined;
            const attached = answerFiles;

            streamTextArgs.prepareStep = async (step: { messages: ReadonlyArray<unknown> }) => {
                // Sized with the files in it: the step's context check counts what the model is sent.
                const sized = withAnswerFiles(step.messages, attached);
                const adjusted = (await compressStep?.({ ...step, messages: sized })) as { messages?: ReadonlyArray<unknown> } | undefined;

                return { ...adjusted, messages: adjusted?.messages ?? sized };
            };
        }

        if (childStepsLeft !== undefined) {
            withoutAskToolsOnLastStep(streamTextArgs, Object.keys(toolResult.tools), toolResult.requiresApproval, maxSteps, toolResult.lastStep);
        }

        if (answeredOnly !== undefined) {
            withoutToolOffered(streamTextArgs, Object.keys(toolResult.tools), answeredOnly);
        }

        // Its first step goes on the check `replayedInstructions` made; each later one checks the chat again.
        // The saved history is replayed too: what a memory tool found goes out again only while the same check passes.
        recheckMemoryEachStep(ctx, streamTextArgs, {
            replay: { firstStep: replayReadable, memoryOn },
            system: instructions,
            threadId,
            toolNames: Object.keys(toolResult.tools),
            userId,
        });

        offerLoadedToolsEachStep(streamTextArgs, Object.keys(toolResult.tools), toolResult.deferred);

        await options.beforeStream?.();

        // A continuation of the owner's own turn takes a teammate's message as its first run did; a latched one says so on its stream.
        const opensToTeammates =
            TEAMMATE_STEERING &&
            options.steerable === true &&
            config.startedBy === userId &&
            config.dispatchOrigin !== "outside_agent" &&
            config.impersonated === false;
        const steering =
            options.steerable === true ? createRunSteering(ctx, { latch, streamId, takesTeammates: opensToTeammates, threadId, userId }) : undefined;

        await declareRunTeammateState(ctx, { latched: latch.teammate, open: opensToTeammates, runEpoch: 0, streamId });
        const runOptions = {
            // A fresh-context run's continuation reads from its own prompt, as the run did.
            ...(config.contextFromOrder !== undefined && { contextOptions: { fromOrder: config.contextFromOrder } }),
            saveStreamDeltas: false,
            ...(steering && { takeSteer: steering.takeSteer }),
        };
        const result = runApproved
            ? await agent.approveToolCall(ctx, { threadId, userId }, { approvalId }, streamTextArgs as never, runOptions)
            : await agent.denyToolCall(
                  ctx,
                  { approvalId, ...(runDenyReason !== undefined && { reason: runDenyReason }), threadId },
                  streamTextArgs as never,
                  runOptions,
              );

        started = result;

        // The interactive path (`steerable`) does the bookkeeping of an ordinary run (`afterRun`): usage of each reply it
        // saved (a steered continuation saves a second one), timing and memory extraction of the messages steered into
        // this continuation (the run that paused extracted its own prompt and steers). A group participant's reply is keyed to
        // its speaker by the group run. The snapshot carries no skill, so a reply counts as the plain assistant's; the day
        // is the user's own, read from their settings.
        const timingStart = Date.now();
        let firstTokenTime: number | undefined;
        const recordRun = async (extractMemory: boolean): Promise<void> => {
            if (options.steerable !== true) {
                return;
            }

            const savedMessages = result.savedMessages ?? [];
            const prefs = await readRunPreferences(ctx, { organizationId: runOrganizationId, sender: config.startedBy, threadId, userId });

            // The run that paused extracted its own prompt and steers; this one extracts the steers it took.
            const steered = steering?.steered() ?? [];

            await afterRun(ctx, {
                ...(config.memory?.botId && { botId: config.memory.botId }),
                extractMemory: extractMemory && !latch.teammate && config.memory !== undefined && memoryOnForOwnerChat(prefs),
                firstTokenTime,
                organizationId: runOrganizationId,
                // No prompt here: the steers are what this run took. `quotablePrompt: ""` (not unset) lets a quote come from
                // them: `factEvidence` reads a steer's text only once the turn names a quotable prompt. The first steer's
                // send time stands for the prompt's, so relative dates in each steer still read against its own day:
                // the first is never labelled, a later one sent on another day is (`labelSentDays`).
                prompt: "",
                ...(steered[0] && { promptAt: steered[0].sentAt }),
                quotablePrompt: "",
                savedMessages,
                steered,
                summarizeThread: prefs.threadSummariesEnabled,
                threadId,
                ...(prefs.timezone && { timeZone: prefs.timezone }),
                timingStart,
                userId,
            });
        };

        // A stop during this continuation ends it here, after its owed text is saved (`endStoppedRun`).
        // After a steer the reply continues below the steered message; `finishStoppedReply` reads that off the stream.
        const stoppedAt = async (error: unknown) => {
            await endStoppedRun(ctx, error, {
                agentName: options.agentName,
                continuation: true,
                order: result.order,
                promptMessageId: result.promptMessageId,
                result,
                stamp: { autoApprovals: toolResult.autoApprovals, mcpLabels: toolResult.mcpLabels, userId },
                stop: stopping,
                streamId,
                threadId,
                userId,
            });

            // The steps that finished before the stop are a reply like any other on the usage page; nothing is mined for memory.
            await recordRun(false);
            reportEnd("stopped");

            return { lastMessageId: undefined, paused: false, stopped: true };
        };

        let piped: PipedStream;

        try {
            piped = await pipeToPersistentChunks(ctx, streamId, result.fullStream, {
                liveCalls: createLiveToolCalls(toolProgressSink(ctx, streamId), { labels: toolResult.mcpLabels }),
                steeredBefore: steering?.steeredBefore,
            });
        } catch (error) {
            return await stoppedAt(error);
        }

        firstTokenTime = piped.firstTokenTime;

        await result.consumeStream();

        const messageIds = (result.savedMessages ?? []).map((m) => m._id as string);

        if (messageIds.length > 0) {
            await options.afterSaved?.({
                messageIds,
                toolResultId: (result.savedMessages?.[0] as { parentMessageId?: string } | undefined)?.parentMessageId,
            });
        }

        let paused: boolean;
        let awaitingInput: AwaitingInput | undefined;
        let subAgentWaits: boolean | undefined;

        try {
            const usedSteps = childStepsLeft === undefined ? undefined : await result.steps;
            const stepsLeft = usedSteps && Math.max(0, maxSteps - usedSteps.length);

            ({ awaitingInput, paused, subAgentWaits } = await finishRun(ctx, {
                autoApprovals: toolResult.autoApprovals,
                connectorSignInCalls: toolResult.connectorSignInCalls,
                keepOpenUnlessPaused: options.keepOpenUnlessPaused,
                mcpLabels: toolResult.mcpLabels,
                noStepLeft: stepsLeft === 0,
                pending: piped.pending,
                savedMessages: result.savedMessages,
                // A further pause is checked against the tools THIS run offered, which may differ from the first run's: their
                // fingerprints, and the permission key each runtime name stands for now ("Always allow" writes that key).
                // A further pause leaves the next continuation only what this one did not use.
                snapshot: {
                    ...config,
                    measured: measuredSoFar(config, result.savedMessages ?? []),
                    ...(stepsLeft !== undefined && { stepsLeft }),
                    ...(latch.teammate && { teammateSteered: true }),
                    mcpToolFingerprints: toolResult.mcpToolFingerprints,
                    mcpToolOrigins: toolResult.mcpToolOrigins,
                    toolPermissionKeys: toolResult.permissionKeys,
                },
                streamId,
                ...(options.subAgentResumedWith !== undefined && { subAgentResumedWith: options.subAgentResumedWith }),
                threadId,
                unsaved: piped.unsaved,
                userId,
            }));
        } catch (error) {
            return await stoppedAt(error);
        }

        // A loop the guard ended closes with its line, as in the chat runner. A continuation that paused again has no finished reply yet.
        const looped = paused ? undefined : loopGuard.finding;

        await writeLoopStopNotice(ctx, { finding: looped, savedMessages: result.savedMessages, streamId, threadId, userId });

        // Bookkeeping after the reply (memory, the summary): a failure here is logged and never changes how the run ended,
        // so a run that paused again still returns its pause (a sub-agent child then waits, rather than being failed).
        try {
            await recordRun(true);
        } catch (recordError) {
            streamLogger.error(`[AgentRun] Could not record the continuation of ${threadId}:`, recordError);
        }

        if (!paused) {
            reportEnd("completed");
        }

        return {
            awaitingInput,
            lastMessageId: messageIds.at(-1),
            looped,
            messageIds,
            paused,
            savedReply: (result.savedMessages ?? []).some((message) => !message.tool),
            stopped: false,
            ...(subAgentWaits !== undefined && { subAgentWaits }),
        };
    } catch (error) {
        if (started) {
            await stampSavedToolCallsQuietly(ctx, {
                autoApprovals: toolResult.autoApprovals,
                mcpLabels: toolResult.mcpLabels,
                savedMessages: started.savedMessages,
                userId,
            });
        }

        // Nothing above throws once the run is reported as finished or stopped.
        reportEnd("failed");

        throw error;
    } finally {
        await closeMCPClients(toolResult.mcpClients);
    }
};

/** What the owner is being asked for when a run pauses. */
export type AwaitingInput = "approval" | "question";

/**
 * How a run left the thread, written in the SAME patch as its status (the thread list is a live query, so a second
 * write would re-run it): `awaitingInput` when it paused for the owner, `replied` when it finished successfully.
 * Going back to `running` removes `awaitingInput` (`agent/table-writes.ts#patchThread`, `updateThread`).
 */
export interface RunOutcome {
    awaitingInput?: AwaitingInput;
    /** The run failed in place: its thread wakes if it was snoozed (`agent/table-writes.ts#patchThread`). */
    failed?: boolean;
    /** A `"question"` the thread waits on is not overwritten by an `"approval"` (a sub-agent child's pause). */
    keepQuestion?: boolean;
    replied?: boolean;
}

export const setThreadStatus = async (
    ctx: Pick<ActionCtx, "runMutation">,
    threadId: string,
    status: "active" | "error",
    outcome: RunOutcome = {},
): Promise<void> => {
    const now = Date.now();

    await ctx.runMutation(internal.agent.threads.updateThread, {
        ...(outcome.failed === true && { failed: true }),
        ...(outcome.keepQuestion === true && { keepQuestion: true }),
        // The run started by setting the chat `running`: an `archived` one was archived since, and this write must not reopen it. A
        // pause is no exception: a chat archived before the request was recorded came back with it (`recordPendingToolApprovals`),
        // and one archived after it was archived by someone who could see the request.
        keepArchived: true,
        patch: {
            status,
            updatedAt: now,
            ...(outcome.awaitingInput !== undefined && { awaitingInput: outcome.awaitingInput }),
            ...(outcome.replied === true && outcome.awaitingInput === undefined && { lastReplyAt: now }),
        },
        threadId: threadId as Id<"threads">,
    });
};

/**
 * Close a failed run: the (already sanitised) message goes to the stream so the
 * gateway can relay it — or, if even that fails, the stream is marked errored —
 * and the thread leaves `running`.
 */
export const failRun = async (
    ctx: Pick<ActionCtx, "runMutation" | "runQuery">,
    args: {
        /** The run's epoch (`run-epoch.ts`): a run a newer one replaced ends nothing, and `failRun` returns without a trace. */
        runEpoch?: number;
        safeMessage: string;
        /** Stamps the run's auto-approved calls onto the rows it saved before it failed. Best effort: it runs after the run is closed. */
        stamp?: () => Promise<void>;
        streamId: string;
        threadId: string;
        threadStatus: "active" | "error";
    },
): Promise<{ replaced: boolean }> => {
    const { runEpoch, safeMessage, stamp, streamId, threadId, threadStatus } = args;

    // A run a newer one replaced ends nothing: not the stream, not the thread, not the goal whose review the newer run may have
    // queued. Checked first, whatever the stream's status (a newer run may already have closed it).
    if (runEpoch !== undefined) {
        try {
            await ctx.runMutation(internal.chat.streaming.persistent.interrupted.assertRunEpoch, {
                epoch: runEpoch,
                streamId: streamId as Id<"persistentStreams">,
            });
        } catch (error) {
            if (isRunReplaced(error)) {
                return { replaced: true };
            }
        }
    }

    // `done` means someone else ended the stream: the sidebar's stop (`stopActiveForThread`),
    // or a finish whose tail threw. Such a run gets no error line, and the thread just leaves `running`.
    const readStatus = async () =>
        await ctx
            .runQuery(internal.chat.streaming.persistent.library.getStreamStatus, { streamId: streamId as Id<"persistentStreams"> })
            .catch(() => undefined);
    let endedElsewhere = (await readStatus()) === "done";

    if (!endedElsewhere) {
        try {
            await ctx.runMutation(internal.chat.streaming.persistent.library.addChunk, {
                final: true,
                runEnd: "failed",
                ...(runEpoch !== undefined && { runEpoch }),
                streamId: streamId as Id<"persistentStreams">,
                text: `\n\nError: ${safeMessage}`,
            });
        } catch (error) {
            // A newer run holds the stream: this one's failure is not the reply's, and it ends nothing of theirs.
            if (isRunReplaced(error)) {
                return { replaced: true };
            }

            // A stop can land between the read above and the write, which then refuses it. Read again before
            // calling it a failure, so a stopped run never ends in `error`.
            endedElsewhere = (await readStatus()) === "done";

            if (!endedElsewhere) {
                try {
                    await ctx.runMutation(internal.chat.streaming.persistent.library.setStreamStatus, {
                        status: "error",
                        ...(runEpoch !== undefined && { runEpoch }),
                        streamId: streamId as Id<"persistentStreams">,
                    });
                } catch (statusError) {
                    // A newer run took the stream between the refused write and this one: it is not this run's to fail.
                    if (isRunReplaced(statusError)) {
                        return { replaced: true };
                    }

                    throw statusError;
                }
            }
        }
    }

    // A stopped run that fails here never saves the text it owed, so its stop is over (`settleStoppedRun`).
    if (endedElsewhere) {
        await ctx
            .runMutation(internal.chat.streaming.persistent.library.settleStoppedRun, { streamId: streamId as Id<"persistentStreams"> })
            .catch(() => undefined);
    }

    // A goal that replaced this run's own owns the thread: its status is not this run's to set.
    const replaced = await ctx
        .runQuery(internal.chat.goals.internal.otherGoalHoldsThread, { streamId: streamId as Id<"persistentStreams">, threadId: threadId as Id<"threads"> })
        .catch(() => false);

    if (!replaced) {
        try {
            // A run that failed in place wakes its thread in the same write, whatever status it goes back to (an approval
            // continuation returns to active). A stopped one does not.
            await setThreadStatus(ctx, threadId, endedElsewhere ? "active" : threadStatus, endedElsewhere ? {} : { failed: true });
        } catch {
            // Ignore cleanup errors
        }
    }

    // A failed run ends the goal it belonged to, and only that one: no review follows a run that never finished.
    try {
        await ctx.runMutation(internal.chat.goals.internal.endGoalsForThread, {
            reason: "error",
            streamId: streamId as Id<"persistentStreams">,
            threadId: threadId as Id<"threads">,
        });
    } catch {
        // The goal's own stall sweep ends it (`reapStalledGoals`).
    }

    await discardRunSecrets(ctx, { streamId, threadId });

    try {
        await stamp?.();
    } catch (error) {
        streamLogger.warn("[AgentRun] Could not stamp the saved tool calls:", error);
    }

    return { replaced: false };
};

export { loadModelFilterRules } from "./model-filter-rules";
export { threadPolicySpace } from "./policy-space";
