/**
 * One user turn in a group chat: decide who speaks, then run each speaker as a
 * full agent run — that participant's instructions, model and tools — one after
 * the other into the SAME `persistentChunks` stream. A `speaker` marker chunk
 * opens each reply, so the client can say who is talking.
 *
 * Entry points, both called from `chat/execute.ts`:
 *
 * - `runGroupTurn` — a new user message in a group thread (`runStreamingAgent`).
 * - `continueGroupAfterToolApproval` — a participant paused on an `ask` tool;
 *   its snapshot names the participant and the speakers still queued, so the
 *   continuation resumes it and then lets the rest of the turn run.
 *
 * Cost is bounded by `MAX_SPEAKERS_PER_TURN` whatever the router or the
 * mentions asked for, plus one small routing call in supervisor mode. The
 * structured modes (`parallel`, `debate`) plan role-carrying steps instead,
 * bounded by `MAX_STEPS_PER_TURN`; their replies still run one after the other
 * into the one stream — "parallel" means independent (a speaker never sees the
 * others' answers to the same message), not concurrent. Every
 * model call goes through the gateway, so usage and billing are recorded per
 * speaker exactly as for a single-agent run.
 *
 * Speaker k > 1 continues from speaker k-1's last row with `forceNewOrder`, the
 * mechanism a tool-approval continuation uses: its reply is a new UI message on
 * the same branch, not a sibling of the first reply (which would read as a
 * regenerate).
 */
import { isDefaultChatModel } from "@neore/ai/constants";
import type { MCPClient } from "@ai-sdk/mcp";
import { MODEL_LOOKUP, type ModelFilterRules } from "@neore/ai/models";
import type { ModelMessage } from "ai";
import { generateText, Output } from "ai";
import z from "zod/v4";

import { LunoraError } from "lunorash/server";

import { internal } from "../../_generated/internal";
import { withSensitiveTerms } from "../lib/sensitive-terms-model";
import type { Id } from "../../_generated/dataModel";
import type { ActionCtx } from "../../_generated/server";
import type { ResearchDepth } from "../../agent/client/create-tool";
import { MAX_ATTACHED_FILES } from "../../agent/file-attach-claim";
import { policyOrganizationOf } from "../../auth/lib/run-settings";
import { callOnShard } from "../../lib/cross-shard";
import { streamLogger } from "../../lib/logger";
import { gatewayFetch, type ServiceFetch } from "../../lib/services";
import { onUserShard } from "../lib/daily-limit";
import { defaultModelUnderRules, getUtilityModel, readsImagesAndCallsTools } from "../../lib/utility-model";
import { readSensitiveTermMask } from "../lib/sensitive-terms-read";
import { resolveReasoningEffort, resolveSkillModel } from "../../skills/slash-command";
import type { AwaitingInput, RunContext } from "../lib/agent-run";
import {
    afterRun,
    AgentRunError,
    buildRunStreamArgs,
    loadModelFilterRules,
    resolveBackupModelIds,
    endStoppedRun,
    finishRun,
    loadRunContext,
    resolveRunModel,
    threadPolicySpace,
    resumeApprovedRun,
    discardRunSecrets,
    setDispatchOrigin,
    setRunOrganizationId,
    setRunReplyKey,
    setRunStartedBy,
    setResearchDepth,
    setThreadStatus,
    toResearchDepth,
} from "../lib/agent-run";
import { offerLoadedToolsEachStep } from "../lib/tool-discovery";
import { buildAgentTools } from "../lib/agent-tools";
import { getMaxSteps } from "../lib/auto-continue";
import { effortOnSavedModel } from "../lib/reasoning-options";
import getAgent from "../lib/get-agent";
import { closeMCPClients } from "../lib/mcp-tools";
import { type LoopFinding, type RepeatedCallGuard, repeatedCallGuard } from "../lib/repeated-call-guard";
import { createLiveToolCalls } from "../lib/live-tool-calls";
import { pipeToPersistentChunks, type PipedStream, stopWhenStopped, toolProgressSink } from "../lib/persist-stream";
import { writeLoopStopNotice } from "../loop-stop";
import { reportRunEnd } from "../../usage/run-analytics";
import { countsOfRows, type RunEnding, type RunFacts } from "../../usage/run-analytics-logic";
import type { SavedRowLike } from "../../usage/activity-logic";
import type { SearchMode } from "../lib/tool-builder";
import type { ToolRunConfig } from "../lib/tool-run-config";
import type { AskUserQuestionAnswer } from "../tools/ask-user-constants";
import type { GroupHistoryRow, GroupParticipantInfo } from "./logic";
import {
    buildGroupSystemContext,
    buildLabelledHistory,
    buildResumedHistory,
    buildRoleContext,
    buildRouterPrompt,
    enforceSpeakerCap,
    enforceStepCap,
    extractMentions,
    MAX_SPEAKERS_PER_TURN,
    nextRoundRobin,
    parseRoutingDecision,
    planTurn,
    remainingSpeakerBudget,
} from "./logic";
import type { DispatchOrigin } from "../../sub-agents/logic";
import type { GroupChatMode, GroupRunSnapshot, GroupStep } from "./validators";

/** The routing call is small; past this the turn falls back rather than stalls. */
const ROUTER_TIMEOUT_MS = 15_000;

interface GroupParticipantRun extends GroupParticipantInfo {
    config?: {
        additionalTools?: string[];
        disabledTools?: string[];
        preferredModel?: string;
        reasoningEffort?: number;
        searchMode?: string;
    };
    instructions: string;
}

export interface GroupRunConfig {
    debateRounds?: number;
    mode: GroupChatMode;
    participants: GroupParticipantRun[];
    stopRequestedAt?: number;
    synthesizerSkillId?: string;
}

/**
 * What a turn still has to run: bare speakers (supervisor, round-robin,
 * mention-only, and any `@mention`) or role-carrying steps (parallel, debate).
 */
type TurnQueue = { kind: "speakers"; queue: string[] } | { kind: "steps"; steps: GroupStep[] };

/** Where the queue stands when a speaker starts — recorded in its approval snapshot. */
interface QueuePosition {
    continueFromMessageId: string | undefined;
    /** The replies still planned after this one. */
    remaining: TurnQueue;
    spokenSkillIds: string[];
    /** This reply's role, in the structured modes. */
    step?: GroupStep;
}

/** The subset of `runStreamingAgent`'s input a group turn reads. */
export interface GroupTurnInput {
    isAnonymous: boolean;
    messageId: string;
    organizationId?: string;
    /** What started the turn; unset reads as the user's own chat. */
    origin?: DispatchOrigin;
    streamId: string;
    streamingConfig: {
        customSystemPrompt?: string;
        mcpServerNames?: string[];
        model: string;
        reasoningEffort?: number;
        researchDepth?: string;
        searchMode?: string;
        shouldAutoContinue?: boolean;
    };
    threadId: string;
    userId: string;
    userPrompt?: string;
}

/** What every speaker of one turn shares: the user's settings and the turn's extra context. */
interface TurnContext {
    agentPrefs: { autoMediaEnrichment?: boolean };
    baseModel: string;
    /** Memory, knowledge base, project and thread instructions — appended to each speaker's system prompt. */
    extraContext: string[];
    /** The files the user message attaches, kept in a pause's snapshot so the turn's later speakers get the same project rules. */
    fileIds: string[] | undefined;
    isAnonymous: boolean;
    mcpServerNames: string[] | undefined;
    organizationId: string | undefined;
    /** What started the turn, for a speaker's dispatch to a worker to carry. */
    origin: DispatchOrigin;
    participants: GroupParticipantRun[];
    /** The group thread's stored organization, else the run's, which caps each speaker's tools. */
    permissionOrganizationId: string | null;
    prefs: RunContext["prefs"];
    /** The user message the turn answers. */
    promptMessageId: string;
    /** Captured from the first speaker's context — the prompt with its attachments. */
    promptMessages: ModelMessage[] | undefined;
    reasoningEffort: { message?: number; thread?: number };
    /** The reply the turn belongs to (`ToolRunConfig.replyKey`): its first stream, kept through every pause. */
    replyKey: string;
    researchDepth: ResearchDepth;
    /** The model the thread still names, which may be a retired id `baseModel` is the successor of. */
    savedModel: string | undefined;
    searchMode: string;
    shouldAutoContinue: boolean;
    /** Who started the turn: the user it runs as, or on a resumed turn the one its snapshot names (`ToolCtx.startedBy`). */
    startedBy: string | undefined;
    streamId: string;
    /** The project of the team notes block in `extraContext`, for a paused speaker's snapshot. */
    teamNotesProjectId?: string;
    threadId: string;
    turnStartedAt: number;
    userId: string;
    userProviderKeys: RunContext["userProviderKeys"];
}

/** The participants' public face — never their instructions. */
const toInfo = (participants: ReadonlyArray<GroupParticipantRun>): GroupParticipantInfo[] =>
    participants.map(({ description, name, skillId, slug }) => {
        return { description, name, skillId, slug };
    });

const loadHistory = async (ctx: Pick<ActionCtx, "runQuery">, threadId: string, userId: string): Promise<GroupHistoryRow[]> =>
    await ctx.runQuery(internal.chat.group.functions.getGroupHistory, { threadId, userId });

/**
 * Ask the router who should answer. Any failure — timeout, unreadable output,
 * nobody picked — is an empty list; the caller falls back to the rotation.
 */
export const routeSpeakers = async (args: {
    /** The calling action, which reads the person's sensitive terms. */
    ctx: Pick<ActionCtx, "runQuery">;
    /** The calling action's gateway binding. */
    gateway: ServiceFetch;
    history: ReadonlyArray<GroupHistoryRow>;
    /** Reads the user's model filter rules, which the router model must satisfy; run inside the failure boundary. */
    loadRules: () => Promise<ModelFilterRules>;
    participants: ReadonlyArray<GroupParticipantInfo>;
    threadId: string;
    userId: string;
}): Promise<string[]> => {
    const { gateway, history, loadRules, participants, threadId, userId } = args;

    if (participants.length === 1) {
        return participants.map((p) => p.skillId);
    }

    try {
        // The rules read is under the same deadline as the routing call: a stalled read falls back to the rotation.
        let timer: ReturnType<typeof setTimeout> | undefined;
        // The sensitive-terms read shares the deadline too: a stalled read must not hold the turn before the rotation.
        const [rules, mask] = await Promise.race([
            Promise.all([loadRules(), readSensitiveTermMask(args.ctx, userId)]),
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => {
                    reject(new Error("Reading the model filter rules ran out of time"));
                }, ROUTER_TIMEOUT_MS);
            }),
        ]).finally(() => {
            clearTimeout(timer);
        });
        const model = withSensitiveTerms(await getUtilityModel(gateway, { rules, threadId, userId }), mask);
        const result = await generateText({
            abortSignal: AbortSignal.timeout(ROUTER_TIMEOUT_MS),
            model,
            output: Output.object({ schema: z.object({ speakers: z.array(z.string()) }) }),
            prompt: buildRouterPrompt({ cap: MAX_SPEAKERS_PER_TURN, history, mask, participants }),
        });

        return parseRoutingDecision(result.output, participants);
    } catch (error) {
        streamLogger.warn("[GroupChat] Routing failed, falling back to rotation", error);

        return [];
    }
};

const lastSpeakerOf = (history: ReadonlyArray<GroupHistoryRow>): string | undefined =>
    history.findLast((row) => row.speakerSkillId !== undefined)?.speakerSkillId;

/**
 * Run ONE participant into the turn's stream. Returns whether it paused on a
 * tool approval or was stopped (either ends the turn) and the id of its last
 * saved row — where the next speaker continues from. A stop saves the reply
 * the speaker still owed before the model call is aborted (`endStoppedRun`).
 */
const runSpeaker = async (
    ctx: ActionCtx,
    turn: TurnContext,
    speaker: GroupParticipantRun,
    position: QueuePosition,
): Promise<{
    awaitingInput?: AwaitingInput;
    lastMessageId: string | undefined;
    /** The repeated-call loop that ended this speaker's reply, when its guard ended it. */
    looped?: LoopFinding;
    paused: boolean;
    stopped: boolean;
}> => {
    let mcpClients: MCPClient[] = [];
    let measured: Pick<RunFacts, "effort" | "model"> = { model: turn.baseModel };
    let savedRows: () => ReadonlyArray<SavedRowLike> = () => [];
    let waits = false;
    // Each speaker is a run of its own for product analytics. On a resumed turn `userId` is the owner; the run is its starter's.
    const reportEnd = (outcome: RunEnding): void => {
        reportRunEnd(ctx.scheduler as never, turn.startedBy ?? turn.userId, {
            ...measured,
            ...countsOfRows(savedRows()),
            feature: "group",
            organizationId: turn.permissionOrganizationId,
            outcome,
        });
    };

    try {
        // The rules of the thread's space, the organization's model list included (a speaker is one run of the chat).
        const modelFilterRules = await loadModelFilterRules(ctx, turn.userId, await threadPolicySpace(ctx, turn.threadId, turn.organizationId));
        const skillModel = resolveSkillModel(turn.baseModel, speaker.config?.preferredModel, (id) => MODEL_LOOKUP.get(id), turn.isAnonymous);
        // The Workers AI default cannot keep to a region rule: a user with one runs on a default their rules allow.
        const model = isDefaultChatModel(skillModel) ? defaultModelUnderRules(skillModel, modelFilterRules, readsImagesAndCallsTools) : skillModel;
        const searchMode = (speaker.config?.searchMode ?? turn.searchMode) as SearchMode;
        const { allowTools, customProvider, leanTools } = await resolveRunModel(ctx, model, turn.userId, modelFilterRules);

        const toolResult = allowTools
            ? await buildAgentTools(ctx, {
                  // The group turn runs inside the admitted stream (`runGroupTurn`, after `streamRunThread`).
                  admittedRun: true,
                  autoMediaEnrichment: turn.agentPrefs.autoMediaEnrichment,
                  ...(leanTools && { lean: true }),
                  mcpProgress: toolProgressSink(ctx, turn.streamId),
                  mcpServerNames: turn.mcpServerNames,
                  model,
                  // No threadId here: the group thread's stored organization, else the run's, caps the speaker's tools.
                  organizationId: turn.permissionOrganizationId,
                  ...(turn.origin === "outside_agent" && { origin: turn.origin }),
                  // The group thread's mode governs every speaker's tools; a speaker has no thread of its own.
                  permissionModeThreadId: turn.threadId,
                  // On a resumed turn `userId` is the owner; the mode is the one the starter of the turn gets. A snapshot with no starter
                  // names none (no `full`), as in `agent-run.ts`: a collaborator's turn may predate the field, so the owner is not assumed.
                  permissionModeUserId: turn.startedBy ?? "",
                  searchMode,
                  skillTools: speaker.config ? { additionalTools: speaker.config.additionalTools, disabledTools: speaker.config.disabledTools } : undefined,
                  userId: turn.userId,
              })
            : {
                  deferred: [],
                  mcpClients: [],
                  mcpLabels: {},
                  mcpServerNames: [],
                  mcpToolFingerprints: {},
                  mcpToolOrigins: {},
                  permissionKeys: {},
                  repeatable: [],
                  tools: {},
              };

        mcpClients = toolResult.mcpClients;

        setResearchDepth(ctx, turn.researchDepth);
        setDispatchOrigin(ctx, turn.origin);
        setRunStartedBy(ctx, turn.startedBy);
        // Per reply, not per group thread: a site's check is asked about once in this reply, and again in the next.
        setRunReplyKey(ctx, turn.replyKey);
        setRunOrganizationId(ctx, turn.permissionOrganizationId);

        const backupModelIds = await resolveBackupModelIds(ctx, turn.userId, turn.prefs.backupModels, model, modelFilterRules);
        const agent = await getAgent(model, {
            backupModelIds,
            customProvider,
            gateway: gatewayFetch(ctx),
            language: turn.prefs.language,
            location: turn.prefs.location,
            maxSteps: getMaxSteps(turn.shouldAutoContinue),
            modelFilterRules,
            personalization: turn.prefs.personalization,
            searchMode,
            skillContext: { config: speaker.config, instructions: speaker.instructions },
            threadId: turn.threadId,
            timezone: turn.prefs.timezone,
            tools: toolResult.tools,
            userId: turn.userId,
            userProviderKeys: turn.userProviderKeys,
        });

        // Saved rows carry the participant's name from the first write.
        agent.options.name = speaker.name;

        const participants = toInfo(turn.participants);
        const isFirstSpeaker = position.continueFromMessageId === undefined;
        const independent = position.step?.role === "independent";

        // Every speaker reads the shared history labelled for ITSELF: its own
        // replies as `assistant`, everyone else's as named, data-wrapped input.
        agent.options.contextHandler = async (handlerCtx, { inputPrompt }) => {
            if (isFirstSpeaker && inputPrompt.length > 0) {
                turn.promptMessages = inputPrompt;
            }

            const rows = await loadHistory(handlerCtx, turn.threadId, turn.userId);

            return buildLabelledHistory(rows, speaker.skillId, turn.promptMessages ? { id: turn.promptMessageId, messages: turn.promptMessages } : undefined, {
                independent,
            });
        };

        const system = [
            agent.options.instructions ?? "",
            buildGroupSystemContext(speaker, participants),
            position.step ? buildRoleContext(position.step) : "",
            ...turn.extraContext,
        ]
            .filter(Boolean)
            .join("\n\n");
        const reasoningEffort = effortOnSavedModel(
            model,
            speaker.config?.preferredModel ? undefined : turn.savedModel,
            resolveReasoningEffort({
                messageEffort: turn.reasoningEffort.message,
                skillEffort: speaker.config?.reasoningEffort,
                threadEffort: turn.reasoningEffort.thread,
            }),
        );

        measured = { model, ...(reasoningEffort !== undefined && { effort: reasoningEffort }) };

        const streamTextArgs: Record<string, unknown> = {
            ...buildRunStreamArgs({
                backupModelIds,
                hasTools: Object.keys(toolResult.tools).length > 0,
                model,
                reasoningEffort,
                shouldAutoContinue: turn.shouldAutoContinue,
            }),
            system,
            ...(isFirstSpeaker ? { promptMessageId: turn.promptMessageId } : { forceNewOrder: true, promptMessageId: position.continueFromMessageId }),
        };

        offerLoadedToolsEachStep(streamTextArgs, Object.keys(toolResult.tools), toolResult.deferred);

        await ctx.runMutation(internal.chat.streaming.persistent.library.addChunk, {
            final: false,
            speaker: { name: speaker.name, skillId: speaker.skillId },
            streamId: turn.streamId as Id<"persistentStreams">,
            text: "",
        });

        // Aborted only after a stop's reply is saved (`stoppedAt` below).
        const stopping = new AbortController();

        streamTextArgs.abortSignal = stopping.signal;
        // The repeated-call guard ends a looping group turn too (`chat/execute.ts` has the chat runner's notice). A speaker it ends
        // closes the whole turn (`runQueue`), not only its own reply.
        const loopGuard = repeatedCallGuard();

        streamTextArgs.stopWhen = [
            ...stopWhenStopped(ctx, turn.streamId, getMaxSteps(turn.shouldAutoContinue)),
            (options: Parameters<RepeatedCallGuard["stop"]>[0]) => loopGuard.stop(options),
        ];

        // Admitted by the stream this turn runs on (`streamRunThread`): the context is read without a proof.
        const result = await agent.streamText(ctx, { threadId: turn.threadId, userId: turn.userId }, streamTextArgs as never, {
            admittedRun: true,
            saveStreamDeltas: false,
        });

        savedRows = () => result.savedMessages ?? [];

        const timingStart = Date.now();
        const markSpeaker = async (messageIds: string[]) => {
            if (messageIds.length > 0) {
                await ctx.runMutation(internal.chat.group.functions.markSpeakerMessages, {
                    agentName: speaker.name,
                    messageIds,
                    skillId: speaker.skillId,
                    threadId: turn.threadId,
                    userId: turn.userId,
                });
            }
        };
        // Timing only: memory is not extracted from group turns — the exchange
        // is several participants' voices, not the user talking to one assistant.
        const recordRun = async (firstTokenTime: number | undefined) => {
            await afterRun(ctx, {
                extractMemory: false,
                firstTokenTime,
                prompt: "",
                savedMessages: result.savedMessages,
                skill: { id: speaker.skillId, name: speaker.name },
                // A group run builds its own context and never reads a stored summary, so it schedules none.
                summarizeThread: false,
                threadId: turn.threadId,
                ...(turn.prefs.timezone && { timeZone: turn.prefs.timezone }),
                timingStart,
                userId: turn.userId,
            });
        };

        // A stop ends the turn here, with the reply this speaker still owed saved and stamped as its own.
        const stoppedAt = async (error: unknown) => {
            const stoppedIds = await endStoppedRun(ctx, error, {
                agentName: speaker.name,
                // A later speaker runs under `forceNewOrder`: its reply takes its own order, as a continuation does.
                continuation: !isFirstSpeaker,
                order: result.order,
                promptMessageId: result.promptMessageId,
                result,
                stop: stopping,
                streamId: turn.streamId,
                threadId: turn.threadId,
                userId: turn.userId,
            });

            await markSpeaker([...stoppedIds, ...(result.savedMessages ?? []).map((m) => m._id as string)]);

            // What the speaker finished before the stop is a reply like any other on the usage page.
            await recordRun(undefined);
            reportEnd("stopped");

            return { lastMessageId: undefined, looped: undefined, paused: false, stopped: true };
        };
        let piped: PipedStream;

        try {
            piped = await pipeToPersistentChunks(ctx, turn.streamId, result.fullStream, {
                liveCalls: createLiveToolCalls(toolProgressSink(ctx, turn.streamId), { labels: toolResult.mcpLabels }),
            });
        } catch (error) {
            return await stoppedAt(error);
        }

        const { firstTokenTime, pending, unsaved } = piped;

        await result.consumeStream();

        const savedIds = (result.savedMessages ?? []).map((m) => m._id as string);

        await markSpeaker(savedIds);

        const snapshot: ToolRunConfig = {
            autoMediaEnrichment: turn.agentPrefs.autoMediaEnrichment ?? false,
            ...(turn.origin === "outside_agent" && { dispatchOrigin: turn.origin }),
            group: groupSnapshot(turn, speaker.skillId, position),
            instructions: system,
            mcpServerNames: toolResult.mcpServerNames,
            mcpToolFingerprints: toolResult.mcpToolFingerprints,
            mcpToolOrigins: toolResult.mcpToolOrigins,
            measured: { ...countsOfRows(result.savedMessages ?? []), feature: "group" },
            model,
            reasoningEffort,
            replyKey: turn.replyKey,
            researchDepth: turn.researchDepth,
            searchMode,
            shouldAutoContinue: turn.shouldAutoContinue,
            ...(turn.startedBy !== undefined && { startedBy: turn.startedBy }),
            ...(turn.teamNotesProjectId && { projectId: turn.teamNotesProjectId }),
            toolNames: Object.keys(toolResult.tools),
            toolPermissionKeys: toolResult.permissionKeys,
        };

        let paused: boolean;
        let awaitingInput: AwaitingInput | undefined;

        try {
            ({ awaitingInput, paused } = await finishRun(ctx, {
                keepOpenUnlessPaused: true,
                mcpLabels: toolResult.mcpLabels,
                pending,
                savedMessages: result.savedMessages,
                snapshot,
                streamId: turn.streamId,
                threadId: turn.threadId,
                unsaved,
                userId: turn.userId,
            }));
        } catch (error) {
            return await stoppedAt(error);
        }

        waits = paused;

        // A loop the guard ended closes with its line; a speaker that paused again has no finished reply yet.
        const looped = paused ? undefined : loopGuard.finding;

        await writeLoopStopNotice(ctx, {
            finding: looped,
            savedMessages: result.savedMessages,
            streamId: turn.streamId,
            threadId: turn.threadId,
            userId: turn.userId,
        });
        await recordRun(firstTokenTime);

        if (!paused) {
            reportEnd("completed");
        }

        return { awaitingInput, lastMessageId: savedIds.at(-1), looped, paused, stopped: false };
    } catch (error) {
        // Nothing above throws once the speaker is reported as finished or stopped; one that waits is reported by its continuation.
        if (!waits) {
            reportEnd("failed");
        }

        throw error;
    } finally {
        await closeMCPClients(mcpClients);
    }
};

const groupSnapshot = (turn: TurnContext, skillId: string, position: QueuePosition): GroupRunSnapshot => {
    const { remaining } = position;

    return {
        baseModel: turn.baseModel,
        // Within the snapshot's cap, as `loadRunContext` reads them.
        ...(turn.fileIds && turn.fileIds.length > 0 && { fileIds: turn.fileIds.slice(0, MAX_ATTACHED_FILES) }),
        isAnonymous: turn.isAnonymous,
        ...(turn.organizationId && { organizationId: turn.organizationId }),
        queue: remaining.kind === "speakers" ? remaining.queue : remaining.steps.map((step) => step.skillId),
        skillId,
        spokenSkillIds: position.spokenSkillIds,
        ...(position.step && { step: position.step }),
        ...(remaining.kind === "steps" && { steps: remaining.steps }),
        turnStartedAt: turn.turnStartedAt,
    };
};

/**
 * The replies a turn may still run after `spoken`: speakers deduped against who
 * already spoke and cut to the speaker cap; steps cut to the step cap (a
 * debater speaks once per round, so steps are never deduped).
 */
const boundedQueue = (plan: TurnQueue, spoken: ReadonlyArray<string>): TurnQueue =>
    plan.kind === "steps"
        ? { kind: "steps", steps: enforceStepCap(plan.steps, spoken.length) }
        : {
              kind: "speakers",
              queue: enforceSpeakerCap(
                  plan.queue.filter((id) => !spoken.includes(id)),
                  remainingSpeakerBudget(spoken.length),
              ),
          };

/** Take the next reply off the queue: its speaker, its role, and what is left. */
const shiftQueue = (queue: TurnQueue): { next: { skillId: string; step?: GroupStep } | undefined; rest: TurnQueue } => {
    if (queue.kind === "steps") {
        const [step, ...steps] = queue.steps;

        return { next: step && { skillId: step.skillId, step }, rest: { kind: "steps", steps } };
    }

    const [skillId, ...rest] = queue.queue;

    return { next: skillId === undefined ? undefined : { skillId }, rest: { kind: "speakers", queue: rest } };
};

const isQueueEmpty = (queue: TurnQueue): boolean => (queue.kind === "steps" ? queue.steps : queue.queue).length === 0;

/**
 * Takes the daily Text unit for a speaker after the first. `/chat/start` charged the turn's first reply; each further one is a
 * full agent run of its own. The unit is taken on the paying user's own shard: this turn runs on the thread owner's, so a charge
 * made here would draw on the owner's counter for the member.
 */
const takeFurtherSpeakerUnit = async (ctx: ActionCtx, turn: TurnContext): Promise<boolean> => {
    const chargeArgs = { kind: "Text" as const, organizationId: turn.organizationId, userId: turn.userId };

    return onUserShard(turn.userId)
        ? await ctx.runMutation(internal.chat.daily_charge.chargeDailyUnit, chargeArgs)
        : await callOnShard(internal.chat.daily_charge.chargeDailyUnit, chargeArgs, { shardKey: turn.userId });
};

/**
 * Run `queue` in order until it is empty, the per-turn cap is reached, the
 * user pressed stop, or a speaker paused for an approval. Closes the stream
 * unless a pause already did.
 */
const runQueue = async (
    ctx: ActionCtx,
    turn: TurnContext,
    start: { continueFromMessageId: string | undefined; plan: TurnQueue; spokenSkillIds: string[] },
): Promise<void> => {
    const spoken = [...start.spokenSkillIds];
    let queue = boundedQueue(start.plan, spoken);
    let continueFrom = start.continueFromMessageId;
    // The end the closing chunk records: none for a stop (a stopped run writes no event). A quota that ends the turn after a reply was
    // delivered still succeeds: that reply went out, and the stream closes as done.
    let runEnd: "succeeded" | "failed" | undefined = "succeeded";

    while (!isQueueEmpty(queue)) {
        const { next, rest } = shiftQueue(queue);

        queue = rest;

        const speaker = next ? turn.participants.find((p) => p.skillId === next.skillId) : undefined;

        if (!next || !speaker) {
            continue;
        }

        // Checked between speakers: the one already talking always finishes.
        if (
            spoken.length > 0 &&
            (await ctx.runQuery(internal.chat.group.functions.isGroupStopRequested, { since: turn.turnStartedAt, threadId: turn.threadId }))
        ) {
            runEnd = undefined;

            break;
        }

        if (spoken.length > 0 && !(await takeFurtherSpeakerUnit(ctx, turn))) {
            streamLogger.debug("[GroupChat] Daily limit reached; ending the turn early", { spoken: spoken.length, threadId: turn.threadId });

            break;
        }

        spoken.push(speaker.skillId);

        const { awaitingInput, lastMessageId, looped, paused, stopped } = await runSpeaker(ctx, turn, speaker, {
            continueFromMessageId: continueFrom,
            remaining: queue,
            spokenSkillIds: spoken,
            ...(next.step && { step: next.step }),
        });

        if (paused) {
            // `finishRun` closed the stream; the approval's continuation picks up
            // this speaker and the rest of `queue` from the snapshot. The thread waits for its owner.
            await setThreadStatus(ctx, turn.threadId, "active", { awaitingInput });

            return;
        }

        if (stopped) {
            // The stop ended the stream and the thread's run; no further speaker.
            return;
        }

        if (looped !== undefined) {
            // The repeated-call guard ended this speaker's reply, and its notice is written: the turn ends here, with no further
            // speaker, but closes normally (below), as a finished turn does.
            break;
        }

        continueFrom = lastMessageId ?? continueFrom;
    }

    // Every way past the speaker loop that is not a pause lands here and closes the stream. The end it records is `runEnd`: a stop
    // records none, and the rest (a quota refusal after a delivered reply, and the repeated-call guard's stop included) succeed.
    await closeGroupTurnStream(ctx, turn, runEnd);

    await setThreadStatus(ctx, turn.threadId, "active", { replied: true });
    // The turn is over for good (a pause or a stop returned before this): its saved references go with it.
    await discardRunSecrets(ctx, { streamId: turn.streamId, threadId: turn.threadId });

    void ctx.scheduler.runAfter(0, internal.chat.functions.generateFollowupSuggestionsForThread, { threadId: turn.threadId, userId: turn.userId });
};

/** Settings shared by every speaker; memory, knowledge base and project context are read once per turn. */
const loadTurnContext = async (
    ctx: ActionCtx,
    args: {
        baseModel: string;
        config: GroupRunConfig;
        customSystemPrompt?: string;
        /** The files the user's message attaches: the project's rule files applied by pattern match their names. */
        fileIds?: string[];
        isAnonymous: boolean;
        mcpServerNames?: string[];
        messageReasoningEffort?: number;
        organizationId?: string;
        origin: DispatchOrigin;
        promptMessageId: string;
        /** The user's message, for memory and knowledge-base retrieval — absent on a resumed turn. */
        promptText?: string;
        replyKey: string;
        researchDepth: ResearchDepth;
        searchMode: string;
        shouldAutoContinue: boolean;
        startedBy: string | undefined;
        streamId: string;
        threadId: string;
        turnStartedAt: number;
        userId: string;
    },
): Promise<TurnContext> => {
    const { threadId, userId } = args;
    const [agentPrefs, thread] = await Promise.all([
        ctx.runQuery(internal.auth.functions.getAgentModulePreferencesQuery, { userId }),
        ctx.runQuery(internal.agent.threads.getThreadInternal, { threadId: threadId as Id<"threads"> }),
    ]);

    // Refused before any tool is built: without the thread there is no stored organization to cap the speaker's tools by.
    if (!thread) {
        throw new LunoraError("NOT_FOUND", "The group thread no longer exists.");
    }

    const runContext = await loadRunContext(ctx, {
        admittedRun: true,
        customSystemPrompt: args.customSystemPrompt,
        fileIds: args.fileIds,
        organizationId: policyOrganizationOf(thread, args.organizationId),
        promptText: args.promptText,
        researchDepth: args.researchDepth,
        // A turn resumed after an approval runs as the owner: team notes go by the person who started it too.
        ...(args.startedBy !== undefined && { startedBy: args.startedBy }),
        threadId,
        threadLanguage: thread.language,
        userId,
    });
    const teamNotesProjectId = runContext.hasTeamNotes ? runContext.threadSettings?.projectId : undefined;

    return {
        agentPrefs,
        baseModel: args.baseModel,
        // A group turn lists no `auto` files, so the list's cost never takes room from its project text.
        extraContext: runContext.contextPartsWithoutInstructions,
        fileIds: args.fileIds,
        isAnonymous: args.isAnonymous,
        mcpServerNames: args.mcpServerNames,
        organizationId: args.organizationId,
        origin: args.origin,
        participants: args.config.participants,
        // As `readRunPermissionCap` does: the thread's organization, then the one a temporary chat was started in, then the run's.
        permissionOrganizationId: thread.organizationId ?? thread.capOrganizationId ?? args.organizationId ?? null,
        prefs: runContext.prefs,
        promptMessageId: args.promptMessageId,
        promptMessages: undefined,
        reasoningEffort: { message: args.messageReasoningEffort, thread: runContext.threadSettings?.reasoningEffort },
        replyKey: args.replyKey,
        researchDepth: runContext.researchDepth,
        savedModel: runContext.threadSettings?.model,
        searchMode: args.searchMode,
        shouldAutoContinue: args.shouldAutoContinue,
        startedBy: args.startedBy,
        streamId: args.streamId,
        ...(teamNotesProjectId && { teamNotesProjectId }),
        threadId,
        turnStartedAt: args.turnStartedAt,
        userId,
        userProviderKeys: runContext.userProviderKeys,
    };
};

/**
 * The chunk that closes a group turn's stream. `runEnd` is the end it records in the Events log; `undefined` records none, which
 * is what a stop does. A paused turn returns before this is called, so it writes nothing.
 */
export const closeGroupTurnStream = async (
    ctx: Pick<ActionCtx, "runMutation">,
    turn: Pick<TurnContext, "streamId">,
    runEnd: "succeeded" | "failed" | undefined,
): Promise<void> => {
    await ctx.runMutation(internal.chat.streaming.persistent.library.addChunk, {
        final: true,
        ...(runEnd !== undefined && { runEnd }),
        streamId: turn.streamId as Id<"persistentStreams">,
        text: "",
    });
};

/**
 * A new user message in a group thread. Throws on failure; `runStreamingAgent`
 * owns the error handling and closes the stream.
 */
export const runGroupTurn = async (ctx: ActionCtx, input: GroupTurnInput, config: GroupRunConfig): Promise<void> => {
    const turnStartedAt = Date.now();
    const { messageId, streamingConfig, threadId, userId } = input;

    if (config.participants.length === 0) {
        throw new AgentRunError("skill", "None of this group's participants are available. Enable their skills in Settings, or change the participants.");
    }

    // Raw row: a group turn runs on a stream admitted under the thread's lock state (`streamRunThread`).
    const [message] = await ctx.runQuery(internal.agent.messages.getMessagesByIdsUnfiltered, { messageIds: [messageId as Id<"messages">] });
    const promptText = message?.text ?? "";
    const participants = toInfo(config.participants);

    const turn = await loadTurnContext(ctx, {
        baseModel: streamingConfig.model,
        config,
        customSystemPrompt: streamingConfig.customSystemPrompt,
        fileIds: message?.fileIds,
        isAnonymous: input.isAnonymous,
        mcpServerNames: streamingConfig.mcpServerNames,
        messageReasoningEffort: streamingConfig.reasoningEffort,
        organizationId: input.organizationId,
        origin: input.origin ?? "lead",
        promptMessageId: messageId,
        promptText,
        replyKey: input.streamId,
        researchDepth: toResearchDepth(streamingConfig.researchDepth),
        searchMode: streamingConfig.searchMode || "chat",
        shouldAutoContinue: streamingConfig.shouldAutoContinue === true,
        startedBy: userId,
        streamId: input.streamId,
        threadId,
        turnStartedAt,
        userId,
    });

    const history = await loadHistory(ctx, threadId, userId);
    const lastSpeaker = lastSpeakerOf(history);
    // Mentions come from what the user TYPED when the run has it — `message.text`
    // may lead with extracted attachment text.
    const mentions = extractMentions(input.userPrompt ?? promptText, participants);
    const plan = planTurn({
        debateRounds: config.debateRounds,
        lastSpeakerSkillId: lastSpeaker,
        mentions,
        mode: config.mode,
        participants,
        synthesizerSkillId: config.synthesizerSkillId,
    });

    if (plan.kind === "steps" && plan.steps.length > 0) {
        streamLogger.debug("[GroupChat] Turn planned", { mode: config.mode, planned: plan.steps.length, threadId });

        await runQueue(ctx, turn, { continueFromMessageId: undefined, plan, spokenSkillIds: [] });

        return;
    }

    // An empty structured plan (no participants left) falls through to the rotation below.
    let queue: string[] = [];

    if (plan.kind === "fixed") {
        queue = plan.speakers;
    } else if (plan.kind === "route") {
        queue = await routeSpeakers({
            ctx,
            gateway: gatewayFetch(ctx),
            history,
            loadRules: async () => await loadModelFilterRules(ctx, userId, await threadPolicySpace(ctx, threadId, input.organizationId)),
            participants,
            threadId,
            userId,
        });
    }

    if (queue.length === 0) {
        const fallback = nextRoundRobin(participants, lastSpeaker);

        queue = fallback ? [fallback] : [];
    }

    streamLogger.debug("[GroupChat] Turn planned", { mode: config.mode, planned: queue.length, threadId });

    await runQueue(ctx, turn, { continueFromMessageId: undefined, plan: { kind: "speakers", queue }, spokenSkillIds: [] });
};

/**
 * Resume a group turn whose participant paused on a tool approval: finish that
 * participant's run exactly as `continueAfterToolApproval` would, then run the
 * speakers still queued. Throws on failure; the caller closes the stream.
 */
export const continueGroupAfterToolApproval = async (
    ctx: ActionCtx,
    args: {
        answer?: string;
        /** The files an `askUser` answer carries (`lib/ask-user-files.ts`). */
        answerFileIds?: string[];
        answers?: AskUserQuestionAnswer[];
        approvalId: string;
        approved: boolean;
        config: ToolRunConfig & { group: GroupRunSnapshot };
        denyReason?: string;
        streamId: string;
        threadId: string;
        userId: string;
    },
): Promise<void> => {
    const { answer, answerFileIds, answers, approvalId, approved, config, denyReason, streamId, threadId, userId } = args;
    const { group } = config;

    // Participants are re-checked: one that lost access since the pause does
    // not get to finish, and nobody queued after it runs either.
    const groupConfig = (await ctx.runQuery(internal.chat.group.functions.getGroupRunConfig, {
        organizationId: group.organizationId,
        threadId,
        userId,
    })) as GroupRunConfig | null;
    const speaker = groupConfig?.participants.find((p) => p.skillId === group.skillId);

    if (!groupConfig || !speaker) {
        throw new AgentRunError("stale-approval", "Participant is no longer available");
    }

    const resumed = await resumeApprovedRun(
        ctx,
        { answer, answerFileIds, answers, approvalId, approved, config, denyReason, streamId, threadId, userId },
        {
            // Reached only through `continueAfterToolApproval`, after its stream gate.
            admittedRun: true,
            afterSaved: async ({ messageIds, toolResultId }) => {
                await ctx.runMutation(internal.chat.group.functions.markSpeakerMessages, {
                    agentName: speaker.name,
                    messageIds: toolResultId ? [toolResultId, ...messageIds] : messageIds,
                    skillId: speaker.skillId,
                    threadId,
                    userId,
                });
            },
            agentName: speaker.name,
            beforeStream: async () => {
                await ctx.runMutation(internal.chat.streaming.persistent.library.addChunk, {
                    final: false,
                    speaker: { name: speaker.name, skillId: speaker.skillId },
                    streamId: streamId as Id<"persistentStreams">,
                    text: "",
                });
            },
            // The resumed speaker reads the room exactly as it did before the
            // pause: other participants labelled and wrapped as data, its own
            // paused reply intact so the approved call can continue.
            contextHandler: async (handlerCtx, { existingResponses, inputMessages, inputPrompt, recent }) => {
                const rows = await loadHistory(handlerCtx, threadId, userId);

                return [
                    ...buildResumedHistory(rows, speaker.skillId, recent, { independent: group.step?.role === "independent" }),
                    ...inputMessages,
                    ...inputPrompt,
                    ...existingResponses,
                ];
            },
            keepOpenUnlessPaused: true,
        },
    );

    // Paused again, or stopped by the user: either way this turn goes no further.
    if (resumed.paused || resumed.stopped) {
        if (resumed.paused) {
            await setThreadStatus(ctx, threadId, "active", { awaitingInput: resumed.awaitingInput });
        } else {
            await ctx.runMutation(internal.agent.threads.endStoppedPause, { threadId: threadId as Id<"threads"> });
        }

        return;
    }

    const turn = await loadTurnContext(ctx, {
        baseModel: group.baseModel,
        config: groupConfig,
        fileIds: group.fileIds,
        isAnonymous: group.isAnonymous,
        mcpServerNames: config.mcpServerNames,
        organizationId: group.organizationId,
        // The approval snapshot kept what started the turn: a person answering it does not make it the lead's.
        origin: config.dispatchOrigin ?? "lead",
        promptMessageId: resumed.lastMessageId ?? approvalId,
        replyKey: config.replyKey ?? streamId,
        researchDepth: config.researchDepth,
        searchMode: config.searchMode,
        shouldAutoContinue: config.shouldAutoContinue,
        startedBy: config.startedBy,
        streamId,
        threadId,
        turnStartedAt: group.turnStartedAt,
        userId,
    });

    // Without a row to continue from, the next speaker would re-answer the
    // prompt as a sibling reply; closing the turn is the safe reading.
    const remaining: TurnQueue = group.steps ? { kind: "steps", steps: group.steps } : { kind: "speakers", queue: group.queue };

    // A continuation the repeated-call guard ended closes the turn too: no speaker after it.
    await runQueue(ctx, turn, {
        continueFromMessageId: resumed.lastMessageId,
        plan: resumed.lastMessageId && resumed.looped === undefined ? remaining : { kind: "speakers", queue: [] },
        spokenSkillIds: group.spokenSkillIds,
    });
};
