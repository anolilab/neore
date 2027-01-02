/**
 * An agent run nobody watches: `generateText` instead of a stream, no approval
 * pauses, one answer back. Triggers, tasks and messenger replies all run here,
 * so they read the user's settings the same way and differ only where they say
 * so:
 *
 * - `memory`: memories are retrieved into the system prompt. The run's own prompt is
 *   never learned from: it has no typed words of the user's to quote, so its
 *   extraction job (no `quotablePrompt`) stores nothing. Only a message the user
 *   steers into a paused run can be learned, through the continuation's own
 *   quotable steers (`learn: false` skips both, which triggers use). Off for a
 *   messenger reply — its sender is a third party, who must neither read the
 *   owner's memories nor write to them.
 * - `personalization`: `"full"` puts the user's about-me, nickname, profession,
 *   custom instructions and location into the prompt — for runs whose audience
 *   is the user. `"none"` for a messenger reply: its reader is a third party,
 *   and the model would repeat what it was told about the owner. Language and
 *   timezone stay either way — the reply's language, and the prompt's only
 *   source of the current date and time.
 * - `tools`: `"headless"` builds the interactive tool set without anything the
 *   user set to `ask` (nobody is there to approve it); `"none"` runs text-only.
 * - `pauseForApproval`: a sub-agent child keeps its `ask` tools; a step that
 *   needs an approval ends the run with `paused: true` and a snapshot on the
 *   child's thread, answered like any chat approval (`respondToToolApproval`).
 *
 * The user's own provider keys and custom endpoints apply to every headless run.
 */
import { isDefaultChatModel } from "@neore/ai/constants";
import { stripHiddenText } from "@neore/ai/utils";
import { agentPromptText } from "./agent-prompt";
import { stepCountIs } from "ai";
import { LunoraError } from "lunorash/server";

import { internal } from "../../_generated/internal";
import type { Id } from "../../_generated/dataModel";
import type { ActionCtx } from "../../_generated/server";
import { sumMessageCosts } from "../../agent/message-cost";
import { type GoalRoundResult, runHeadlessGoalRounds, stepsTranscript } from "../goals/headless";
import type { HeadlessGoalOutcome } from "../goals/headless";
import { reviewRound } from "../goals/review";
import type { SkillConfig } from "../../skills/validators";
import type { DispatchOrigin } from "../../sub-agents/logic";
import { defaultModelUnderRules, readsImagesAndCallsTools } from "../../lib/utility-model";
import {
    AgentRunError,
    buildRunStreamArgs,
    LEFT_ORGANIZATION_MESSAGE,
    loadModelFilterRules,
    loadUserProviderKeys,
    memoryAllowedInChat,
    recheckMemoryEachStep,
    resolveBackupModelIds,
    resolveRunModel,
    retrieveMemoryContext,
    setChainSource,
    setDispatchOrigin,
    setHeadlessRun,
    setRunOrganizationId,
    setRunReplyKey,
    setResearchDepth,
    threadPolicySpace,
    stampSavedToolCalls,
    toPersonalization,
    withoutAskToolsOnLastStep,
} from "./agent-run";
import { FIND_TOOLS, offerLoadedToolsEachStep } from "./tool-discovery";
import { buildAgentTools } from "./agent-tools";
import type { TaskAuthor } from "./attached-text";
import { appWrittenPrompt } from "./attached-text";
import { collectApprovalRequestIds, collectAskUserApprovalIds } from "./tool-approval-claim";
import { collectQuestionPreviews } from "./request-preview";
import { ASK_USER_TOOL_NAME } from "../tools/ask-user-constants";
import { REQUEST_SECRET_TOOL_NAME } from "../tools/request-secret-constants";
import type { ToolRunConfig } from "./tool-run-config";
import { getMaxSteps } from "./auto-continue";
import { gatewayFetch } from "../../lib/services";
import getAgent from "./get-agent";
import { readLeadMode } from "./lead-mode";
import { LastModelRequest, type ModelRequest } from "./last-model-request";
import { closeMCPClients } from "./mcp-tools";
import { modelSupportsTools, type SearchMode } from "./tool-builder";
import { servesUser } from "../../lib/shard-context";
import { resolveTimeZone } from "../../memory/reflection-logic";
import { applyToolAllowlist, chainMayAskQuestions, stopWhenRequested } from "../../sub-agents/logic";
import type { ReplySkill, SavedRowLike } from "../../usage/activity-logic";
import { replyUsageArgs } from "../../usage/activity-logic";
import { reportRunEnd } from "../../usage/run-analytics";
import { addCounts, countsOfRows, type RunCounts, type RunEnding } from "../../usage/run-analytics-logic";
import type { RunFeature } from "../../usage/run-features";
import { scheduleReplyUsage } from "../../usage/schedule";
import { INSTRUCTION_READ_TOOL, renderInstructionList, type RunInstruction } from "../../projects/rule-files";
import { ACCOUNT_CLOSED_MESSAGE } from "../../tasks/account";

/** No tools, so no permission keys or fingerprints: typed, so the union with the built tools' maps stays a plain record. */
const NO_PERMISSION_KEYS: Record<string, string> = {};

/** Thrown by a tool call the run's fence refused: the call did not run. */
export class FencedRunError extends Error {
    public constructor() {
        super("The run was fenced: its lease no longer holds");
        this.name = "FencedRunError";
    }
}

/**
 * The tools with every call checked against `fence` first: a call made once the fence has failed does not run. Only tools that execute
 * are wrapped; the others pass through untouched.
 */
export const fenceTools = <T extends Record<string, unknown>>(tools: T, fence: () => Promise<boolean>): T =>
    Object.fromEntries(
        Object.entries(tools).map(([name, tool]) => {
            const execute = (tool as { execute?: (...args: unknown[]) => unknown } | undefined)?.execute;

            if (typeof execute !== "function") {
                return [name, tool];
            }

            return [
                name,
                {
                    ...(tool as object),
                    // A plain function, not an arrow: `createTool`'s execute reads the run's context from `this` (`wrapTools` puts it on its copy
                    // of the tool), so the call goes on with the `this` and the arguments the run gave, and only the lease check is added.
                    async execute(this: unknown, ...args: unknown[]) {
                        if (!(await fence())) {
                            throw new FencedRunError();
                        }

                        return await execute.apply(this, args);
                    },
                },
            ];
        }),
    ) as T;

/** Autonomous work benefits from search; a skill's own search mode still wins. */
const DEFAULT_HEADLESS_SEARCH_MODE: SearchMode = "web";

export interface HeadlessRunOptions {
    /**
     * Built-ins offered beyond the headless search mode's set, like a skill's
     * extra tools: still subject to the user's permissions and to
     * {@link HeadlessRunOptions.toolAllowlist}.
     */
    additionalTools?: ReadonlyArray<string>;
    /**
     * Built-ins whose `ask` this run inherited an approval for, so they stay
     * (as `auto`) instead of being removed — only for a run started by an
     * approved call of that tool (`sub-agents/execute.ts`).
     */
    approvedTools?: ReadonlyArray<string>;
    /** Runs once the agent is built, right before a new thread is created — the last point to refuse. */
    beforeThread?: () => Promise<void>;
    /** The bot the run is for: its memories are read and written in that bot's scope. Unset = the user's own. */
    botId?: string;
    /**
     * The task, trigger or eval run whose sub-agent chain this is (`sub-agents/logic.ts:chainSourceKey`): a sub-agent this run
     * starts carries it, so the source has one child waiting at most, and an eval's chain never waits. The pause's snapshot
     * keeps it (`ToolRunConfig.chainSource`), so a resumed child's own sub-agents still count; a snapshot that predates it falls
     * back to the per-thread cap.
     */
    chainSource?: string;
    /** With a task's chain: the round of it this run belongs to (`taskRuns` id), which its tools and the servers they call are told. */
    chainTaskRunId?: string;
    /** What the run is, for product analytics (`usage/run-analytics.ts`). Required, so a new caller names itself. */
    feature: RunFeature;
    /**
     * Asked before every tool call, and after every step before the next model call: `false` ends the run. A tool call that finds it
     * `false` does not run (it throws {@link FencedRunError}), and a step that finds it `false` is the last. For a run bound to something
     * that can lapse mid-run (a wake turn's lease): the caller learns of it from its own check, since a stop is not an error.
     */
    fence?: () => Promise<boolean>;
    /**
     * Send the model none of the thread's earlier turns, only this run's prompt: a scheduled task that
     * reuses one thread with a fresh context per run (`tasks/AGENTS.md`). The history stays in the thread.
     */
    freshContext?: boolean;
    /**
     * Run until done: after the run, a short review decides whether `text` is met, and if not the run goes on
     * in the same thread with the reviewer's reason as the next instruction, up to `maxRounds` (default 5, at
     * most 10) and a cost cap. Each further round is charged to the user's daily limits. Unset, the run is one
     * `generateText`. The rounds run inside this call, so they also stop at a time budget (`headless.ts`).
     */
    goal?: { maxRounds?: number; text: string };
    /** Hands back the last request the run's model answered ({@link HeadlessRunResult.lastRequest}), for a caller that continues it. */
    keepLastRequest?: boolean;
    /** Leave an existing thread's status as it is, instead of marking it active when the run ends. */
    keepThreadStatus?: boolean;
    /**
     * A sub-agent's run: the chat it answers to (the one that started it; a worker's own, which leads there). While that chat or one above
     * it is supervised, so is this run: its tools ask, and are removed where nobody can answer.
     */
    leadThreadId?: string;
    /**
     * `false`: memories are still read into the prompt, and no extraction job is scheduled, nor is the steers' extraction
     * after a pause. Without it the run's own prompt still stores nothing (`extractMemories` fails closed without a
     * `quotablePrompt`); only steers the user typed into a paused run can be learned from.
     */
    learn?: boolean;
    /** A step cap for a quick reply. Default: Deep Work's budget, with context compression between steps. */
    maxSteps?: number;
    /** Retrieve memories before, and extract them after (unless `learn` is `false`). */
    memory: boolean;
    model: string;
    /**
     * The thread whose bot's mode the run's tools take, when the run starts a thread of its own: a sub-agent child's lead. A run
     * that continues a thread reads it from that thread. Never stamped on the new thread.
     */
    modeThreadId?: string;
    /**
     * Called right before the model is asked, after the model, keys, tools and thread are ready: the
     * point from which a failure means the run reached the model (and may have been billed). A caller
     * that must give something back when a run never started tells the two apart with it.
     */
    onGenerationStart?: () => Promise<void> | void;
    /**
     * Called once, from the first step's `prepareStep`: after the agent has finished its own setup for the turn (context retrieval,
     * saving the prompt) and immediately before the provider request. A failure before it never reached the provider; one that throws here
     * stops the run before the request. For a caller that must keep a charge only once the provider is really asked (a wake turn).
     */
    onModelRequest?: () => Promise<void> | void;
    /** Called with the new thread's id before generation starts, so a failure can still point at it. */
    onThread?: (threadId: string) => Promise<void> | void;
    /**
     * Called once, before generation, when tools that send or pay were left out because nobody can approve them
     * (`server: tool` names). A failure is logged, never the run's.
     */
    onToolsUnavailable?: (tools: string[]) => Promise<void>;
    /**
     * The organization whose policy caps this run's tools (`org-policy.md` §6a); `null` for the personal space. Required,
     * so each caller states the space its run belongs to.
     */
    organizationId: string | null;
    /**
     * What started this run. A dispatch to a worker from its tools carries it as `dispatchedBy`, and the
     * lead's policy decides on it: an unattended cause is refused unless the policy lists it.
     */
    origin: DispatchOrigin;
    /**
     * A sub-agent child's run (`sub-agents/execute.ts`): `ask` tools stay in the set, and a step that needs an
     * approval ends the run. The request is saved on the run's thread with a snapshot of the run
     * (`recordPendingToolApprovals`), and the result comes back with `paused: true` instead of an answer. Without
     * it, `ask` tools are removed as for every other headless run.
     */
    pauseForApproval?: { subAgentRunId: Id<"subAgentRuns"> };
    /** Whether the user's personalization reaches the prompt — `"none"` when someone else reads the reply. */
    personalization: "full" | "none";
    /**
     * The `auto` rule files of the project the run is for (`runProjectFor`), and that project: with tools, the run lists them
     * after `system` and may read them with `instruction_read` while its tools keep that one (`buildAgentTools`); without, neither. A pause records the
     * project, so its continuation reads that project's files.
     */
    projectInstructions?: { instructions: ReadonlyArray<RunInstruction>; projectId: string; systemWithoutInstructions?: string };
    /**
     * Omitted when continuing a thread: its latest message is the prompt. Saved as text the app wrote (`appWrittenTextPart`):
     * no person typed a task's instructions, a trigger's template, a brief or an eval case, so no prompt search lists it as
     * theirs.
     */
    prompt?: string;
    /** The prompt quotes what a command on a computer of the person's printed: marked so, for the taint of every later call. */
    promptQuotesCommandOutput?: true;
    /** Whose words the app's saved prompt holds, where the caller knows (`attached-text.ts#TaskAuthor`). */
    promptAuthor?: TaskAuthor;
    /** The prompt is what a person typed into the thread (a message to a worker): saved as typed, not as the app's text. */
    promptTyped?: true;
    /**
     * Offers only the tools that read and change nothing (`repeatable-tools.ts`), whatever their permission: a step of a workflow
     * runs on text a stranger may have written, with nobody there. The {@link HeadlessRunOptions.toolAllowlist} narrows what is left.
     */
    readOnlyTools?: boolean;
    /** Reasoning effort on the chat's 0-100 scale; wins over the skill's. Unset leaves it to the skill, then the model. */
    reasoningEffort?: number;
    /**
     * Asked after each step: `true` ends the loop there. The step that just
     * finished was run and is saved and billed; the step cap stays in force
     * alongside this (a stop condition given to the agent would replace it).
     */
    shouldStop?: () => Promise<boolean>;
    /** Instructions and run config, as a `/<slug>` invocation would contribute them. */
    skill?: { config?: SkillConfig; instructions: string };
    /** Do not stamp `lastReplyAt`: the thread is a delegated run's, not a conversation the user is waiting on. */
    skipUnread?: boolean;
    /** Appended to the agent's own instructions. */
    system?: string;
    /**
     * With {@link HeadlessRunOptions.pauseForApproval}: appended instead of `system` when the run's tools, after the allowlist,
     * hold `askUser`. A run without the tool keeps `system`, so its text never offers a question nobody could ask.
     */
    systemWhenAsking?: string;
    /** A new thread, or an existing one to continue. */
    thread: { tags?: string[]; title: string } | { threadId: string };
    /**
     * Narrows the `"headless"` tool set to these names — a sub-agent's allowlist
     * (`sub-agents/`). It only removes: a name the set lacks stays absent.
     */
    toolAllowlist?: ReadonlyArray<string>;
    /**
     * With a {@link HeadlessRunOptions.toolAllowlist}: the user's MCP and
     * connector tools survive it (at `auto` only — the run is headless) instead
     * of being removed for not being named.
     */
    toolAllowlistKeepsMcp?: boolean;
    /**
     * The project the run is for when its chat does not exist yet (a task's own): the person's choice of servers for it narrows the
     * run's tools (`chat/lib/project-tool-choice.ts`). Set by the server from the task row, never from a client. A run that continues a
     * thread is narrowed by that thread's project as well.
     */
    toolProjectId?: string;
    tools: "headless" | "none";
    /** The skill the usage page files this run under; absent = the plain assistant. */
    usageSkill?: ReplySkill;
    userId: string;
    /**
     * Built-ins this run never gets, whatever their permission: a sub-agent at the nesting cap may ask for other tools
     * ({@link HeadlessRunOptions.pauseForApproval}) but must not ask to delegate further (`sub-agents/execute.ts`).
     */
    withheldTools?: ReadonlyArray<string>;
}

export interface HeadlessRunResult {
    /** What the gateway priced the run's steps at, summed; absent when no step carried a price. */
    costMicrodollars?: number;
    /** With {@link HeadlessRunOptions.goal}: how the goal ended. */
    goal?: Pick<HeadlessGoalOutcome, "ended" | "reason" | "rounds">;
    /** With {@link HeadlessRunOptions.keepLastRequest}, on a run that ended without a goal or a pause: that request, and the row its answer was saved as. */
    lastRequest?: { messageId: string; request: ModelRequest };
    /** With {@link HeadlessRunOptions.pauseForApproval}: the run stopped on an approval request; `text` is not an answer. */
    paused?: boolean;
    text: string;
    threadId: string;
    /** Tokens across every step, when the provider reported usage. */
    totalTokens?: number;
}

/** A skill's tool config merged with the caller's extra built-ins; `undefined` when neither says anything. */
const headlessSkillTools = (
    config: SkillConfig | undefined,
    additionalTools: ReadonlyArray<string> | undefined,
    withheldTools: ReadonlyArray<string> | undefined,
): { additionalTools?: string[]; disabledTools?: string[] } | undefined => {
    if (!config && !additionalTools?.length && !withheldTools?.length) {
        return undefined;
    }

    const extra = [...(config?.additionalTools ?? []), ...(additionalTools ?? [])];
    const disabled = [...(config?.disabledTools ?? []), ...(withheldTools ?? [])];

    return { additionalTools: extra.length > 0 ? extra : undefined, disabledTools: disabled.length > 0 ? disabled : undefined };
};

/**
 * Task instructions, trigger templates and webhook bodies, sub-agent briefs, eval cases and messenger texts all arrive
 * here, so this is the one place that keeps hidden characters (tag block, bidi controls) out of what the agent is told.
 */
const withoutHiddenText = (options: HeadlessRunOptions): HeadlessRunOptions => {
    const prompt = options.prompt === undefined ? undefined : agentPromptText(options.prompt);

    if (options.prompt !== undefined && prompt === undefined) {
        throw new LunoraError("BAD_REQUEST", "The prompt is empty after removing hidden characters");
    }

    return {
        ...options,
        ...(prompt !== undefined && { prompt }),
        ...(options.system !== undefined && { system: stripHiddenText(options.system).text }),
        ...(options.systemWhenAsking !== undefined && { systemWhenAsking: stripHiddenText(options.systemWhenAsking).text }),
    };
};

const SUPERVISED_WITHOUT_ASKING =
    "The user approves tool calls in the chat that started you, and nobody can approve one here, so the tools that need an approval are not available. If the task needs one, say which and stop there: do not work around it.";

/**
 * A headless run's end in the owner's Events log, keyed by its own reply key. A log write that fails is logged, never the run's failure.
 */
const recordHeadlessEnd = async (ctx: ActionCtx, runKey: string, threadId: string, outcome: "succeeded" | "failed"): Promise<void> => {
    await ctx.runMutation(internal.public_api.events.recordHeadlessRunEnd, { outcome, runKey, threadId }).catch((eventError: unknown) => {
        console.error("[headless-run] could not record the run's end in the Events log", { eventError, threadId });
    });
};

export const runHeadlessAgent = async (ctx: ActionCtx, rawOptions: HeadlessRunOptions): Promise<HeadlessRunResult> => {
    const options = withoutHiddenText(rawOptions);

    // Only the first generation is checked for a request: a goal's later rounds would save one nothing could answer.
    if (options.goal && options.pauseForApproval) {
        throw new LunoraError("BAD_REQUEST", "A run that pauses for approval cannot have a goal");
    }

    const { prompt, skill, userId } = options;

    // And its owner's access: a suspended account, or one an organization's directory closed, does nothing any more, by itself either.
    if (await ctx.runQuery(internal.organization_security.session_proof.isAccountClosedQuery, { userId })) {
        throw new AgentRunError("account-closed", ACCOUNT_CLOSED_MESSAGE);
    }

    // A run outlives its owner's membership (a scheduled trigger, a task, a sub-agent). Refused here, before any thread is
    // filed under an organization the owner can no longer open, or any tool is built under its cap. The kind tells a
    // trigger or task to stop instead of failing on every later run.
    if (
        options.organizationId &&
        !(await ctx.runQuery(internal.auth.organization_policy.isOrganizationMemberQuery, { organizationId: options.organizationId, userId }))
    ) {
        throw new AgentRunError("left-organization", LEFT_ORGANIZATION_MESSAGE);
    }

    // The run's rules, the organization's model list included: its space is the continued thread's, else the one the run starts in.
    const runSpace =
        "threadId" in options.thread
            ? await threadPolicySpace(ctx, options.thread.threadId, options.organizationId)
            : { organizationId: options.organizationId, policyUserId: userId };
    const modelFilterRules = await loadModelFilterRules(ctx, userId, runSpace);
    // The Workers AI default cannot keep to a region rule: a user with one runs on a default their rules allow.
    const model = isDefaultChatModel(options.model) ? defaultModelUnderRules(options.model, modelFilterRules, readsImagesAndCallsTools) : options.model;
    const { allowTools, customProvider, leanTools } = await resolveRunModel(ctx, model, userId, modelFilterRules);
    const [prefs, userProviderKeys] = await Promise.all([
        ctx.runQuery(internal.auth.functions.getUserPreferencesQuery, { ...(options.organizationId && { organizationId: options.organizationId }), userId }),
        loadUserProviderKeys(ctx, userId),
    ]);
    const readMemory = options.memory && prefs.memoryEnabled;
    const extractMemory = readMemory && options.learn !== false;

    // A run that continues a thread gets that thread's tools too (its linked pull requests); a new thread has none yet.
    const continuedThreadId = "threadId" in options.thread ? options.thread.threadId : undefined;
    const buildsTools = options.tools === "headless" && allowTools;
    // The bot's mode: stamped on a new thread of the bot, and the run's tools take it where it asks more. Read for the bot the run
    // names, else for the bot of the thread it continues or of `modeThreadId`. A failed read fails closed: this run's tools, and a new
    // thread of the bot, are supervised, so a later chat there never starts wider than the bot asks; the owner can widen the thread.
    const modeThreadId = continuedThreadId ?? options.modeThreadId;
    const botMode =
        options.botId !== undefined || (buildsTools && modeThreadId !== undefined)
            ? await ctx
                  .runQuery(internal.bots.functions.getBotPermissionModeForRun, { botId: options.botId, threadId: modeThreadId, userId })
                  .catch((error: unknown) => {
                      console.warn("[headless-run] bot permission mode unavailable, using supervised", error);

                      return "supervised" as const;
                  })
            : null;
    const leadMode = buildsTools ? await readLeadMode(ctx, { organizationId: options.organizationId, threadId: options.leadThreadId, userId }) : null;
    const unattendedMode = leadMode ?? botMode;
    // Its tools that ask were removed, not kept to ask with: the model is told, so it reports what it lacked instead of working around it.
    const lacksAskedTools = leadMode === "supervised" && options.pauseForApproval === undefined;
    const toolResult = buildsTools
        ? await buildAgentTools(ctx, {
              // The same bot whose mode applies: its tool selection narrows the run like a chat with it.
              botLookup: { botId: options.botId, threadId: modeThreadId },
              headless: true,
              ...(leanTools && { lean: true }),
              ...(continuedThreadId !== undefined && { threadId: continuedThreadId }),
              // Only for a model that calls tools: the list without the tool would name files nothing can read.
              ...(modelSupportsTools(model) && options.projectInstructions && { instructions: options.projectInstructions.instructions }),
              ...(options.toolProjectId !== undefined && { projectId: options.toolProjectId }),
              // A task's sub-agent has no project of its own: the task's narrows it (`chat/lib/project-tool-choice.ts`).
              ...(options.chainSource !== undefined && { chainSource: options.chainSource, chainTaskRunId: options.chainTaskRunId }),
              // The consent for the call that started this run does not carry down from a supervised chat: there, each delegation is asked about.
              ...(options.approvedTools && leadMode === null && { headlessApproved: options.approvedTools }),
              ...(options.pauseForApproval && { headlessCanAsk: true }),
              // A question only in a chain the owner's own chat turn started (`chainMayAskQuestions`), at any depth.
              ...(options.pauseForApproval && chainMayAskQuestions(options.chainSource, options.origin) && { headlessMayQuestion: true }),
              model,
              organizationId: options.organizationId,
              searchMode: (skill?.config?.searchMode as SearchMode | undefined) ?? DEFAULT_HEADLESS_SEARCH_MODE,
              skillTools: headlessSkillTools(skill?.config, options.additionalTools, options.withheldTools),
              ...(unattendedMode && { unattendedMode }),
              userId,
          })
        : {
              deferred: [],
              lastStep: undefined,
              mcpClients: [],
              mcpLabels: {},
              mcpServerNames: [],
              mcpToolFingerprints: NO_PERMISSION_KEYS,
              mcpToolOrigins: {},
              permissionKeys: NO_PERMISSION_KEYS,
              repeatable: [],
              requiresApproval: [],
              tools: {},
              unattendedSendOrPay: [],
          };

    if (toolResult.unattendedSendOrPay?.length) {
        await options.onToolsUnavailable?.(toolResult.unattendedSendOrPay)?.catch((error: unknown) => {
            console.warn("[headless-run] could not record the tools the run went without", error);
        });
    }

    const toolAllowlist =
        options.toolAllowlist && options.toolAllowlistKeepsMcp
            ? [...options.toolAllowlist, ...Object.keys(toolResult.mcpLabels), FIND_TOOLS]
            : options.toolAllowlist;

    // A stop the caller asked for, or the fence failing: either ends the run after the step that just finished.
    const { fence } = options;
    const shouldStop = fence ? async () => (await options.shouldStop?.()) === true || !(await fence()) : options.shouldStop;

    // This run's own reply (`ToolCtx.replyKey`): two runs on one continued thread are two replies.
    const replyKey = `headless:${crypto.randomUUID()}`;
    // The thread this run ended on, once it exists: a failure after that is recorded in the Events log (`catch` below).
    let endedThread: string | undefined;
    // The run for product analytics: every round of a goal is the same run, and it is reported once, where it ends.
    const effort = options.reasoningEffort ?? skill?.config?.reasoningEffort;
    let counts: RunCounts = { tokens: 0 };
    let reported = false;
    const reportEnd = (outcome: RunEnding): void => {
        if (reported) {
            return;
        }

        reported = true;
        reportRunEnd(ctx.scheduler as never, userId, {
            ...counts,
            feature: options.feature,
            model,
            organizationId: runSpace.organizationId,
            outcome,
            ...(effort !== undefined && { effort }),
        });
    };

    try {
        setResearchDepth(ctx, "balanced");
        setDispatchOrigin(ctx, options.origin);
        setChainSource(ctx, options.chainSource, options.chainTaskRunId);
        setHeadlessRun(ctx);
        setRunOrganizationId(ctx, options.organizationId);
        setRunReplyKey(ctx, replyKey);

        const existingThreadId = "threadId" in options.thread ? options.thread.threadId : undefined;
        const personal = options.personalization === "full";
        const backupModelIds = await resolveBackupModelIds(ctx, userId, prefs.backupModels, model, modelFilterRules);
        // The tools the call carries: after the allowlist, so a run it strips bare is sized for a backup that cannot call tools.
        const readable = options.readOnlyTools ? applyToolAllowlist(toolResult.tools, toolResult.repeatable) : toolResult.tools;
        const runTools = applyToolAllowlist(readable, toolAllowlist);
        // Listed only while the run still offers `instruction_read`: the cap, the bot's selection, a skill, the permissions or the
        // allowlist may have removed it like any other tool.
        const instructions = Object.hasOwn(runTools, INSTRUCTION_READ_TOOL) ? (options.projectInstructions?.instructions ?? []) : [];
        const lastRequest = options.keepLastRequest ? new LastModelRequest() : undefined;
        const agent = await getAgent(model, {
            backupModelIds,
            customProvider,
            gateway: gatewayFetch(ctx),
            language: prefs.language,
            lastRequest,
            location: personal ? prefs.location : undefined,
            maxSteps: options.maxSteps ?? getMaxSteps(true),
            modelFilterRules,
            personalization: personal ? toPersonalization(prefs) : undefined,
            skillContext: skill ? { config: skill.config, instructions: skill.instructions } : undefined,
            threadId: existingThreadId,
            timezone: prefs.timezone,
            tools: options.fence ? fenceTools(runTools, options.fence) : runTools,
            userId,
            userProviderKeys,
        });

        // A new thread is the user's alone; a continued one is checked as a chat's run is (`memoryAllowedInChat`). The memory is read in
        // the space the run's models were judged in (the continued chat's own organization first): an organization's memory is used only there.
        const memoryContext =
            readMemory && prompt && (existingThreadId === undefined || (await memoryAllowedInChat(ctx, existingThreadId, userId)))
                ? await retrieveMemoryContext(ctx, userId, prompt, options.botId, prefs.timezone, runSpace.organizationId)
                : undefined;
        // A run that lists none takes the project text chosen without the list's cost, when that differs.
        const canAsk = options.pauseForApproval !== undefined && Object.hasOwn(runTools, ASK_USER_TOOL_NAME);
        const baseSystem = canAsk && options.systemWhenAsking !== undefined ? options.systemWhenAsking : options.system;
        const runSystem = (instructions.length === 0 && options.projectInstructions?.systemWithoutInstructions) || baseSystem;
        const extraParts = [runSystem, lacksAskedTools ? SUPERVISED_WITHOUT_ASKING : undefined, renderInstructionList(instructions), memoryContext].filter(
            (part): part is string => !!part,
        );
        // Without extra parts the agent falls back to its own instructions.
        const system = extraParts.length > 0 ? [agent.options.instructions, ...extraParts].filter(Boolean).join("\n\n") : undefined;
        const shouldAutoContinue = options.maxSteps === undefined;
        const generateArgs: Record<string, unknown> = {
            ...buildRunStreamArgs({
                backupModelIds,
                hasTools: Object.keys(runTools).length > 0,
                model,
                reasoningEffort: options.reasoningEffort ?? skill?.config?.reasoningEffort,
                shouldAutoContinue,
            }),
            ...(prompt !== undefined && {
                prompt: options.promptTyped
                    ? prompt
                    : appWrittenPrompt(prompt, options.promptAuthor, options.promptQuotesCommandOutput && { commandOutput: true }),
            }),
            ...(shouldStop && { stopWhen: [stepCountIs(options.maxSteps ?? getMaxSteps(true)), stopWhenRequested(shouldStop)] }),
            ...(system !== undefined && { system }),
        };

        // A run that may pause keeps its `ask` tools, but not on its last step: no step would be left to answer the request.
        if (options.pauseForApproval) {
            withoutAskToolsOnLastStep(
                generateArgs,
                Object.keys(runTools),
                toolResult.requiresApproval,
                options.maxSteps ?? getMaxSteps(true),
                toolResult.lastStep,
            );
        }

        offerLoadedToolsEachStep(generateArgs, Object.keys(runTools), toolResult.deferred);

        let threadId: string;
        let thread;

        if (existingThreadId === undefined) {
            await options.beforeThread?.();

            // The tags go in with the insert, so a reader (a quiet routine's workspace check) never sees the thread untagged,
            // even while it runs or if the run fails.
            const created = await agent.createThread(ctx, {
                // With the insert: a separate patch could fail after the thread is linked and leave it uncapped.
                ...(options.organizationId && { organizationId: options.organizationId }),
                title: (options.thread as { title: string }).title,
                userId,
                ...("tags" in options.thread && options.thread.tags && { tags: options.thread.tags }),
            });

            threadId = created.threadId;
            endedThread = threadId;
            thread = created.thread!;

            // As soon as the thread exists, so a failed bot patch below cannot leave it unrecorded.
            await options.onThread?.(threadId);

            // Before the run: a tool call reads `thread.botId` to find the bot's computer, and a later threaded run reads the
            // thread's organization, which went in with the insert above. A thread that already exists is never moved.
            if (options.botId) {
                // The mode before the bot: a thread that names its bot always carries the bot's mode, like a chat started with it.
                if (botMode) {
                    await ctx.runMutation(internal.chat.thread_state.copyThreadPermissionMode, { mode: botMode, threadId });
                }

                await ctx.runMutation(internal.agent.threads.updateThread, {
                    patch: { botId: options.botId },
                    threadId: threadId as Id<"threads">,
                });
            }
        } else {
            threadId = existingThreadId;
            endedThread = threadId;
            ({ thread } = await agent.continueThread(ctx, { threadId, userId }));
        }

        // The first step goes on the check made above (a new thread is the user's alone); each later one, a goal round's too,
        // checks the chat again, so a chat shared while the run goes on gets no more memory from it.
        recheckMemoryEachStep(ctx, generateArgs, { system: system ?? agent.options.instructions, threadId, toolNames: Object.keys(runTools), userId });

        await options.onGenerationStart?.();

        // The goal's time budget is the invocation's, so it starts before the first generation.
        const startedAt = Date.now();
        // A fresh context reads no recent rows; with none read, no thread summary is added either (`agent/client/search.ts`).
        const callOptions = options.freshContext ? { contextOptions: { recentMessages: 0 } } : undefined;
        // A generation that fails on a thread this run continues wakes it if the owner snoozed it, as a chat run that fails
        // does; the first generation and every later goal round go through here. The generation's own error is the one thrown.
        const recordEnd = (outcome: "succeeded" | "failed"): Promise<void> => recordHeadlessEnd(ctx, replyKey, threadId, outcome);

        const wakeOnFailure = async (error: unknown): Promise<never> => {
            if (existingThreadId !== undefined) {
                await ctx
                    .runMutation(internal.agent.threads.updateThread, { failed: true, patch: {}, threadId: threadId as Id<"threads"> })
                    .catch((wakeError: unknown) => {
                        console.error("[headless-run] could not wake the thread after a failed run", { threadId, wakeError });
                    });
            }

            throw error;
        };

        if (options.onModelRequest) {
            const { onModelRequest } = options;
            const inner = generateArgs.prepareStep as ((step: unknown) => unknown) | undefined;
            let requested = false;

            generateArgs.prepareStep = async (step: unknown) => {
                if (!requested) {
                    requested = true;
                    await onModelRequest();
                }

                return await inner?.(step);
            };
        }

        const result = await thread.generateText(generateArgs as never, callOptions).catch(wakeOnFailure);
        const text = result.text ?? "";
        // When the prompt was saved, which the generation does after preparing its context: "tomorrow" in it is read against that day.
        const promptAt =
            (result as { savedMessages?: ReadonlyArray<{ _creationTime: number; message?: { role?: string } }> }).savedMessages?.find(
                (row) => row.message?.role === "user",
            )?._creationTime ?? startedAt;
        // Usage heatmap + per-skill breakdown, keyed on the reply's first row so a
        // redelivered record counts once. Every round of a goal is a reply of its own. Scheduled before any write below:
        // the generation is paid for even when a later write (the pause's, the thread's) fails.
        const settle = (round: typeof result): GoalRoundResult & { priced: number | undefined } => {
            const rows = (round as { savedMessages?: ReadonlyArray<SavedRowLike> }).savedMessages ?? [];

            counts = addCounts(countsOfRows(rows), counts);
            scheduleReplyUsage(
                ctx.scheduler as never,
                replyUsageArgs(rows, {
                    at: Date.now(),
                    userId,
                    ...(options.usageSkill && { skill: options.usageSkill }),
                    ...(prefs.timezone && { timeZone: prefs.timezone }),
                }),
            );

            const cost = sumMessageCosts((round.steps ?? []).map((step: { providerMetadata?: unknown }) => step.providerMetadata));

            return {
                costMicrodollars: cost?.microdollars ?? 0,
                priced: cost?.microdollars,
                text: round.text ?? "",
                totalTokens: round.totalUsage?.totalTokens ?? 0,
                transcript: stepsTranscript(round.steps ?? []),
            };
        };
        const first = settle(result);
        const { savedMessages } = result as { savedMessages?: { _id: string; message?: { content?: unknown; role?: string } }[] };
        // Only a run that may pause keeps `ask` tools, so only such a run can have stopped on a request.
        const approvalIds = options.pauseForApproval ? collectApprovalRequestIds(savedMessages) : [];
        // The same subsets the interactive pause records (`agent-run.ts`): a question or a secret card is labelled as one, not as an approval.
        const askUserApprovalIds = options.pauseForApproval ? collectAskUserApprovalIds(savedMessages, ASK_USER_TOOL_NAME) : [];
        const secretApprovalIds = options.pauseForApproval ? collectAskUserApprovalIds(savedMessages, REQUEST_SECRET_TOOL_NAME) : [];
        // What is left of the run's budget. The last step offers no `ask` tool (`withoutAskToolsOnLastStep`); should a request
        // still come from it, it is not recorded: no step would be left to answer it, so the run ends unpaused.
        const stepsLeft = Math.max(0, (options.maxSteps ?? getMaxSteps(true)) - (result.steps?.length ?? 0));
        const paused = approvalIds.length > 0 && stepsLeft > 0;

        // A pause that holds only questions is labelled as one, as an interactive pause is (`finishRun`).
        const holdsOnlyQuestions = new Set(askUserApprovalIds).size + new Set(secretApprovalIds).size === new Set(approvalIds).size;

        if (paused && options.pauseForApproval) {
            // What the continuation rebuilds the run from (`resumeApprovedRun`): the same model, servers, tools after the
            // allowlist, the final system prompt and what started it, so an answer never widens what the child had: a trigger's
            // or a messenger reply's child still dispatches as that source, not as the lead.
            const snapshot: ToolRunConfig = {
                autoMediaEnrichment: false,
                // The bot this run was narrowed by: its thread may not name it (a continued thread is never stamped).
                ...((options.botId !== undefined || modeThreadId !== undefined) && {
                    botLookup: { ...(options.botId !== undefined && { botId: options.botId }), ...(modeThreadId !== undefined && { threadId: modeThreadId }) },
                }),
                // The continuation's own children stay on the chain, so its source's one-waiting-child limit still holds.
                ...(options.chainSource !== undefined && { chainSource: options.chainSource }),
                ...(options.chainTaskRunId !== undefined && { chainTaskRunId: options.chainTaskRunId }),
                ...(options.origin !== "lead" && { dispatchOrigin: options.origin }),
                instructions: system ?? agent.options.instructions,
                mcpServerNames: toolResult.mcpServerNames,
                // The baseline the approved call is checked against (`mcpToolDrift`): a tool changed meanwhile is refused.
                mcpToolFingerprints: Object.fromEntries(Object.entries(toolResult.mcpToolFingerprints).filter(([name]) => Object.hasOwn(runTools, name))),
                // Which server's tool each name stood for (`mcpToolOriginDrift`): a name that passed to another server's tool is refused.
                mcpToolOrigins: Object.fromEntries(Object.entries(toolResult.mcpToolOrigins).filter(([name]) => Object.hasOwn(runTools, name))),
                // The pause extracted the prompt; the continuation extracts only what is steered into it, as an interactive run's does.
                measured: { ...counts, feature: options.feature },
                ...(extractMemory && prompt && { memory: { ...(options.botId && { botId: options.botId }) } }),
                model,
                // The continuation's cap reads it when the thread has no stored organization (`readRunPermissionCap`).
                ...(options.organizationId && { organizationId: options.organizationId }),
                // The project the listed `auto` files came from (`resumeApprovedRun` reads that one's again).
                ...(instructions.length > 0 && options.projectInstructions && { projectId: options.projectInstructions.projectId }),
                ...((options.reasoningEffort ?? skill?.config?.reasoningEffort) !== undefined && {
                    reasoningEffort: options.reasoningEffort ?? skill?.config?.reasoningEffort,
                }),
                // The continuation keeps this run's reply key: what the run asked a person about stays asked.
                replyKey,
                researchDepth: "balanced",
                searchMode: (skill?.config?.searchMode as SearchMode | undefined) ?? DEFAULT_HEADLESS_SEARCH_MODE,
                shouldAutoContinue,
                // What is left of the run's budget, and where a fresh-context run's own turns start: an answer neither buys
                // a new budget nor shows the model the turns the run never read.
                stepsLeft,
                ...(options.freshContext && result.order !== undefined && { contextFromOrder: result.order }),
                ...(options.approvedTools && { headlessApproved: [...options.approvedTools] }),
                startedBy: userId,
                subAgentRunId: options.pauseForApproval.subAgentRunId,
                toolNames: Object.keys(runTools),
                toolPermissionKeys: Object.fromEntries(
                    Object.keys(runTools).flatMap((name) => {
                        const key = toolResult.permissionKeys[name];

                        return key === undefined ? [] : [[name, key]];
                    }),
                ),
            };

            // The card names each MCP call by its real server and tool, as an interactive pause's does (`finishRun`). A failed
            // write here or below throws: no snapshot is recorded, and a request without one can never be answered
            // (`claimToolApproval`), so the caller ends the run as failed.
            await stampSavedToolCalls(ctx, { mcpLabels: toolResult.mcpLabels, savedMessages, userId });
            // The run's first pause (0: never resumed) moves it to `awaiting` before the owner is told, or ends it refused.
            const questionPreviews = collectQuestionPreviews(savedMessages, ASK_USER_TOOL_NAME);

            await ctx.runMutation(internal.chat.tool_permissions.recordPendingToolApprovals, {
                approvalIds,
                ...(askUserApprovalIds.length > 0 && { askUserApprovalIds }),
                awaitingInput: holdsOnlyQuestions ? "question" : "approval",
                config: snapshot,
                ...(questionPreviews.length > 0 && { questionPreviews }),
                ...(secretApprovalIds.length > 0 && { secretApprovalIds }),
                subAgentResumedWith: 0,
                threadId,
                userId,
            });
            // The run goes on in its continuation, which reports it, whatever fails here from now on.
            reported = true;
        }

        const finishedAt = Date.now();

        await ctx.runMutation(internal.agent.threads.updateThread, {
            // A worker's status is left as it is, so one archived mid-run stays archived; every other run brings its thread back to active.
            patch: {
                ...(!options.keepThreadStatus && { status: "active" as const }),
                ...(!options.skipUnread && !paused && { lastReplyAt: finishedAt }),
                updatedAt: finishedAt,
            },
            threadId: threadId as Id<"threads">,
        });

        // Memory learns from the answer the run ends on: a goal's interim rounds are not what the user was given.
        const extract = (answer: string): void => {
            if (extractMemory && answer && prompt && servesUser(userId)) {
                void ctx.scheduler.runAfter(0, internal.memory.extract.extractMemories, {
                    assistantResponse: answer.slice(0, 4000),
                    ...(options.botId && { botId: options.botId }),
                    messageAt: promptAt,
                    ...(options.organizationId && { organizationId: options.organizationId }),
                    threadId: threadId as Id<"threads">,
                    // The timezone the run read, UTC when none is set: a change before the job runs does not move its dates.
                    timeZone: resolveTimeZone(prefs.timezone),
                    userId,
                    userMessage: prompt,
                });
            }
        };

        // No goal is reviewed until the run resumes. The prompt is learned from at the pause, as an interactive run's is: the
        // continuation does not have it (the snapshot's `memory` flag tells it to extract only what is steered into it).
        if (paused) {
            extract(text);

            return { costMicrodollars: first.priced, paused: true, text, threadId, totalTokens: result.totalUsage?.totalTokens };
        }

        if (!options.goal) {
            extract(text);
            const stopped = (await shouldStop?.()) === true;

            // A stop writes no run event, as a chat's stop does not.
            if (!stopped) {
                await recordEnd("succeeded");
            }

            reportEnd(stopped ? "stopped" : "completed");

            const request = lastRequest?.get();
            const messageId = savedMessages?.at(-1)?._id;

            return {
                costMicrodollars: first.priced,
                ...(request && messageId !== undefined && { lastRequest: { messageId, request } }),
                text,
                threadId,
                totalTokens: result.totalUsage?.totalTokens,
            };
        }

        const goalText = options.goal.text;
        const outcome = await runHeadlessGoalRounds({
            charge: async () => await ctx.runMutation(internal.chat.goals.internal.chargeGoalRound, { userId }),
            first,
            goal: { ...options.goal },
            review: async ({ round, transcript }) =>
                await reviewRound({ ctx, gateway: gatewayFetch(ctx), goal: goalText, round, rules: modelFilterRules, threadId, transcript, userId }),
            // A further round continues this run, so it reads the run's own turns: only the first generation starts fresh.
            // A round's instruction is the app's, like the interactive goal's continuation (`GOAL_CONTINUATION_AGENT`).
            runRound: async (instruction) =>
                settle(await thread.generateText({ ...generateArgs, prompt: appWrittenPrompt(instruction) } as never).catch(wakeOnFailure)),
            startedAt,
            stopped: shouldStop,
        });

        extract(outcome.result.text);

        // A stop writes no run event. A reviewer that failed leaves the goal unconfirmed, so that run failed; the limits and `met` finished it.
        if (outcome.ended === "review_failed") {
            await recordEnd("failed");
            reportEnd("failed");
        } else if (outcome.ended === "user") {
            reportEnd("stopped");
        } else {
            await recordEnd("succeeded");
            reportEnd("completed");
        }

        return {
            costMicrodollars: outcome.costMicrodollars || undefined,
            goal: { ended: outcome.ended, reason: outcome.reason, rounds: outcome.rounds },
            text: outcome.result.text,
            threadId,
            totalTokens: outcome.totalTokens,
        };
    } catch (error) {
        // Any failure after the thread exists ends the run as failed, whichever step threw: a generation's error, or a write after it.
        if (endedThread !== undefined) {
            await recordHeadlessEnd(ctx, replyKey, endedThread, "failed");
        }

        reportEnd("failed");

        throw error;
    } finally {
        await closeMCPClients(toolResult.mcpClients);
    }
};
