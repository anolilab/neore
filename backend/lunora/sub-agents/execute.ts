/**
 * One sub-agent run: a headless agent run (`runHeadlessAgent`) in a new thread,
 * then its answer posted back to the thread that delegated it. A worker's run
 * (`mode: "worker"`) continues the worker's own thread instead, so it sees every
 * earlier run's messages, and runs on that thread's model.
 *
 * On the `subAgents` queue (at-least-once): the run claims its row first
 * (`claimRun`), so only one delivery ever runs it, and reports once at the end
 * (`completeRun`), which posts once. A delivery killed mid-run is refused on
 * redelivery by the claim, so the loop beats once a minute while it lives
 * (`beatRun`), and the watch (`watchRunBeat`) fails a run whose beat stopped as
 * interrupted; the reaper bounds every run. A run the owner cancels is ended by
 * `cancelRun` at once; this loop sees it between steps (`shouldRunStop`) and
 * stops, and its own `completeRun` then finds the run already ended. Enqueued from the parent run's shard —
 * the owner's — so the child thread, its messages and the post-back all live
 * there.
 *
 * A one-shot child below the depth cap that needs a tool its owner set to `ask` stops on the request instead of
 * losing the tool: the run waits (`awaiting`), its owner answers on the child's thread, and the answer's continuation
 * (`continueAfterToolApproval`) ends the run and posts its answer, once.
 */
import { DEFAULT_CHAT_MODEL } from "@neore/ai/constants";
import { MODEL_LOOKUP } from "@neore/ai/models";
import { v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import { internalAction } from "../_generated/server";
import { runHeadlessAgent } from "../chat/lib/headless-run";
import { readableRunError } from "../chat/lib/agent-run";
import { RUN_BEAT_MS } from "../chat/lib/interrupted-run";
import { toUserFacingError } from "../chat/lib/user-facing-error";
import { isTaskModelAllowed } from "../tasks/logic";
import {
    buildSubAgentPrompt,
    canNest,
    chainMayAskQuestions,
    chainPausesForApproval,
    MESSAGE_WORKER_TOOL_NAME,
    originOfRun,
    resolveSubAgentModel,
    SUB_AGENT_SYSTEM,
    SUB_AGENT_SYSTEM_CAN_ASK,
    SUB_AGENT_TOOL_NAME,
    taskIdOfChainSource,
    WORKER_SYSTEM,
} from "./logic";
import { isRoleModelAllowed, roleInstructionsByOthers, roleSystemText } from "./roles";

/** A failure this run raised itself, whose message is written for the user. */
class SubAgentRunError extends Error {}

export const runSubAgent = internalAction.input({ runId: v.id("subAgentRuns") }).action(async ({ args: { runId }, ctx }) => {
    const claim = await ctx.runMutation(internal.sub_agents.functions.claimRun, { runId });

    if (!claim) {
        console.warn(`[SubAgent] Run ${runId} already claimed or gone — ignoring a redelivered job`);

        return;
    }

    const { userId } = claim;
    // A beat that does not land is not fatal (the next one may), but a loop that stops beating is read as dead.
    // One beat at a time: a tick while one is still in flight is skipped, and that one is awaited before the run
    // returns, so no write outlives it.
    let beatInFlight: Promise<void> | undefined;
    const beat = setInterval(() => {
        beatInFlight ??= ctx
            .runMutation(internal.sub_agents.functions.beatRun, { runId })
            .then(() => undefined)
            .catch((error: unknown) => {
                console.warn(`[SubAgent] Run ${runId}: a heartbeat failed:`, error);
            })
            .finally(() => {
                beatInFlight = undefined;
            });
    }, RUN_BEAT_MS);

    try {
        const taskId = taskIdOfChainSource(claim.chainSource);
        const skillRun = claim.skillSlug
            ? await ctx.runQuery(internal.skills.executor.resolveSkillsForRun, {
                  // The chain's lead bot narrows the skills a delegated run may take, as in its own chat.
                  botThreadId: claim.parentThreadId,
                  organizationId: claim.organizationId,
                  skillSlug: claim.skillSlug,
                  taskId,
                  userId,
              })
            : undefined;

        if (skillRun?.error) {
            throw new SubAgentRunError(skillRun.error);
        }

        if (claim.skillSlug && !skillRun?.invocation) {
            throw new SubAgentRunError(`Skill "${claim.skillSlug}" was not found or is not enabled.`);
        }

        // A task may name the skills its sub-agents run as. Read now, not when the run was admitted: the task can change while it waits.
        if (claim.skillSlug && taskId !== undefined) {
            const { skillIds } = await ctx.runQuery(internal.tasks.scope.getTaskRunLimits, { taskId, userId });

            if (skillIds && !skillIds.includes(skillRun?.invocation?.skillId ?? "")) {
                throw new SubAgentRunError(`This task does not allow the skill "${claim.skillSlug}".`);
            }
        }

        const skill = skillRun?.invocation ? { config: skillRun.invocation.config, instructions: skillRun.invocation.instructions } : undefined;
        const worker = claim.mode === "worker" && claim.childThreadId !== undefined ? claim.childThreadId : undefined;
        const { role } = claim;

        // Another person's skill, or role instructions not the person's own (a project owner's, or written from a sign-in not theirs),
        // reach the lead chat through this run's report, with no row of their own there: the lead and every chat above it are marked
        // before the run starts (`agent/others-words-mark.ts`).
        if (skillRun?.othersWrote === true || roleInstructionsByOthers(role)) {
            await ctx.runMutation(internal.agent.others_words_mark.markOthersWordsOfRun, { threadId: claim.parentThreadId, userId });
        }

        // A role's run is on its model (a worker's: its thread's, which starts as the role's) or does not run: no other
        // model stands in for it quietly.
        const roleModel = role && (worker ? (claim.model ?? role.model) : role.model);

        if (role && roleModel && !isRoleModelAllowed(roleModel)) {
            throw new SubAgentRunError(
                worker
                    ? `This worker's model (${roleModel}) can no longer run sub-agents. Pick another one in the worker's model picker, or start a new worker.`
                    : `The ${role.name} role's model (${roleModel}) can no longer run sub-agents. Pick another one in Settings → Sub-agent roles.`,
            );
        }

        // A worker keeps its own model: the thread's, not the lead's and not a skill's. A role's model wins over a skill's.
        const model =
            roleModel ||
            resolveSubAgentModel({
                defaultModel: DEFAULT_CHAT_MODEL,
                isAllowed: (id) => isTaskModelAllowed(id, (lookupId) => MODEL_LOOKUP.get(lookupId)),
                parentModel: worker ? claim.model : claim.parentModel,
                preferredModel: worker ? undefined : skill?.config?.preferredModel,
            });
        // An account deletion may have started since the claim; a thread created now would land behind the
        // step that erased the threads, and a worker's thread is about to be written to.
        const assertCanRun = async () => {
            if (!(await ctx.runQuery(internal.tasks.internal.canRunForUser, { userId }))) {
                throw new SubAgentRunError("This account is being deleted.");
            }

            // Cancelled between the claim and now: no thread, no first step.
            if (await ctx.runQuery(internal.sub_agents.functions.shouldRunStop, { runId })) {
                throw new SubAgentRunError("This sub-agent was stopped.");
            }
        };

        if (worker) {
            await assertCanRun();
        }

        const { paused, text } = await runHeadlessAgent(ctx, {
            feature: "sub_agent",
            organizationId: claim.organizationId ?? null,
            // The parent's `delegateToSubAgent` call only ran past its permission
            // check (approved, or set to `auto`), so that consent carries into
            // this child and nesting stays reachable. At the depth cap the
            // grant is withheld, and the tools with it (`withheldTools` below).
            ...(canNest(claim.depth) && { approvedTools: [SUB_AGENT_TOOL_NAME, MESSAGE_WORKER_TOOL_NAME] }),
            beforeThread: assertCanRun,
            ...(claim.chainSource !== undefined && { chainSource: claim.chainSource }),
            ...(claim.chainTaskRunId !== undefined && { chainTaskRunId: claim.chainTaskRunId }),
            keepThreadStatus: worker !== undefined,
            // Supervised while the chat that started it is; a worker's own thread can be set stricter and leads to that chat.
            leadThreadId: worker ?? claim.parentThreadId,
            memory: false,
            model,
            // A bot's chain runs under the bot's mode where it asks more; a worker reads it through its own thread.
            modeThreadId: claim.parentThreadId,
            onThread: async (childThreadId) => {
                const linked = await ctx.runMutation(internal.sub_agents.functions.attachChildThread, { childThreadId, runId });

                // Stopped after the check in `beforeThread`: nothing points at the
                // new thread, so remove it and run no step.
                if (!linked) {
                    await ctx
                        .runAction(internal.agent.threads.deleteAllForThreadIdSync, { threadId: childThreadId as Id<"threads"> })
                        .catch((error: unknown) => console.error(`[SubAgent] Run ${runId}: could not remove the unlinked thread ${childThreadId}:`, error));

                    throw new SubAgentRunError("This sub-agent was stopped.");
                }
            },
            // A nested dispatch carries what reached this run, so an unattended chain is not read as the lead's own.
            origin: originOfRun(claim.dispatchedBy),
            // A one-shot child keeps the tools its owner set to `ask` and pauses on them, whether the owner's turn, a task or a
            // trigger started its chain: the pause notifies the owner (`recordPendingToolApprovals`), who answers on the child's
            // thread. A worker's are removed, as before, and so are those of an eval's chain, which measures a headless answer
            // (`chainPausesForApproval`). The depth
            // cap limits delegation only: a child there keeps its other `ask` tools, but the dispatch tools are withheld
            // rather than left to ask for a nesting that would be refused.
            ...(claim.mode !== "worker" && chainPausesForApproval(claim.chainSource) && { pauseForApproval: { subAgentRunId: runId } }),
            ...(!canNest(claim.depth) && { withheldTools: [SUB_AGENT_TOOL_NAME, MESSAGE_WORKER_TOOL_NAME] }),
            // A coding agent on a computer reads files anyone may have written, and the worker can open any address.
            personalization: claim.leadOnComputer ? "none" : "full",
            // A message the user typed into the worker's thread is the prompt as written, and saved as typed.
            ...(worker && claim.clientId !== undefined ? { prompt: claim.task, promptTyped: true as const } : { prompt: buildSubAgentPrompt(claim.task) }),
            // A failed read is not a stop request: the run goes on and asks again after the next step.
            shouldStop: async () =>
                await ctx.runQuery(internal.sub_agents.functions.shouldRunStop, { runId }).catch((error: unknown) => {
                    console.warn(`[SubAgent] Run ${runId}: could not check for a stop request:`, error);

                    return false;
                }),
            ...(role?.reasoningEffort !== undefined && { reasoningEffort: role.reasoningEffort }),
            skill,
            skipUnread: true,
            system: [worker ? WORKER_SYSTEM : SUB_AGENT_SYSTEM, ...(role ? [roleSystemText(role)] : [])].join("\n\n"),
            // A one-shot child that keeps `askUser` (after its allowlist) may ask; one without it keeps the text above.
            ...(claim.mode !== "worker" &&
                chainPausesForApproval(claim.chainSource) &&
                chainMayAskQuestions(claim.chainSource, originOfRun(claim.dispatchedBy)) && {
                    systemWhenAsking: [SUB_AGENT_SYSTEM_CAN_ASK, ...(role ? [roleSystemText(role)] : [])].join("\n\n"),
                }),
            thread: worker ? { threadId: worker } : { tags: ["sub-agent"], title: `Sub-agent: ${claim.task}`.split("\n", 1)[0]!.slice(0, 120) },
            toolAllowlist: claim.toolAllowlist,
            tools: "headless",
            ...(claim.skillSlug &&
                skillRun?.invocation && {
                    usageSkill: { name: `/${claim.skillSlug}`, ...(skillRun.invocation.skillId && { id: skillRun.invocation.skillId }) },
                }),
            userId,
        });

        // Stopped on an approval request: recording it moved the run to `awaiting` before the owner was told, or ended it refused
        // (`recordPendingToolApprovals`). Either way the run is settled; the answer's continuation ends a waiting one (`chat/execute.ts`).
        if (paused) {
            return;
        }

        await ctx.runMutation(internal.sub_agents.functions.completeRun, { outcome: { kind: "succeeded", result: text }, runId });
    } catch (error) {
        console.error(`[SubAgent] Run ${runId} failed:`, error);

        const message = error instanceof SubAgentRunError ? error.message : (readableRunError(error) ?? toUserFacingError(error, { customEndpoint: false }));

        await ctx.runMutation(internal.sub_agents.functions.completeRun, { outcome: { error: message, kind: "failed" }, runId });
    } finally {
        clearInterval(beat);
        await beatInFlight;
    }
});
