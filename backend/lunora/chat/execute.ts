/**
 * Background Agent Execution Action
 *
 * Runs the full agent loop as a background scheduled action.
 * Survives client disconnects — writes chunks only to the database (persistentChunks table).
 * The LLM Gateway polls for chunks and relays them to the client over SSE.
 *
 * Scheduled by /chat/start for every text streaming request.
 *
 * `continueAfterToolApproval` is the same run resumed after the user answers a
 * `tool-approval-request` (scheduled by `respondToToolApproval` in
 * `chat/tool-permissions.ts`): it rebuilds the run from its `toolApprovalRuns`
 * snapshot, lets the agent execute (or deny) the call, and pipes the
 * continuation into `persistentChunks` exactly like the original run. What the
 * two share lives in `lib/agent-run.ts`.
 */
import { contextMarksChat } from "../agent/others-words-mark";
import { isDefaultChatModel } from "@neore/ai/constants";
import { promptCannotBeQuoted, typedTextOf } from "./lib/attached-text";
import { estimateTokensFromCharacters, hasActiveFilters, MODEL_LOOKUP, parseCustomModelId, resolveRetiredModelId } from "@neore/ai/models";
import { withoutMemoryContext } from "@neore/ai/prompts";
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { internalAction } from "../_generated/server";
import { autoCompactBeforeReply } from "../agent/thread-compaction";
import { connectorSystemLines } from "../agent/connector-state-shape";
import { compactionContextWindow } from "../agent/thread-compaction-logic";
import { streamLogger } from "../lib/logger";
import { notTypedMarksOfMessage } from "../lib/not-typed-text";
import { COMPLETION_MESSAGE_IDS_MAX, SUB_AGENT_TOOL_NAME } from "../sub-agents/logic";
import { findSkillCommand, parseSkillCommand, resolveReasoningEffort, resolveSkillModel } from "../skills/slash-command";
import { effortForRun } from "./lib/reasoning-options";
import { handOffToGoalReview, noteGoalPaused, otherGoalHoldsThread } from "./goals/execute";
import { GOAL_CONTINUATION_AGENT } from "./goals/shared";
import { continueGroupAfterToolApproval, runGroupTurn } from "./group/run";
import {
    afterRun,
    AgentRunError,
    buildRunStreamArgs,
    continuationFailureMessage,
    createRunSteering,
    declareRunTeammateState,
    discardRunSecrets,
    endStoppedRun,
    failRun,
    finishRun,
    isAgentRunError,
    loadRunContext,
    longestContextCharacters,
    mayExtractMemory,
    memoryToCarry,
    readableRunError,
    readResumeInterruptedRuns,
    readRunPlan,
    readUsageLimitPreferences,
    recheckMemoryEachStep,
    resolveBackupModelIds,
    resolveRunModel,
    resumeApprovedRun,
    setDispatchOrigin,
    setResearchDepth,
    setRunOrganizationId,
    setRunReplyKey,
    setRunStartedBy,
    setRunToolSources,
    setRunTurn,
    setThreadStatus,
    stampSavedToolCalls,
} from "./lib/agent-run";
import { buildAgentTools } from "./lib/agent-tools";
import { offerLoadedToolsEachStep } from "./lib/tool-discovery";
import { chargeCompactionCall } from "./lib/compaction-quota";
import { getMaxSteps, getModelContextWindow } from "./lib/auto-continue";
import { type RepeatedCallGuard, repeatedCallGuard } from "./lib/repeated-call-guard";
import { writeLoopStopNotice } from "./loop-stop";
import { RUN_BEAT_MS } from "./lib/interrupted-run";
import { createToolRunMarker } from "./lib/mark-tool-runs";
import { isRunReplaced } from "./lib/run-epoch";
import { gatewayFetch } from "../lib/services";
import getAgent from "./lib/get-agent";
import { loadModelFilterRules, MODEL_FILTER_RULES_UNAVAILABLE_MESSAGE, readOrganizationModelList, withOrganizationModelList } from "./lib/model-filter-rules";
import { defaultModelUnderRules, readsImagesAndCallsTools } from "../lib/utility-model";
import { injectsSkillText } from "./lib/low-risk-approval";
import { closeMCPClientsThenSettle } from "./lib/mcp-tools";
import { createLiveToolCalls } from "./lib/live-tool-calls";
import { labelMcpToolCalls } from "./lib/mcp-tool-labels";
import { isStreamStopped, pipeToPersistentChunks, type PipedStream, STOP_POLL_MS, stopWhenStopped, toolProgressSink } from "./lib/persist-stream";
import { CAP_WRAP_UP_INSTRUCTION, endedOnStepCap } from "./lib/cap-wrap-up";
import { collectApprovalRequestIds } from "./lib/tool-approval-claim";
import { MAX_LENGTH } from "../lib/validators";
import { resolveAutoModel, shouldRouteAuto } from "./lib/auto-model";
import classifyQuery from "./lib/query-classifier";
import detectTaskComplexity, { type TaskAnalysis } from "./lib/task-detector";
import { getToolsForModelAndMode, modelSupportsTools, type SearchMode } from "./lib/tool-builder";
import { getAgentForUser } from "./lib/thread-helpers";
import { vToolRunConfig } from "./lib/tool-run-config";
import { policyOrganizationOf } from "../auth/lib/run-settings";
import { agentPromptKinds, REFUSED_SERVERS_NOTE, resumedSystemContext } from "./lib/system-context-kinds";
import { vAskUserAnswers } from "./tools/ask-user-validators";
import { INSTRUCTION_READ_TOOL, renderInstructionList } from "../projects/rule-files";
import { PROCEDURE_READ_TOOL } from "./lib/person-tools";
import { READ_DOCUMENT_NOTE, READ_DOCUMENT_TOOL } from "../lib/extracted-text";
import { pauseOnRateLimit } from "./lib/pause-run";
import { chatFeatureOf } from "./lib/measured-run";
import { scheduleRepliesUsage } from "./lib/pause-usage";
import { reportRunEnd } from "../usage/run-analytics";
import { countsOfRows, type RunEnding, type RunFacts } from "../usage/run-analytics-logic";
import { runStreamingAgentFields } from "./lib/streaming-run-args";
import { type RunLatch, toolsUnderLatch } from "./lib/run-latch";
import { toUserFacingError } from "./lib/user-facing-error";
import { isTeammateSteerPrompt } from "../lib/guest-text";
import { TEAMMATE_STEERING } from "../env";
import { recordingsIn, statelessPromptWithNote, textBesideNote, voiceNoteTextOf } from "./lib/voice-note";

/** True for whoever reads it: the reply may stand in another person's chat. */
const RUNNER_CLOSED_MESSAGE = "This reply cannot go on: the account it runs for is closed.";

const LATCHED_GROUP_MESSAGE = "This message was added by another person and cannot be answered by a group. Send your own message instead.";

export const runStreamingAgent = internalAction
    .input(runStreamingAgentFields)
    .action(
        async ({
            args: {
                impersonated,
                isAnonymous,
                messageId,
                organizationId,
                origin,
                resume,
                skill: goalSkill,
                streamId,
                streamingConfig,
                systemContext: savedSystemContext,
                threadId,
                userId,
                userPrompt,
            },
            ctx,
        }) => {
            // Everything before the first token is on the user's wait, so the reads
            // that need nothing but the job's own arguments start together, WITH
            // the claim. They are queries: a redelivery that loses the claim reads
            // and discards, and generates nothing.
            const isSkillCommand = goalSkill !== undefined || (userPrompt !== undefined && Boolean(parseSkillCommand(userPrompt)));
            const reads = Promise.all([
                // Full access, or a locked chat the stream was started under (`streamRunThread`).
                ctx.runQuery(internal.chat.streaming.streamRunThread, { streamId: streamId as Id<"persistentStreams">, userId }),
                // Group chat: its participants take the turn (`group/run.ts`) — unless
                // the user invoked one skill directly with `/<slug>`, or this job resumes a
                // paused run, which finishes the one agent's reply even if the chat became a
                // group chat meanwhile (a group turn would answer the prompt a second time).
                isSkillCommand || resume !== undefined
                    ? null
                    : ctx.runQuery(internal.chat.group.functions.getGroupRunConfig, { organizationId, threadId, userId }),
                // Raw row: the stream above was admitted under the thread's lock state (`streamRunThread`).
                ctx.runQuery(internal.agent.messages.getMessagesByIdsUnfiltered, { messageIds: [messageId as Id<"messages">] }),
                ctx.runQuery(internal.auth.functions.getAgentModulePreferencesQuery, { userId }),
                // A resume, a goal's next round and a job that waited in the queue start with nobody signed in.
                ctx.runQuery(internal.organization_security.session_proof.isAccountClosedQuery, { userId }),
            ]);

            // Settled either way below; this only keeps a failed read from being
            // reported as unhandled while the claim is still being awaited.
            reads.catch(() => undefined);

            // Enqueued on the jobs queue, which delivers at least once: only the
            // delivery that claims the stream may generate into it. The job that
            // resumes a run paused on a rate limit (`resume`) claims that pause
            // instead, and learns which row the run continues from.
            let resumedFrom: string | undefined;
            // Which run holds the stream (`lib/run-epoch.ts`): 0 for the first claim, the claim's number for a resume.
            let runEpoch = 0;
            // What the run did before its pauses: the reply rows it saved, the steps it ran, what its usage record needs.
            let before: { replyRowIds: string[]; skill?: { id?: string; name: string }; stepsUsed: number; timeZone?: string } = {
                replyRowIds: [],
                stepsUsed: 0,
            };

            if (resume === undefined) {
                if (!(await ctx.runMutation(internal.chat.streaming.persistent.library.claimStreamRun, { streamId: streamId as Id<"persistentStreams"> }))) {
                    streamLogger.warn(`[BgAgent] Stream ${streamId} already claimed — ignoring a redelivered run`);

                    return;
                }
            } else {
                const claim = await ctx.runMutation(internal.chat.streaming.persistent.library.claimRunResume, {
                    pauseId: resume,
                    streamId: streamId as Id<"persistentStreams">,
                });

                if (!claim) {
                    streamLogger.warn(`[BgAgent] Pause ${resume} of stream ${streamId} is not open — ignoring a resume that lost the claim`);

                    return;
                }

                resumedFrom = claim.from;
                runEpoch = claim.epoch;
                before = claim;
            }

            // The reply's earlier rows, so the run records ONE reply covering them and its own steps. Best-effort: usage is not worth the run.
            const priorRows =
                before.replyRowIds.length > 0
                    ? await ctx
                          .runQuery(internal.agent.messages.getMessagesByIdsUnfiltered, { messageIds: before.replyRowIds as Id<"messages">[] })
                          .then((rows) => rows.filter((row) => row !== null))
                          .catch(() => [])
                    : [];

            const startTime = Date.now();
            let mcpClients: import("@ai-sdk/mcp").MCPClient[] = [];
            // The rows this invocation has saved so far, for a failure that reaches the outer catch before `recordRun`.
            let savedSoFar: () => typeof priorRows = () => [];
            // The work an abort of the model call started: the run does not end before it has landed.
            let settleAbort: () => Promise<void> = async () => undefined;

            const { customSystemPrompt, model: requestedModel, reasoningEffort, statelessMode } = streamingConfig;
            // Reassigned once, when an invoked skill names a preferred model.
            let model = requestedModel;
            // The run for product analytics, once the thread says which space it is in. Cleared when its end is reported, so a write
            // that fails after it does not report the run again.
            let measured: Pick<RunFacts, "effort" | "feature" | "organizationId"> | undefined;
            const reportEnd = (outcome: RunEnding, rows: typeof priorRows): void => {
                if (!measured) {
                    return;
                }

                const facts = measured;

                measured = undefined;
                reportRunEnd(ctx.scheduler as never, userId, { ...facts, ...countsOfRows(rows), model, outcome });
            };
            // Set once the run has saved rows: a run that fails still leaves the record of the calls the quick check approved.
            let stampSavedCalls: (() => Promise<void>) | undefined;
            // The rows of the wrap-up written when the reply spent its step cap (`lib/cap-wrap-up.ts`): usage counts them with the reply.
            let wrapUpRows: typeof priorRows = [];
            // The wrap-up call once it has started: its own placeholder row and abort hook, settled on every exit (`finally`).
            let wrapUpCall: { getPendingMessageId: () => string | undefined; settleAbort: () => Promise<void> } | undefined;
            // Aborted when a newer run took the stream (`onReplaced`) or a sidebar stop ends this one.
            const stopping = new AbortController();
            let beat: ReturnType<typeof setInterval> | undefined;
            let replaced = false;
            // A newer run holds the stream (this one was slow, not dead): it stops without writing anything more.
            const onReplaced = () => {
                if (!replaced) {
                    streamLogger.warn(`[BgAgent] Stream ${streamId} was taken over by a newer run — stopping this one`);
                }

                replaced = true;
                clearInterval(beat);
                stopping.abort();
            };
            const wasReplaced = (error: unknown) => replaced || isRunReplaced(error);
            // The beat of a run that may be resumed after its worker dies (`streaming/persistent/interrupted.ts`). Idempotent.
            const beatOnce = () => {
                ctx.runMutation(internal.chat.streaming.persistent.interrupted.beatRun, {
                    epoch: runEpoch,
                    streamId: streamId as Id<"persistentStreams">,
                }).catch((error: unknown) => {
                    if (isRunReplaced(error)) {
                        onReplaced();

                        return;
                    }

                    // A beat that does not land is not fatal (the next one may), but a run that stops beating is read as dead.
                    streamLogger.warn(`[BgAgent] Stream ${streamId}: a heartbeat failed:`, error);
                });
            };
            const startBeat = () => {
                beat ??= setInterval(beatOnce, RUN_BEAT_MS);
            };
            // Every tool call is marked on the stream until its step is saved: a worker that dies inside one is not resumed,
            // unless the tool is safe to repeat (`repeatable-tools.ts`).
            // Whether a worker death would be answered by a resume: only then must a tool refuse to run without a confirmed mark.
            // A resumed run is resumable by definition (its watchdog chain exists); a first run becomes so when it registers.
            let resumableRun = resume !== undefined;
            const toolRuns = createToolRunMarker(ctx, { epoch: runEpoch, isResumable: () => resumableRun, onReplaced, streamId });

            try {
                streamLogger.debug(`[BgAgent] Starting background agent execution`, {
                    messageId,
                    streamId,
                    threadId,
                });

                // A resumed run beats from the claim on: its setup (MCP, retrieval, memory) can outlast the stale window, and a
                // watchdog that read that silence as a death would resume the run beside itself.
                if (resume !== undefined) {
                    startBeat();
                }

                const [thread, groupConfig, sseMessages, agentModulePrefs, isClosed] = await reads;

                if (isClosed) {
                    throw new AgentRunError("account-closed", RUNNER_CLOSED_MESSAGE);
                }

                // The thread, read with the caller's access checked.
                if (!thread) {
                    // Through `failRun`, not a bare chunk: the thread was set to `running` when the run started,
                    // and only `failRun` takes it back out.
                    await failRun(ctx, { runEpoch, safeMessage: "Thread not found", streamId, threadId, threadStatus: "active" });

                    return;
                }

                measured = {
                    feature: chatFeatureOf(origin),
                    organizationId: policyOrganizationOf(thread, organizationId),
                    ...(reasoningEffort !== undefined && { effort: reasoningEffort }),
                };

                // A reply to a row that holds a teammate's message starts latched (`lib/run-latch.ts`); a take sets it later.
                const latch: RunLatch = { teammate: isTeammateSteerPrompt(sseMessages?.[0]?.message) };

                // A goal's later round was queued with the verdict; one that ended since (a new message, Stop) closes its stream and never runs.
                if (
                    sseMessages?.[0]?.agentName === GOAL_CONTINUATION_AGENT &&
                    !(await ctx.runMutation(internal.chat.goals.internal.closeStaleGoalRound, { messageId, streamId: streamId as Id<"persistentStreams"> }))
                ) {
                    streamLogger.warn(`[BgAgent] Stream ${streamId} belongs to a goal that ended — not run`);

                    return;
                }

                // A goal's next round would run unlatched right after the teammate's text, and a group turn has no latch.
                if (latch.teammate) {
                    await ctx.runMutation(internal.chat.goals.internal.endGoalsForThread, {
                        reason: "unsupported",
                        streamId: streamId as Id<"persistentStreams">,
                        threadId: threadId as Id<"threads">,
                    });

                    if (groupConfig) {
                        await failRun(ctx, { runEpoch, safeMessage: LATCHED_GROUP_MESSAGE, streamId, threadId, threadStatus: "active" });

                        return;
                    }
                }

                if (groupConfig) {
                    // A goal reviews one agent's turns; a group turn has several speakers.
                    // Only the goal this run's own message started: a newer goal (a skill in the same group chat) is not this run's.
                    await ctx.runMutation(internal.chat.goals.internal.endGoalsForThread, {
                        reason: "unsupported",
                        streamId: streamId as Id<"persistentStreams">,
                        threadId: threadId as Id<"threads">,
                    });
                    // Each speaker reports its own run (`runSpeaker`).
                    measured = undefined;
                    await runGroupTurn(
                        ctx,
                        { isAnonymous: isAnonymous === true, messageId, organizationId, origin, streamId, streamingConfig, threadId, userId, userPrompt },
                        groupConfig,
                    );

                    return;
                }

                // A failed preference read answers defaults, not the user's choices: a ZDR, region or provider rule may be
                // hiding behind them, so the run is refused rather than sent out unrestricted.
                if (agentModulePrefs.readFailed === true) {
                    await failRun(ctx, { runEpoch, safeMessage: MODEL_FILTER_RULES_UNAVAILABLE_MESSAGE, streamId, threadId, threadStatus: "error" });

                    return;
                }

                // Get prompt from message
                const message = sseMessages?.[0];
                const prompt = message?.text || "";
                // `saveMessage({ metadata: { fileIds } })` spreads its metadata onto the
                // message row itself (see agent/client/messages.ts), so attachments land
                // in `message.fileIds` — there is no `metadata` column on `messages`.
                const fileIds = message?.fileIds;
                // A voice note is no document: a message with only recordings gets no note about attached documents.
                const attachesDocuments = (fileIds?.length ?? 0) > recordingsIn(message?.message?.content).length;

                // The space the run is in, whose policy applies to the person's settings it reads (`policyOrganizationOf`).
                const policyOrganization = policyOrganizationOf(thread, organizationId);
                // The user's filters with the organization's model list merged in (read for the thread owner's membership): every
                // model this run picks, routes to or falls back on is judged by these. A policy that cannot be read ends the run.
                const runRules = withOrganizationModelList(
                    agentModulePrefs.modelFilterRules ?? {},
                    await readOrganizationModelList(ctx, { organizationId: policyOrganization }, thread.userId ?? userId),
                );

                // Skills: Level 1 metadata for the system prompt, and — for a message
                // starting `/<slug>` — the invoked skill's instructions, model and tool
                // config. The instructions ride on the agent's instructions, so the
                // tool-approval snapshot (which stores the final system prompt) keeps
                // them for a resumed run.
                // Preferences, thread settings, memory, knowledge base and project
                // context need only the prompt — not the skill or the model resolved
                // below — so they load while those do. Awaited with the tools; the
                // catch only marks it handled should a skill error end the run first.
                const runContextPromise = loadRunContext(ctx, {
                    admittedRun: true,
                    customSystemPrompt,
                    fileIds,
                    organizationId: policyOrganization,
                    // This interactive run lists the owner's learned procedures; no other caller of `loadRunContext` does.
                    procedures: true,
                    promptText: prompt,
                    researchDepth: streamingConfig.researchDepth,
                    roleCatalog: true,
                    threadId,
                    threadLanguage: thread.language,
                    userId,
                });

                runContextPromise.catch(() => undefined);

                const skillCommand = goalSkill ?? findSkillCommand(userPrompt, message?.message?.content, prompt);
                const skillRun = await ctx.runQuery(internal.skills.executor.resolveSkillsForRun, {
                    // A bot chat lists and runs only the bot's skill set, when it has one.
                    botThreadId: threadId,
                    organizationId,
                    rawArgs: skillCommand?.rawArgs,
                    skillSlug: skillCommand?.slug,
                    // A builder test-drive thread runs its unsaved draft as the invoked skill.
                    threadId,
                    userId,
                });

                if (skillRun.error) {
                    throw new AgentRunError("skill", skillRun.error);
                }

                const invokedSkill = skillRun.invocation;

                // The one answer the quick check reads: at the first call from the tools below, and from the snapshot a pause leaves.

                // A resumed run goes on from what it wrote under its first prompt: team notes it was given then still count, gone or not.
                const hadTeamNotes = savedSystemContext?.includes("team-notes") === true;
                const untrustedContext = runContextPromise.then((context) => hadTeamNotes || context.untrustedContext || injectsSkillText(skillRun));

                untrustedContext.catch(() => undefined);

                // A live bot keeps its pinned model (`/chat/start`); a skill's preferred model does not replace it.
                const liveBot = thread?.botId ? await ctx.runQuery(internal.bots.functions.getBotForRun, { botId: thread.botId, userId }) : null;

                model = liveBot
                    ? requestedModel
                    : resolveSkillModel(requestedModel, invokedSkill?.config?.preferredModel, (id) => MODEL_LOOKUP.get(id), isAnonymous === true);

                // The model before Auto picks one: a route is always made from it, so a second route starts from the same place.
                const preRouteModel = model;
                // "Auto": this send runs on the one model the gateway's routing picks, named like any other pick below. A bot's or a
                // skill's model stands, and so does a switched thread's agent (`shouldRouteAuto`). A resume continues a reply that
                // already has a model: the one recorded in its job arguments below.
                let routedModel: string | undefined;
                let routedEffort: number | undefined;
                // The plan Auto authorized its route with (the run's organization). The model gate checks the same plan.
                let autoPlan: Awaited<ReturnType<typeof readRunPlan>> | undefined;

                // A goal runs on the model it starts with, every round: its continuation rounds are machine-written and read the
                // goal's saved model, so routing its first round alone would leave the later rounds on another model.
                const routeAuto = async (): Promise<void> => {
                    const routes =
                        resume === undefined &&
                        goalSkill === undefined &&
                        sseMessages?.[0]?.agentName !== GOAL_CONTINUATION_AGENT &&
                        shouldRouteAuto({
                            currentModel: preRouteModel,
                            isAnonymous: isAnonymous === true,
                            pinnedByBotOrSkill: liveBot !== null || Boolean(invokedSkill?.config?.preferredModel),
                            prompt,
                            requestedModel,
                            thread,
                            userId,
                        });

                    if (!routes) {
                        return;
                    }

                    // The route is sized for what the model will receive: the history, the instructions it is given (the agent's
                    // own, the loaded context and the skill's), and the built-in tools. MCP tools are added later and not counted.
                    const fallbackTools = getToolsForModelAndMode(
                        preRouteModel,
                        "chat",
                        invokedSkill?.config
                            ? { additionalTools: invokedSkill.config.additionalTools, disabledTools: invokedSkill.config.disabledTools }
                            : undefined,
                        { autoMediaEnrichment: agentModulePrefs.autoMediaEnrichment },
                    );

                    const route = await resolveAutoModel(ctx, {
                        conversation: async () => {
                            const [history, run, fallbackAgent] = await Promise.all([
                                ctx.runQuery(internal.chat.auto_model_context.getAutoRouteContext, {
                                    ...(organizationId && { organizationId }),
                                    promptMessageId: messageId,
                                    stateless: thread?.statelessMode ?? statelessMode,
                                    threadId: threadId as Id<"threads">,
                                }),
                                runContextPromise,
                                getAgentForUser(ctx, userId, preRouteModel, thread?.language),
                            ]);
                            const systemCharacters =
                                (fallbackAgent.options.instructions ?? "").length + longestContextCharacters(run) + (invokedSkill?.instructions.length ?? 0);

                            return {
                                contextTokens: history.contextTokens + Math.ceil(estimateTokensFromCharacters(systemCharacters)),
                                files: history.files,
                                images: history.images,
                            };
                        },
                        // The thread's own model is the fallback: a send that names another model must not run on it.
                        fallbackModel: thread?.model ?? preRouteModel,
                        filterRules: runRules,
                        plan: async () => {
                            autoPlan = await readRunPlan(ctx, userId, organizationId);

                            return autoPlan;
                        },
                        prompt,
                        threadId,
                        toolCount: Object.keys(fallbackTools).length,
                        userId,
                    });

                    routedModel = route.model;
                    routedEffort = route.effort;
                    model = routedModel;
                };

                // The route is chosen before compaction, so the auto-compact threshold is measured against the window of the
                // model the reply will run on. A compaction that changes the context sends the route through again.
                await routeAuto();

                // Auto-compact (`agent/thread-compaction.ts`): a context past the owner's threshold is compacted before
                // this reply reads it, measured against the window of the model the route picked. A resumed run continues a
                // reply that already read its context.
                if (resume === undefined && !statelessMode) {
                    const compacted = await autoCompactBeforeReply(ctx, {
                        anchorMessageId: messageId as Id<"messages">,
                        // Charged like a manual `/compact` before its first summarising call; a refusal leaves the reply uncompacted.
                        beforeFirstCall: async () => {
                            // The run's plan, organization included: the user's own plan alone would charge an organization's member to the free bucket.
                            const [flags, runPlan] = await Promise.all([
                                ctx.runQuery(internal.auth.functions.getUserAuthFlagsQuery, { userId }),
                                readRunPlan(ctx, userId, organizationId),
                            ]);

                            await chargeCompactionCall(ctx, { _id: userId, isAnonymous: flags.isAnonymous, plan: runPlan.plan, role: flags.role });
                        },
                        // A send's own model (a queued message's pick) does not change the chat's saved one: its run must not compact
                        // the chat earlier than the saved model would. A bot, a switched agent, Auto or a skill name the run's model
                        // themselves, and the thread's saved model is no measure of those.
                        contextWindow: compactionContextWindow(
                            getModelContextWindow(model),
                            model === requestedModel &&
                                liveBot === null &&
                                !thread?.activeAgent &&
                                !thread?.autoModel &&
                                thread?.model !== undefined &&
                                thread.model !== model
                                ? getModelContextWindow(thread.model)
                                : undefined,
                        ),
                        organizationId,
                        // Stop and a newer run both end it, so the reply does not wait on a compaction nobody reads.
                        signal: stopping.signal,
                        threadId: threadId as Id<"threads">,
                        thresholdPercent: agentModulePrefs.autoCompactThreshold,
                        userId,
                    });

                    if (compacted) {
                        await routeAuto();
                    }
                }

                // Auto-detect task complexity
                let taskAnalysis: TaskAnalysis | undefined;
                let agentMode: { enableDatasource: boolean; enableKnowledge: boolean; enablePlanner: boolean };

                if (agentModulePrefs.autoDetectComplexity && prompt) {
                    taskAnalysis = detectTaskComplexity(prompt);
                    agentMode = {
                        enableDatasource: taskAnalysis.taskType === "research" || agentModulePrefs.enableDatasource,
                        enableKnowledge: taskAnalysis.isComplex || agentModulePrefs.enableKnowledge,
                        enablePlanner: taskAnalysis.requiresPlanning || agentModulePrefs.enablePlanner,
                    };
                } else {
                    agentMode = {
                        enableDatasource: agentModulePrefs.enableDatasource,
                        enableKnowledge: agentModulePrefs.enableKnowledge,
                        enablePlanner: agentModulePrefs.enablePlanner,
                    };
                }

                // Build tools
                const streamSearchMode = (streamingConfig.searchMode as SearchMode) || "chat";
                let effectiveSearchMode = streamSearchMode;

                if (streamSearchMode !== "chat" && prompt) {
                    const classification = classifyQuery(prompt, streamSearchMode);

                    if (classification.classification === "direct_answer" && classification.confidence >= 0.85) {
                        effectiveSearchMode = "chat";
                    }
                }

                // An invoked skill's search mode is deliberate, so it beats the classifier.
                if (invokedSkill?.config?.searchMode) {
                    effectiveSearchMode = invokedSkill.config.searchMode as SearchMode;
                }

                // The Workers AI default cannot keep to a region rule: a user with one runs on a default their rules allow, with
                // the plan grant (`loadModelFilterRules`) so a paid user may land on a paid model. Recorded like an Auto route,
                // so a resume continues on the same model even if the rules changed meanwhile.
                if (resume === undefined && isDefaultChatModel(model) && hasActiveFilters(runRules)) {
                    const standIn = defaultModelUnderRules(
                        model,
                        await loadModelFilterRules(ctx, userId, { organizationId: policyOrganization, policyUserId: thread.userId ?? userId }),
                        readsImagesAndCallsTools,
                    );

                    if (standIn !== model) {
                        model = standIn;
                        routedModel = standIn;
                    }
                }

                // A custom endpoint gets no tools (built-in or MCP) unless the user
                // said its models support them.
                const { allowTools, customProvider, leanTools } = await resolveRunModel(ctx, model, userId, runRules, autoPlan);

                // Built-ins + MCP tools, with the user's per-tool permissions applied
                // (`off` removed, `ask` gated behind a tool-approval request) — and
                // the run context started above.
                const projectInstructions = runContextPromise.then((context) => context.projectInstructions);

                // Awaited only by a run that builds tools under no `off` cap; the failure itself surfaces through `runContextPromise`.
                projectInstructions.catch(() => undefined);

                // The learned procedures the context lists, with the scopes they were listed in; the failure itself surfaces through `runContextPromise`.
                const procedureOffer = runContextPromise.then((context) => {
                    return { listed: context.procedures, scopes: context.procedureScopes };
                });

                procedureOffer.catch(() => undefined);

                const [toolResult, runContext] = await Promise.all([
                    allowTools
                        ? buildAgentTools(ctx, {
                              // Admitted by `streamRunThread` above: the knowledge tool may reach this chat's own files.
                              admittedRun: true,
                              autoMediaEnrichment: agentModulePrefs.autoMediaEnrichment,
                              // Interactive: the user's devices, if this thread may reach them.
                              deviceThreadId: threadId,
                              impersonated,
                              // Offered as a candidate like any built-in, only to a model that calls tools. A failed context read
                              // fails the run through `runContextPromise` below, and makes `buildAgentTools` close what it connected.
                              ...(modelSupportsTools(model) && { instructions: projectInstructions }),
                              ...(leanTools && { lean: true }),
                              mcpProgress: toolProgressSink(ctx, streamId, runEpoch),
                              mcpServerNames: streamingConfig.mcpServerNames,
                              model,
                              // The reply tells the person which connector needs signing in again (`agent/connector-state-shape.ts`).
                              pauseForConnectorSignIn: true,
                              reportSignedOutConnectors: true,
                              // Offered as a candidate like `instruction_read`, to a model that calls tools only.
                              ...(modelSupportsTools(model) && { procedures: procedureOffer }),
                              // A thread's stored organization wins; the run's own caps a thread that has none.
                              organizationId: organizationId ?? null,
                              ...(origin === "outside_agent" && { origin }),
                              searchMode: effectiveSearchMode,
                              skillTools: invokedSkill?.config
                                  ? { additionalTools: invokedSkill.config.additionalTools, disabledTools: invokedSkill.config.disabledTools }
                                  : undefined,
                              threadId,
                              // The tools are built while the context loads; the quick check reads this at the first call.
                              untrustedContext: untrustedContext.catch(() => true),
                              userId,
                          })
                        : {
                              autoApprovals: {},
                              connectorSignInCalls: {},
                              deferred: [],
                              mcpClients: [],
                              mcpLabels: {},
                              mcpServerNames: [],
                              mcpToolFingerprints: {},
                              mcpToolOrigins: {},
                              permissionKeys: {},
                              refusedServers: undefined,
                              repeatable: [],
                              signedOutConnectors: [],
                              tools: {},
                          },
                    runContextPromise,
                ]);

                mcpClients = toolResult.mcpClients;

                // The project's `auto` rule files are listed only while the run still offers `instruction_read` to read them: the
                // cap, a bot's selection, a skill or the user's permissions may have removed it like any other tool.
                const instructions = Object.hasOwn(toolResult.tools, INSTRUCTION_READ_TOOL) ? runContext.projectInstructions : [];
                const tools = toolRuns.wrap(toolsUnderLatch(toolResult.tools, latch), new Set(toolResult.repeatable));
                const { prefs, researchDepth: effectiveResearchDepth, threadSettings: appThread } = runContext;
                const contextParts = instructions.length > 0 ? runContext.contextParts : runContext.contextPartsWithoutInstructions;
                // Likewise only while the run still offers `procedure_read`, so the block never lists what the model cannot read.
                const proceduresBlock = Object.hasOwn(toolResult.tools, PROCEDURE_READ_TOOL) ? runContext.proceduresBlock : undefined;

                setResearchDepth(ctx, effectiveResearchDepth);
                setDispatchOrigin(ctx, origin ?? "lead");
                // A write collaborator's turn runs as the collaborator: `startedBy` is what its continuation, run as the owner, still knows.
                setRunStartedBy(ctx, userId);
                setRunOrganizationId(ctx, organizationId);
                setRunReplyKey(ctx, streamId);

                // Build agent
                const isAutoContinue = streamingConfig.shouldAutoContinue === true;
                // The step cap is for the whole reply: a run resumed after a pause gets what the earlier steps left.
                const maxSteps = Math.max(1, getMaxSteps(isAutoContinue) - before.stepsUsed);

                const backupModelIds = await resolveBackupModelIds(ctx, userId, prefs.backupModels, model, runRules);
                const agent = await getAgent(model, {
                    agentMode,
                    backupModelIds,
                    customProvider,
                    enabledSkills: skillRun.enabledSkills.length > 0 ? skillRun.enabledSkills : undefined,
                    gateway: gatewayFetch(ctx),
                    language: prefs.language,
                    location: prefs.location,
                    maxSteps,
                    modelFilterRules: runRules,
                    personalization: prefs.personalization,
                    skillContext: invokedSkill ? { config: invokedSkill.config, instructions: invokedSkill.instructions } : undefined,
                    taskContext:
                        taskAnalysis && taskAnalysis.taskType !== "general"
                            ? {
                                  requirePlanning: taskAnalysis.requiresPlanning,
                                  requireValidation: taskAnalysis.requiresValidation,
                                  taskType: taskAnalysis.taskType,
                                  userMessage: prompt,
                              }
                            : undefined,
                    threadId,
                    timezone: prefs.timezone,
                    tools,
                    userId,
                    userProviderKeys: runContext.userProviderKeys,
                });

                const threadResult = await agent.continueThread(ctx, { threadId, userId });
                const threadObject = threadResult.thread || threadResult;

                // Recorded in the approval snapshot below, so a resumed run keeps it.
                // A chat saved on a removed thinking variant keeps thinking: the send resolves that id before the run, so the
                // thread's own saved model is the one that still names it. It is read only when the run is on that saved model,
                // as the compaction window above decides it: a bot, a switched agent, Auto or a skill picked the model
                // otherwise, and gets no effort it did not ask for (Auto's route may name one, `effortForRoute`). Any effort the
                // message, skill or thread sets wins.
                const onSavedModel =
                    model === requestedModel &&
                    liveBot === null &&
                    !thread?.activeAgent &&
                    !thread?.autoModel &&
                    !invokedSkill?.config?.preferredModel &&
                    routedModel === undefined;
                const savedVariant =
                    onSavedModel && appThread?.model !== undefined && resolveRetiredModelId(appThread.model) === model ? appThread.model : model;
                const threadReasoningEffort =
                    effortForRun(
                        savedVariant,
                        resolveReasoningEffort({
                            messageEffort: reasoningEffort,
                            skillEffort: invokedSkill?.config?.reasoningEffort,
                            threadEffort: appThread?.reasoningEffort,
                        }),
                    ) ?? routedEffort;

                measured = {
                    feature: measured.feature,
                    organizationId: policyOrganization,
                    ...(threadReasoningEffort !== undefined && { effort: threadReasoningEffort }),
                };

                // A resumed run continues stored rows, so it keeps the stateful mode it registered with: a thread switched to
                // stateless meanwhile would otherwise send the original prompt alone and restart the reply.
                // Nor is a latched run: stateless saves its prompt anew as the run user's own, without the guest mark that keeps it latched.
                const threadStatelessMode = resumedFrom === undefined && !latch.teammate ? (appThread?.statelessMode ?? statelessMode) : false;

                // Reasoning provider options and, for auto-continue, step compression.
                const streamTextArgs: any = buildRunStreamArgs({
                    backupModelIds,
                    hasTools: Object.keys(tools).length > 0,
                    model,
                    reasoningEffort: threadReasoningEffort,
                    shouldAutoContinue: isAutoContinue,
                });

                if (threadStatelessMode) {
                    // It saves its prompt again from this, so the saved prompt's not-typed marks go with it.
                    const noteText = voiceNoteTextOf(message?.message?.content);

                    streamTextArgs.prompt = statelessPromptWithNote(
                        noteText === undefined ? prompt : textBesideNote(message?.message?.content),
                        notTypedMarksOfMessage(message?.message as Parameters<typeof notTypedMarksOfMessage>[0]),
                        noteText,
                    );
                } else {
                    // A resumed run continues from the last row it saved before the pause, so its rows land under that row.
                    streamTextArgs.promptMessageId = resumedFrom ?? messageId;
                }

                // Memory, knowledge base, project context and the thread's own
                // instructions — then a note about attached documents.
                const instructionList = renderInstructionList(instructions);
                const additionalParts = [
                    ...contextParts,
                    ...(instructionList ? [instructionList] : []),
                    ...(proceduresBlock ? [proceduresBlock] : []),
                    // Only while the run still offers `readDocument`: a cut document's marker names a file id, and this says what to do with it.
                    ...(Object.hasOwn(toolResult.tools, READ_DOCUMENT_TOOL) ? [READ_DOCUMENT_NOTE] : []),
                ];

                if (runContext.roleCatalog && SUB_AGENT_TOOL_NAME in tools) {
                    additionalParts.push(runContext.roleCatalog);
                }

                // Our own text, no server name: the person's saved address was refused, and the model can say why when asked for its tools.
                if (toolResult.refusedServers) {
                    additionalParts.push(REFUSED_SERVERS_NOTE);
                }

                // What the person signed in to that this run could not use, so the model says why its tools are missing. Our own text, with a cleaned
                // catalogue name and never an own server's: nothing a person or a provider wrote, so it records no kind.
                additionalParts.push(...connectorSystemLines(toolResult.signedOutConnectors ?? []));

                if (attachesDocuments) {
                    additionalParts.push(
                        `CONTEXT: The user has attached document(s) to this message. Their content has been extracted and included inline. If appropriate, you can offer to create a slide presentation from the document content using the createPresentation tool.`,
                    );
                }

                // One kind per piece of the final system prompt: the context's, then what `getAgent` and the note above added. A
                // resume also keeps every kind its first invocation recorded: a source removed meanwhile leaves its kind.
                const systemContext = resumedSystemContext(
                    [
                        ...runContext.systemContext,
                        ...agentPromptKinds({
                            enabledSkills: skillRun.enabledSkills.length > 0,
                            fileNote: attachesDocuments,
                            hasAgentMode: agentMode.enableDatasource || agentMode.enableKnowledge || agentMode.enablePlanner,
                            // The search mode picks the tools here; `getAgent` is not given it, so no citation rules are added.
                            hasSearchMode: false,
                            refusedServers: toolResult.refusedServers !== undefined,
                            skillInstructions: Boolean(invokedSkill?.instructions),
                            skillsByOthers: skillRun.othersWrote,
                            taskPlan: taskAnalysis !== undefined && taskAnalysis.taskType !== "general",
                        }),
                    ],
                    savedSystemContext,
                    resume !== undefined,
                );

                // Text the owner did not write in what this run reads reaches the reply with no row of its own: what a session not theirs
                // wrote (their custom instructions, a bot's) and what another member of their organization wrote (a project they do not own,
                // team notes, another's skill). The chat is marked before the reply exists, and a failed mark fails the run.
                if (contextMarksChat(systemContext)) {
                    await ctx.runMutation(internal.agent.others_words_mark.markOthersWordsOfRun, { threadId: threadId as Id<"threads">, userId });
                }

                setRunTurn(ctx, { impersonated, promptMessageId: messageId, systemContext });
                setRunToolSources(ctx, toolResult.permissionKeys);

                if (additionalParts.length > 0) {
                    const baseInstructions = agent.options.instructions || "";
                    const additionalContext = additionalParts.join("\n\n");

                    streamTextArgs.system = baseInstructions ? `${baseInstructions}\n\n${additionalContext}` : additionalContext;
                }

                // Messages the user sends into the reply while it streams (`chat/steering.ts`).
                // Only the owner's own turn takes a teammate's message: started by them (not an outside agent's key, not an admin
                // acting as them; a job that does not say is not known to be theirs), with rows to deliver into.
                const opensToTeammates =
                    TEAMMATE_STEERING && !threadStatelessMode && userId === thread.userId && origin !== "outside_agent" && impersonated === false;
                const steering = createRunSteering(ctx, { latch, runEpoch, streamId, takesTeammates: opensToTeammates, threadId, userId });

                // The job's own arguments: what a pause or an interrupted run's resume re-enters the job with.
                const runArgs = {
                    ...(impersonated !== undefined && { impersonated }),
                    isAnonymous,
                    messageId,
                    organizationId,
                    origin,
                    ...(goalSkill && { skill: goalSkill }),
                    streamId,
                    // A resumed Auto reply is not routed again: it keeps the model and the effort of the route.
                    streamingConfig:
                        routedModel === undefined
                            ? streamingConfig
                            : {
                                  ...streamingConfig,
                                  model: routedModel,
                                  ...(threadReasoningEffort !== undefined && { reasoningEffort: threadReasoningEffort }),
                              },
                    systemContext,
                    threadId,
                    userId,
                    userPrompt,
                };

                const skill = invokedSkill ? { name: `/${invokedSkill.slug}`, ...(invokedSkill.skillId && { id: invokedSkill.skillId }) } : undefined;

                // A run with rows to continue from can be resumed when its worker dies: it registers and beats while it lives.
                // A stateless run keeps no rows, so it is not.
                if (!threadStatelessMode) {
                    try {
                        // Read on the person's own shard: this one may be a thread owner's, which has no row for a collaborator.
                        const resumable = await readResumeInterruptedRuns(userId, policyOrganization, thread.userId);

                        await ctx.runMutation(internal.chat.streaming.persistent.interrupted.registerResumableRun, {
                            epoch: runEpoch,
                            labels: toolResult.mcpLabels,
                            reply: { ...(skill && { skill }), ...(runContext.prefs.timezone && { timeZone: runContext.prefs.timezone }) },
                            resumable,
                            run: runArgs,
                            streamId: streamId as Id<"persistentStreams">,
                        });
                        resumableRun = resumable || resume !== undefined;
                        startBeat();
                    } catch (error) {
                        // A newer run holds the stream: this one stops.
                        if (isRunReplaced(error)) {
                            onReplaced();

                            return;
                        }

                        // Any other failure (a busy shard, a timeout) must not cost the reply. But the answer may have been lost AFTER the
                        // registration committed, and then a watchdog is already looking at this run: it must keep beating (or it
                        // would be read as dead while it runs), and its tools must keep refusing to run unmarked. Beating a run that
                        // was not registered is harmless.
                        streamLogger.warn(`[BgAgent] Stream ${streamId} may not be registered for resuming; treating it as registered:`, error);
                        resumableRun = true;
                        beatOnce();
                        startBeat();
                    }
                }

                await declareRunTeammateState(ctx, { latched: latch.teammate, open: opensToTeammates, runEpoch, streamId });

                // Stream text
                // Admitted by `streamRunThread` above: the run reads its context without a proof.
                // Aborted only after a sidebar stop's reply is saved (see the catch below).
                streamTextArgs.abortSignal = stopping.signal;
                // The step's tool calls are accounted for once its rows are saved (the agent runs this after the save).
                streamTextArgs.onStepFinish = async () => {
                    await toolRuns.release();
                };
                // The steps this invocation finished: a pause carries the count to its resume.
                const stepsFinished = { count: 0 };
                // The loop the repeated-call guard ended the turn on: its closing line is written once the run has ended.
                const loopGuard = repeatedCallGuard();

                // Set when the person's pause ended the loop between two steps: the run is held below instead of finished.
                let pauseAsked = false;

                streamTextArgs.stopWhen = [
                    ...stopWhenStopped(ctx, streamId, maxSteps),
                    async () => {
                        // A delivered steer cannot be resumed from, and a stateless run keeps no rows: both run on to their end.
                        if (!threadStatelessMode && !steering.delivered()) {
                            pauseAsked = await ctx
                                .runQuery(internal.chat.streaming.persistent.library.isPauseRequested, { streamId: streamId as Id<"persistentStreams"> })
                                .catch(() => false);
                        }

                        return pauseAsked;
                    },
                    ({ steps }: { steps: Parameters<RepeatedCallGuard["stop"]>[0]["steps"] }) => {
                        stepsFinished.count = steps.length;

                        return loopGuard.stop({ steps });
                    },
                ];

                // Replaced while it set up (a long MCP connect, retrieval): it never starts the model call.
                if (replaced) {
                    return;
                }

                // The first step goes on the chat check `loadRunContext` made; each later one checks the chat again, so a chat
                // shared while the reply runs gets no more memory from it. The wrap-up below reads the same check.
                const memoryStillAllowed = recheckMemoryEachStep(ctx, streamTextArgs, {
                    system: streamTextArgs.system ?? agent.options.instructions,
                    threadId,
                    toolNames: Object.keys(tools),
                    userId,
                });

                offerLoadedToolsEachStep(streamTextArgs, Object.keys(tools), toolResult.deferred);

                const result = await threadObject.streamText(streamTextArgs, {
                    admittedRun: true,
                    // The step's rows land only while this run holds the stream: `addMessages` checks it in its own transaction.
                    labelStepContent: (content) => labelMcpToolCalls(content, toolResult.mcpLabels, toolResult.autoApprovals),
                    runHold: { epoch: runEpoch, streamId },
                    statelessMode: threadStatelessMode,
                    takeSteer: steering.takeSteer,
                });

                savedSoFar = () => result.savedMessages ?? [];
                settleAbort = result.settleAbort;

                // Write chunks to persistent storage (DB only, no HTTP response)
                const timingStart = Date.now();
                let piped: PipedStream;

                stampSavedCalls = async () =>
                    await stampSavedToolCalls(ctx, {
                        autoApprovals: toolResult.autoApprovals,
                        mcpLabels: toolResult.mcpLabels,
                        savedMessages: result.savedMessages,
                        userId,
                    });

                // A run resumed after a pause records the whole reply: its earlier rows come first, so the key is the reply's first row.
                const runRows = () => [...priorRows, ...(result.savedMessages ?? []), ...wrapUpRows];

                // A sidebar stop during the run ends it here, with the reply it still owed saved (`endStoppedRun`).
                const recordRun = async (
                    extra: Pick<
                        Parameters<typeof afterRun>[1],
                        | "botId"
                        | "extractMemory"
                        | "firstTokenTime"
                        | "learnedSkills"
                        | "projectId"
                        | "prompt"
                        | "promptAt"
                        | "promptMessageId"
                        | "quotablePrompt"
                    >,
                ) => {
                    // The rows an earlier invocation of this reply saved (before a pause or a death) were never stamped with their
                    // tool names: this run's labels are the same ones. Idempotent, and never masks how the run ended.
                    if (priorRows.length > 0) {
                        await stampSavedToolCalls(ctx, {
                            autoApprovals: toolResult.autoApprovals,
                            mcpLabels: toolResult.mcpLabels,
                            savedMessages: priorRows,
                            userId,
                        }).catch((error: unknown) => {
                            streamLogger.warn("[BgAgent] Could not stamp the tool calls of the reply's earlier rows:", error);
                        });
                    }

                    await afterRun(ctx, {
                        ...(toolResult.signedOutConnectors && { connectorStates: toolResult.signedOutConnectors }),
                        knowledgeSources: runContext.knowledgeSources,
                        organizationId: policyOrganization,
                        policyUserId: thread.userId,
                        retrievedMemories: runContext.retrievedMemories,
                        savedMessages: runRows(),
                        ...(skill && { skill }),
                        steered: steering.steered(),
                        summarizeThread: runContext.prefs.threadSummariesEnabled,
                        threadId,
                        ...(message && { promptAt: message._creationTime }),
                        ...(runContext.prefs.timezone && { timeZone: runContext.prefs.timezone }),
                        timingStart,
                        userId,
                        ...extra,
                    });
                };
                const stoppedAt = async (error: unknown) => {
                    await endStoppedRun(ctx, error, {
                        continuation: false,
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
                    await recordRun({ extractMemory: false, firstTokenTime: undefined, prompt: "" });
                    reportEnd("stopped", runRows());
                };

                try {
                    piped = await pipeToPersistentChunks(ctx, streamId, result.fullStream, {
                        liveCalls: createLiveToolCalls(toolProgressSink(ctx, streamId, runEpoch), { labels: toolResult.mcpLabels }),
                        runEpoch,
                        steeredBefore: steering.steeredBefore,
                    });
                } catch (error) {
                    // The model call was aborted because a newer run took the stream: nothing of this run's is saved or ended.
                    if (wasReplaced(error)) {
                        onReplaced();

                        return;
                    }

                    // A provider rate limit pauses the run and resumes it at the provider's retry time, as a queued job:
                    // nothing here waits. A stateless run keeps no rows to continue from, so it fails as before.
                    const paused =
                        !threadStatelessMode &&
                        (await pauseOnRateLimit(ctx, {
                            error,
                            progress: () => {
                                const saved = result.savedMessages ?? [];

                                return {
                                    from: saved.at(-1)?._id ?? resumedFrom ?? messageId,
                                    placeholderId: result.getPendingMessageId(),
                                    replyRowIds: saved.map((row) => row._id),
                                    stepsUsed: stepsFinished.count,
                                };
                            },
                            reply: { ...(skill && { skill }), ...(runContext.prefs.timezone && { timeZone: runContext.prefs.timezone }) },
                            run: runArgs,
                            runEpoch,
                            settle: async () => await result.consumeStream(),
                            streamId,
                            usageLimit: async () => await readUsageLimitPreferences(userId),
                        }));

                    // The steps that finished are not recorded yet: the reply is one reply, recorded when the run ends (or, if
                    // it never resumes, by whatever ends it).
                    if (paused) {
                        return;
                    }

                    await stoppedAt(error);

                    return;
                }

                const { firstTokenTime, pending, unsaved } = piped;

                // Wait for the agent to save the final message
                await result.consumeStream();

                // No token counts here: awaiting `totalUsage` on the live path could
                // reject or stall a run that otherwise finished; a log line must not.
                ctx.log.event("chat.run_streaming_agent", { autoContinue: isAutoContinue, model });

                // The person paused the reply and it stopped between two steps: it is held, not finished. Skipped when the run had
                // nothing left to do anyway (its cap, a loop, a request the person must answer).
                const heldFrom = result.savedMessages?.at(-1)?._id;

                if (
                    pauseAsked &&
                    heldFrom !== undefined &&
                    loopGuard.finding === undefined &&
                    stepsFinished.count < maxSteps &&
                    collectApprovalRequestIds(result.savedMessages).length === 0 &&
                    !replaced &&
                    !stopping.signal.aborted
                ) {
                    try {
                        if (pending.text || pending.reasoning) {
                            await ctx.runMutation(internal.chat.streaming.persistent.library.addChunk, {
                                final: false,
                                ...(pending.reasoning && { reasoning: pending.reasoning }),
                                runEpoch,
                                streamId: streamId as Id<"persistentStreams">,
                                text: pending.text,
                            });
                        }

                        const held = await ctx.runMutation(internal.chat.streaming.persistent.library.holdRunForPerson, {
                            from: heldFrom,
                            replyRowIds: (result.savedMessages ?? []).map((row) => row._id),
                            run: runArgs,
                            runEpoch,
                            ...(skill && { skill }),
                            stepsUsed: stepsFinished.count,
                            streamId: streamId as Id<"persistentStreams">,
                            ...(runContext.prefs.timezone && { timeZone: runContext.prefs.timezone }),
                        });

                        if (held) {
                            return;
                        }
                    } catch (error) {
                        if (wasReplaced(error)) {
                            onReplaced();

                            return;
                        }

                        // A stop landed in between: the write was refused, and the stop is what ends the run.
                        if (await isStreamStopped(ctx, streamId)) {
                            await stoppedAt(error);

                            return;
                        }

                        throw error;
                    }
                }

                // A reply that spent its step cap on a tool step has no answer text: one more call, with tools off, writes the
                // wrap-up (`lib/cap-wrap-up.ts`). It runs before the stream is finished, so a stop still lands on it. It is
                // skipped when the run did not end on the cap: a stop, a loop the guard ended, a pause on an approval, a stateless
                // run (it keeps no row to continue from), or a run a newer one replaced. A failed wrap-up never fails the reply,
                // which is saved already.
                const lastSavedRowId = result.savedMessages?.at(-1)?._id;

                if (
                    !threadStatelessMode &&
                    lastSavedRowId !== undefined &&
                    loopGuard.finding === undefined &&
                    endedOnStepCap({ finishReason: await result.finishReason, maxSteps, stepsRun: stepsFinished.count }) &&
                    collectApprovalRequestIds(result.savedMessages).length === 0 &&
                    !replaced &&
                    !stopping.signal.aborted &&
                    !(await isStreamStopped(ctx, streamId))
                ) {
                    // Nothing else polls this call's stream (there is no pipe), so a sidebar stop is looked for here and aborts the
                    // call: the stop then ends the run as any other stop does.
                    const wrapUpStop = new AbortController();
                    // `isStreamStopped` answers false for a failed read, so a poll never rejects.
                    const pollForStop = async () => {
                        if (await isStreamStopped(ctx, streamId)) {
                            wrapUpStop.abort();
                        }
                    };
                    const watchForStop = setInterval(() => {
                        void pollForStop();
                    }, STOP_POLL_MS);

                    let wrapUpPlaceholderId: string | undefined;

                    try {
                        // Sized for the call as it is: no tools, so the backup models and compression are chosen for a tool-less call.
                        const wrapUpArgs: any = buildRunStreamArgs({
                            backupModelIds,
                            hasTools: false,
                            model,
                            reasoningEffort: threadReasoningEffort,
                            shouldAutoContinue: isAutoContinue,
                        });
                        const runSystem: string | undefined = streamTextArgs.system ?? agent.options.instructions;
                        const wrapUpSystem =
                            memoryStillAllowed && runSystem !== undefined && !(await memoryStillAllowed()) ? withoutMemoryContext(runSystem) : runSystem;
                        const wrapUp = await threadObject.streamText(
                            {
                                ...wrapUpArgs,
                                abortSignal: AbortSignal.any([stopping.signal, wrapUpStop.signal]),
                                promptMessageId: lastSavedRowId,
                                stopWhen: stopWhenStopped(ctx, streamId, 1),
                                system: [wrapUpSystem, CAP_WRAP_UP_INSTRUCTION].filter(Boolean).join("\n\n"),
                                // No tool can be called: the model is told so, and the call offers none.
                                toolChoice: "none",
                                tools: {},
                            },
                            {
                                admittedRun: true,
                                runHold: { epoch: runEpoch, streamId },
                                statelessMode: false,
                                takeSteer: steering.takeSteer,
                            },
                        );

                        wrapUpCall = wrapUp;
                        // Read now: the agent clears this id once the call's row is marked failed, so a failed call cannot read it later.
                        wrapUpPlaceholderId = wrapUp.getPendingMessageId();

                        await wrapUp.consumeStream();
                        wrapUpRows = wrapUp.savedMessages ?? [];
                    } catch (error) {
                        if (wasReplaced(error)) {
                            onReplaced();

                            return;
                        }

                        // A stop that aborted the call is the stop's to report, not a failed wrap-up.
                        if (!wrapUpStop.signal.aborted) {
                            streamLogger.warn(`[BgAgent] Stream ${streamId}: the step-cap wrap-up failed; the reply stands without it:`, error);
                        }
                    } finally {
                        clearInterval(watchForStop);
                    }

                    // The call's own row, if it is still an empty placeholder, goes: a call rejected inside the stream (not thrown) is
                    // marked failed, and its error would otherwise show beside the reply's answer. A successful call filled its row,
                    // so nothing is removed. Settled first, so the agent has marked the row; best effort, never failing the reply.
                    await wrapUpCall?.settleAbort().catch(() => undefined);

                    if (wrapUpPlaceholderId !== undefined && !replaced) {
                        await ctx
                            .runMutation(internal.chat.streaming.persistent.library.removeWrapUpPlaceholder, {
                                placeholderId: wrapUpPlaceholderId,
                                threadId: threadId as Id<"threads">,
                            })
                            .catch((cleanupError: unknown) => {
                                streamLogger.warn(`[BgAgent] Stream ${streamId}: could not remove the wrap-up's own row:`, cleanupError);
                            });
                    }
                }

                // Record the approval snapshot (if the run paused) and flush. The
                // snapshot is what the continuation rebuilds this exact run from.
                // A locked chat, a goal round and a guest's note the owner sent on are never mined (`mayExtractMemory`).
                // Nothing of a latched reply is mined: it was shaped by another person's text, whoever's words are quoted.
                const extractMemory = !latch.teammate && mayExtractMemory(runContext.memoryEnabled, thread, message);

                let finished: Awaited<ReturnType<typeof finishRun>>;

                try {
                    finished = await finishRun(ctx, {
                        autoApprovals: toolResult.autoApprovals,
                        connectorSignInCalls: toolResult.connectorSignInCalls,
                        mcpLabels: toolResult.mcpLabels,
                        pending,
                        runEpoch,
                        savedMessages: result.savedMessages,
                        snapshot: {
                            autoMediaEnrichment: agentModulePrefs.autoMediaEnrichment,
                            ...(origin === "outside_agent" && { dispatchOrigin: origin }),
                            ...(organizationId && { organizationId }),
                            ...(impersonated !== undefined && { impersonated }),
                            instructions: streamTextArgs.system ?? agent.options.instructions,
                            mcpServerNames: toolResult.mcpServerNames,
                            mcpToolFingerprints: toolResult.mcpToolFingerprints,
                            mcpToolOrigins: toolResult.mcpToolOrigins,
                            measured: { ...countsOfRows(runRows()), feature: chatFeatureOf(origin) },
                            // A run that pauses extracts at the pause; its continuation extracts only the steers it takes.
                            memory: memoryToCarry({ botId: runContext.botId, extractMemory, prompt }),
                            model,
                            promptMessageId: messageId,
                            // The project the listed `auto` files and the team notes came from: the continuation reads that one's, not
                            // the thread's then.
                            ...((instructions.length > 0 || runContext.hasTeamNotes) && appThread?.projectId && { projectId: appThread.projectId }),
                            // The scopes the listed procedures came from: the continuation lists them anew there.
                            ...(proceduresBlock && { procedureScopes: runContext.procedureScopes }),
                            reasoningEffort: threadReasoningEffort,
                            // The reply is named by its first stream; every continuation inherits it.
                            replyKey: streamId,
                            researchDepth: effectiveResearchDepth,
                            searchMode: effectiveSearchMode,
                            shouldAutoContinue: isAutoContinue,
                            startedBy: userId,
                            ...(latch.teammate && { teammateSteered: true }),
                            systemContext,
                            toolNames: Object.keys(tools),
                            toolPermissionKeys: toolResult.permissionKeys,
                            // A continuation does not reload the context, so the quick check reads this off the snapshot.
                            untrustedContext: await untrustedContext,
                        },
                        streamId,
                        threadId,
                        unsaved,
                        userId,
                    });
                } catch (error) {
                    if (wasReplaced(error)) {
                        onReplaced();

                        return;
                    }

                    // A stop landed after the pipe ended: the final write is refused, the owed text is saved.
                    await stoppedAt(error);

                    return;
                }

                // A turn the repeated-call guard ended closes with a line that names the loop. It is written only now, once the run has
                // finished normally (a stopped reply takes none), and under the reply's last row, which the write re-checks is still the
                // active leaf. A failed write never fails the run.
                await writeLoopStopNotice(ctx, {
                    finding: loopGuard.finding,
                    savedMessages: result.savedMessages,
                    streamId,
                    threadId,
                    userId,
                });

                // Post-stream work: timing and memory extraction, then follow-ups.
                await recordRun({
                    botId: runContext.botId,
                    extractMemory,
                    firstTokenTime,
                    // A reply paused on an approval is captured by none of its legs: its continuation carries no prompt. A resumed
                    // invocation (a rate limit or an interrupted run) holds only its own steers, not the earlier invocation's, so a
                    // privacy marker in one of those would go unread. A run the repeated-call guard ended was a loop, no procedure.
                    learnedSkills:
                        runContext.prefs.learnedSkillsEnabled &&
                        !latch.teammate &&
                        !finished.paused &&
                        resumedFrom === undefined &&
                        loopGuard.finding === undefined,
                    ...(appThread?.projectId && { projectId: appThread.projectId }),
                    prompt,
                    // Only the user's own words are quoted: not a prompt an outside agent wrote (its origin, or the mark it was saved with, since a
                    // regenerate runs with no origin), nor a collaborator's prompt the user regenerated. Such a prompt still carries an EMPTY
                    // quotable text, never none: memory extraction keeps a fact only when it quotes the user's words, and an unset text would skip that check.
                    ...(origin !== "outside_agent" && !promptCannotBeQuoted(message?.message) && (message?.userId === undefined || message.userId === userId)
                        ? {
                              ...(message && { promptAt: message._creationTime }),
                              promptMessageId: messageId,
                              quotablePrompt: typedTextOf(message?.message),
                          }
                        : { quotablePrompt: "" }),
                });

                // A run paused on an approval has not ended: the continuation that ends it reports it.
                if (finished.paused) {
                    measured = undefined;
                } else {
                    reportEnd("completed", runRows());
                }

                // A run that belongs to a goal is reviewed before the chat settles: the goal keeps the thread running
                // and holds the follow-ups back until it ends. A run paused on an approval is not finished yet.
                if (finished.paused) {
                    await noteGoalPaused(ctx, threadId);
                } else if ((await handOffToGoalReview(ctx, threadId, { messageId })) || (await otherGoalHoldsThread(ctx, threadId, { messageId }))) {
                    // Its goal reviews it next; or its goal was replaced while it ran and the new goal owns the thread now.
                    return;
                }

                await setThreadStatus(ctx, threadId, "active", { awaitingInput: finished.awaitingInput, replied: !finished.paused });

                // A reply paused on an approval is not finished: its suggestions wait for the reply that finishes after it. Queued after the
                // status is settled, so the scheduler's latency cannot hold the thread in `running`. A failed hand-off is logged: the reply is saved.
                if (!finished.paused) {
                    await ctx.scheduler
                        .runAfter(0, internal.chat.functions.generateFollowupSuggestionsForThread, { threadId, userId })
                        .catch((error: unknown) => {
                            streamLogger.warn(`[AgentRun] Could not queue the follow-up suggestions of ${threadId}:`, error);
                        });
                }

                streamLogger.debug(`[BgAgent] Execution complete`, {
                    elapsedMs: Date.now() - startTime,
                    messageId,
                    streamId,
                    threadId,
                });
            } catch (error) {
                // A newer run holds the stream: this one's failure is not the reply's, and it ends nothing of theirs.
                if (wasReplaced(error)) {
                    onReplaced();

                    return;
                }

                streamLogger.error(`[BgAgent] Error:`, error);

                // Our own validation text (skill disabled, required variable missing) is
                // written for the user; everything else goes through the one mapping the
                // persisted message uses too. The raw error is in the log line above.
                const customEndpoint = parseCustomModelId(model) !== null;
                let safeMessage = readableRunError(error) ?? toUserFacingError(error, { customEndpoint });

                if (customEndpoint && isAgentRunError(error, "custom-endpoint")) {
                    safeMessage = "The custom endpoint for this model was removed or disabled. Pick another model or re-enable it in Settings → API Keys.";
                }

                const failed = await failRun(ctx, { runEpoch, safeMessage, stamp: stampSavedCalls, streamId, threadId, threadStatus: "error" });

                // A newer run holds the stream: its reply is the one that gets recorded, not this run's partial one.
                if (failed.replaced) {
                    return;
                }

                reportEnd("failed", [...priorRows, ...savedSoFar()]);

                // A run that failed after its pause still answered with the steps from before it, and with any it saved since: those are its reply.
                if (priorRows.length > 0) {
                    scheduleRepliesUsage(ctx.scheduler as never, [...priorRows, ...savedSoFar()], {
                        at: Date.now(),
                        userId,
                        ...(before.skill && { skill: before.skill }),
                        ...(before.timeZone && { timeZone: before.timeZone }),
                    });
                }
            } finally {
                clearInterval(beat);
                // The wrap-up call, if one started, is settled too: a replaced or failed wrap-up never outlives the run.
                await wrapUpCall?.settleAbort().catch(() => undefined);
                await closeMCPClientsThenSettle(mcpClients, settleAbort);
            }
        },
    );

export type SubAgentEnd = { error: string; kind: "failed" } | { kind: "succeeded"; messageIds: string[] };

/** Delay of a settlement handed to the scheduler after its write in the action failed. */
const SETTLE_RETRY_DELAY_MS = 30_000;

/**
 * A sub-agent child's continuation hands its end back to the run the snapshot names: the run ends once, and its answer
 * reaches the parent. A pause again is not settled here: `recordPendingToolApprovals` moves the run to waiting where its
 * requests are recorded, before anyone is told. The write is idempotent, so a failed one is scheduled again: dropped, the
 * run's reaper would fail a child that finished.
 */
export const settleSubAgentRun = async (
    ctx: Pick<ActionCtx, "runMutation" | "scheduler">,
    runId: Id<"subAgentRuns"> | undefined,
    end: SubAgentEnd,
    /** The deadline the resume this continuation runs under set (`continuingRun`): every write is bound to it. */
    resumedWith?: number,
): Promise<void> => {
    if (runId === undefined) {
        return;
    }

    // Bound to the resume this continuation runs under, so neither a retried write nor a late one ends a run that waited
    // again or was answered since.
    const bound = { ...(resumedWith !== undefined && { resumedWith }), runId };
    const completion = {
        ...(end.kind === "succeeded" && end.messageIds.length > 0 && { messageIds: end.messageIds.slice(-COMPLETION_MESSAGE_IDS_MAX) }),
        outcome: end.kind === "failed" ? { error: end.error.slice(0, MAX_LENGTH.short), kind: "failed" as const } : { kind: "succeeded" as const },
        ...bound,
    };

    try {
        await ctx.runMutation(internal.sub_agents.functions.completeResumedRun, completion);

        return;
    } catch (error) {
        streamLogger.error(`[ToolApproval] Could not hand the continuation's end to sub-agent run ${runId}; scheduling it:`, error);
    }

    try {
        await ctx.scheduler.runAfter(SETTLE_RETRY_DELAY_MS, internal.sub_agents.functions.completeResumedRun, completion);
    } catch (error) {
        streamLogger.error(`[ToolApproval] Could not schedule the end of sub-agent run ${runId}:`, error);
    }
};

/**
 * Resume a run that paused on a tool-approval request, once
 * `respondToToolApproval` has claimed the snapshot and opened `streamId`.
 *
 * A sub-agent child's pause (`config.subAgentRunId`) puts its run back to `running` first. A pause again waits where its
 * requests are recorded, bound to this resume (`subAgentResumedWith`); any other end is handed to the run
 * ({@link settleSubAgentRun}; a pause again was settled where its requests were recorded), so the answer is posted to the parent once.
 */
export const continueAfterToolApproval = internalAction
    .input({
        /** The user's answer to an approved `askUser` call — its tool result (`chat/ask-user.ts`). */
        answer: v.optional(v.string()),
        /** Files the answer carries; read as the owner by the continuation (`lib/ask-user-files.ts`). */
        answerFileIds: v.optional(v.array(v.string().max(MAX_LENGTH.id))),
        /** The answers to a multi-question `askUser` call, one per question: its tool result in place of `answer`. */
        answers: v.optional(vAskUserAnswers),
        approvalId: v.string(),
        approved: v.boolean(),
        config: vToolRunConfig,
        /** For a denied call: what the model is told instead of the default denial (a dismissed question). */
        denyReason: v.optional(v.string()),
        streamId: v.string(),
        threadId: v.string(),
        userId: v.string(),
    })
    .action(async ({ args: { answer, answerFileIds, answers, approvalId, approved, config, denyReason, streamId, threadId, userId }, ctx }) => {
        // Enqueued on the jobs queue (at-least-once): only the claiming delivery resumes the run.
        if (!(await ctx.runMutation(internal.chat.streaming.persistent.library.claimStreamRun, { streamId: streamId as Id<"persistentStreams"> }))) {
            streamLogger.warn(`[ToolApproval] Stream ${streamId} already claimed — ignoring a redelivered continuation`);

            return;
        }

        const { subAgentRunId } = config;
        // The resume this continuation runs under, and whether its end was handed to the run: a later failure must not
        // end a run that this continuation already left waiting again.
        let subAgentResume: number | null | undefined;
        let settled = false;

        try {
            // The claim put the run back to running (`resumeClaimedRun`); it is no longer running when it ended since.
            subAgentResume =
                subAgentRunId === undefined ? undefined : await ctx.runQuery(internal.sub_agents.functions.continuingRun, { runId: subAgentRunId });

            if (subAgentResume === null) {
                // The run ended while it waited (a stop, a reap): its tool does not run for a run that is over.
                streamLogger.warn(`[ToolApproval] Sub-agent run ${subAgentRunId} is no longer awaiting — not resumed`);

                await failRun(ctx, {
                    safeMessage: "This sub-agent has already ended.",
                    streamId,
                    threadId,
                    threadStatus: "active",
                });

                return;
            }

            // It goes on for the person whose turn it continues, with the chat owner's tools: neither may be suspended.
            const runners = new Set([config.startedBy ?? userId, userId]);

            for (const runner of runners) {
                if (await ctx.runQuery(internal.organization_security.session_proof.isAccountClosedQuery, { userId: runner })) {
                    throw new AgentRunError("account-closed", RUNNER_CLOSED_MESSAGE);
                }
            }

            // A locked chat resumes only under a stream started after its lock (`streamRunThread`).
            // Checked AFTER the claim, inside the try: a refusal or a failed read must close the
            // claimed stream and leave the thread out of `running`, not strand both.
            if (!(await ctx.runQuery(internal.chat.streaming.streamRunThread, { streamId: streamId as Id<"persistentStreams">, userId }))) {
                streamLogger.warn(`[ToolApproval] Stream ${streamId} belongs to a locked or unreachable chat — not resumed`);

                // The stream closes first, with its error line: ending the run stops a continuation still live
                // (`finishRun`), which would end it without one. A failure closing it must still end the run, not leave it
                // `running` until its reaper.
                try {
                    await failRun(ctx, {
                        safeMessage: "This chat can no longer continue the response.",
                        streamId,
                        threadId,
                        threadStatus: "active",
                    });
                } catch (error) {
                    streamLogger.error(`[ToolApproval] Could not close the locked chat's stream ${streamId}:`, error);
                }

                await settleSubAgentRun(
                    ctx,
                    subAgentRunId,
                    { error: "The sub-agent's conversation can no longer continue.", kind: "failed" },
                    subAgentResume ?? undefined,
                );
                settled = true;

                return;
            }

            // A group-chat participant paused: resume it, then the rest of its turn.
            if (config.group) {
                await continueGroupAfterToolApproval(ctx, {
                    answer,
                    answerFileIds,
                    answers,
                    approvalId,
                    approved,
                    config: { ...config, group: config.group },
                    denyReason,
                    streamId,
                    threadId,
                    userId,
                });

                return;
            }

            // The gate above admitted this continuation, so its knowledge search may read the chat's own files.
            const resumed = await resumeApprovedRun(
                ctx,
                { answer, answerFileIds, answers, approvalId, approved, config, denyReason, streamId, threadId, userId },
                { admittedRun: true, steerable: true, ...(typeof subAgentResume === "number" && { subAgentResumedWith: subAgentResume }) },
            );

            // A pause again was settled where its requests were recorded (`recordPendingToolApprovals`): the run waits, or was
            // refused, before anyone is told. Only an end is handed back here.
            let waiting = false;

            if (resumed.paused) {
                waiting = resumed.subAgentWaits ?? false;
            } else {
                await settleSubAgentRun(
                    ctx,
                    subAgentRunId,
                    resumed.stopped ? { error: "This sub-agent was stopped.", kind: "failed" } : { kind: "succeeded", messageIds: resumed.messageIds ?? [] },
                    subAgentResume ?? undefined,
                );
            }

            settled = true;
            // A run that ended while this continuation paused again had its new requests closed: the child does not wait on them.
            const awaitingInput = subAgentRunId !== undefined && resumed.paused && !waiting ? undefined : resumed.awaitingInput;

            // The run a goal was waiting on ended here, once nothing more is pending (see `runStreamingAgent`).
            if (resumed.paused) {
                await noteGoalPaused(ctx, threadId);
            } else if (
                (!resumed.stopped && (await handOffToGoalReview(ctx, threadId, { streamId }))) ||
                (await otherGoalHoldsThread(ctx, threadId, { streamId }))
            ) {
                return;
            }

            // A sub-agent's child thread is not read as a new reply: its run's own reply is delivered to the parent, as before.
            await setThreadStatus(ctx, threadId, "active", {
                awaitingInput,
                ...(subAgentRunId !== undefined && { keepQuestion: true }),
                replied: subAgentRunId === undefined && !resumed.paused && !resumed.stopped,
            });

            if (resumed.stopped) {
                await ctx.runMutation(internal.agent.threads.endStoppedPause, { threadId: threadId as Id<"threads"> });
                // The stop ended the reply for good, so what it kept through its pause goes with it.
                await discardRunSecrets(ctx, { streamId, threadId });
            }

            // A reply that finishes after an approval gets its suggestions, as any finished reply does. A continuation that saved only tool
            // results has no new reply to suggest for, and a sub-agent's child thread does not get any.
            // The continuation runs as the owner, so the job takes the run's own actor (`config.startedBy`) for the actor gate, billing and the
            // reply-author check: a collaborator's approved reply is theirs. Owner-started replies keep the owner.
            if (subAgentRunId === undefined && !resumed.paused && !resumed.stopped && resumed.savedReply === true) {
                await ctx.scheduler
                    .runAfter(0, internal.chat.functions.generateFollowupSuggestionsForThread, {
                        replyUserId: userId,
                        threadId,
                        userId: config.startedBy ?? userId,
                    })
                    .catch((error: unknown) => {
                        streamLogger.warn(`[ToolApproval] Could not queue the follow-up suggestions of ${threadId}:`, error);
                    });
            }
        } catch (error) {
            streamLogger.error(`[ToolApproval] Continuation failed:`, error);

            const safeMessage = continuationFailureMessage(error);

            // A failure closing the stream must not skip the run's end below.
            try {
                await failRun(ctx, { safeMessage, streamId, threadId, threadStatus: "active" });
            } catch (cleanupError) {
                streamLogger.error(`[ToolApproval] Could not close the failed stream ${streamId}:`, cleanupError);
            }

            // A run this continuation already handed its end to (one that waits again) is not ended by a later failure.
            if (!settled) {
                await settleSubAgentRun(ctx, subAgentRunId, { error: safeMessage, kind: "failed" }, subAgentResume ?? undefined);
            }
        }
    });
