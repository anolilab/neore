/**
 * Host turn output, server side (acp-agent-host.md §4.2–4.3): the internal functions behind
 * `POST /hosts/ingest` (`acp/http.ts`).
 *
 * - {@link verifyHostPost}: a query on the owner's shard that loads the device, checks the `turn` signature and
 *   freshness, and returns the owner. The action never sees the secret.
 * - {@link applyHostEvents}: ONE mutation per post. The rate limit comes first, then the owner comparisons (an
 *   internal mutation runs without RLS, so nothing else stands between a verified device and a thread), then the
 *   claim by `(turnId, seq)`: events at or before the last stored `seq` are dropped, a post that starts past
 *   the next free `seq` answers `gap`, and the rest are written. A turn that begins while the session's previous
 *   turn is still live answers `busy` (the host retries: the earlier turn's end is still on its way).
 *
 * `lastSeq` is never a counter on the stream row (a write per post would re-run `getActiveStreamForThread` for
 * every viewer); it is the last chunk of `by_streamId_seq`, so every event, tool and permission events and the
 * end of the turn included, writes a chunk.
 */
import type { Infer } from "lunorash/server";
import { v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internal } from "../_generated/internal";
import { internalMutation, internalQuery } from "../_generated/server";
import { addMessagesHandler } from "../agent/messages";
import { insertThread, patchThread, threadHostFields } from "../agent/table-writes";
import { isWorkerThread } from "../sub-agents/worker-thread";
import {
    appendHostChunk,
    bumpedExpiry,
    createHostStream,
    isForwardHostState,
    isLiveStream,
    markHostStreamInterrupted,
    nextHostSeq,
    updateHostStream,
} from "../chat/streaming/persistent/host";
import { logger } from "../lib/logger";
import { COMPUTER_MARKS, userTextContent } from "../lib/not-typed-text";
import { patchRow, withoutUndefined } from "../lib/patch";
import { noteShardDue } from "../lib/shard-housekeeping";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { checkRateLimit } from "../lib/rate-limiter";
import { MAX_LENGTH } from "../lib/validators";
import { patchDeviceCall } from "../devices/lib/call-writes";
import type { SteerOutcome } from "./lib/host-steers";
import { fixedReasonOf, recordCheckpointEvent } from "./lib/checkpoint-rows";
import { confirmedOf, mergeAgentState, sameReportedFields, settledBy } from "./lib/agent-state";
import { ANSWER_MINUTES, MAX_EVENTS_PER_POST } from "./lib/constants";
import { endLiveHostTurns, finishHostTurn, noteLateReceipt } from "./lib/finish";
import { activeMove } from "./lib/move-marker";
import { appendOwnTurnRow, followsImpersonatedTurn } from "./lib/own-turn";
import { isQuestionPauseId, parseQuestionPause, permissionPauseId, QUESTION_PAUSE_ID_MAX, questionPauseId } from "./lib/question-pause";
import { questionSlotsAfter } from "./lib/question-record";
import { isHostRunThread } from "./lib/host-thread";
import { originRefusalOf, saysUnreached } from "./lib/origin";
import { applyImportTurns, isImportEvent, openImport } from "./lib/import";
import { rememberOpenedRunner } from "./lib/project-runner";
import { reapExpiredHostStreams } from "./lib/reap";
import { reviveTimedOutStream } from "./lib/revive";
import { noteRunUnreached } from "./lib/run-origin";
import { dropBranchLinks, settleForkFallback } from "./lib/fork-fallback";
import { markReattachFailed, nativeIdFits, reattachFailureOf } from "./lib/reattach";
import { pendingHandoffOf } from "./lib/pending-handoff";
import { endPreview } from "./lib/preview";
import { endStartingSession } from "./lib/calls";
import { revokeTokensOfSession } from "./lib/gateway-token";
import { markHandoffFetched } from "./lib/handoff-work";
import { reportedStopOf } from "./lib/host-stop";
import { settleFailedMove } from "./lib/move-end";
import { chatOfGoneSession, isSessionOver } from "./lib/session-over";
import { taintOfHandedOver } from "./lib/session-taint";
import { endSessionRow, sessionOfThread, touchSession } from "./lib/sessions";
import { beginsNoWork, goesOnWithUntypedWork, UNTYPED_WORK } from "./lib/untyped-work";
import { recordWorkCheckpoint } from "./lib/work-checkpoint";
import { isDesktopApp, recordFirstSignedUse } from "../devices/lib/state";
import { TAINT_VERSION } from "../devices/lib/taint-version";
import { notifyQuietly } from "../notifications/notify";
import { HOST_PERMISSION_ALERT_GRACE_MS, hostPermissionKey, markHostPermissionAlertsRead } from "./lib/permission-alert";
import { verifyDeviceRequest } from "./lib/verify-device";
import { isWorktreeBranch, markWorktreeFailed, WORKTREE_NOT_USED_REASON } from "./lib/worktree";
import type { CloseReason, vAgentUsage } from "./validators";
import { vCloseReason, vHostEvent } from "./validators";

type Event = Infer<typeof vHostEvent>;
type Usage = Infer<typeof vAgentUsage>;

/** Who owns the device whose signed post this is, or null: unknown or revoked device, bad signature, stale post. */
export const verifyHostPost = internalQuery
    .input({ deviceId: v.string().max(MAX_LENGTH.id), now: v.number(), payload: v.string().max(MAX_LENGTH.document), signature: v.string().max(128) })
    .output(v.union(v.null(), v.object({ userId: v.string() })))
    .query(async ({ args, ctx }) => {
        const verified = await verifyDeviceRequest(ctx, { ...args, domain: "turn" });

        return verified ? { userId: verified.userId } : null;
    });

const vApplyResult = v.union(
    // `existing`: an import found the agent session already here (imported before, or run here). `stopped`: a turn's post found it ended by a Stop
    // (not the reaper's, and not in a worker's thread), so the computer also ends what it runs beside the turn (the repository's setup script).
    v.object({
        ended: v.boolean(),
        existing: v.optional(v.boolean()),
        next: v.number(),
        outcome: v.literal("applied"),
        stopped: v.optional(v.boolean()),
        threadId: v.optional(v.string()),
    }),
    v.object({ next: v.number(), outcome: v.literal("gap") }),
    v.object({ outcome: v.literal("refused") }),
    v.object({ outcome: v.literal("limited") }),
    v.object({ outcome: v.literal("busy") }),
);

type ApplyResult = Infer<typeof vApplyResult>;

const REFUSED: ApplyResult = { outcome: "refused" };

/** A host thread's title: the agent and the folder, never a path. */
const sessionTitle = (event: Extract<Event, { kind: "session_open" }>): string => `${event.agentLabel} · ${event.folderLabel}`.slice(0, MAX_LENGTH.short);

/** What an open says of the worktree a session was started for: the branch the computer made, or that the session runs in the shared folder itself. */
const worktreeOpenFields = (reported: { branch: string } | undefined) =>
    reported !== undefined && isWorktreeBranch(reported.branch)
        ? { worktreeBranch: reported.branch, worktreeState: "active" as const }
        : { worktreeReason: WORKTREE_NOT_USED_REASON, worktreeState: "failed" as const };

/**
 * `session_open`: creates the host thread and its session, or finds them again. The desktop's own session id
 * (`hostSessionId`, indexed with the device) makes a redelivered open the same session, not a second thread.
 */
const openSession = async (ctx: MutationCtx, device: Doc<"devices">, hostSessionId: string, events: Event[], now: number): Promise<ApplyResult> => {
    const [received] = events;

    if (events.length !== 1 || received?.kind !== "session_open") {
        return REFUSED;
    }

    // An id the computer's core would refuse to load again is never stored, so a later switch cannot choose it.
    const open = received.nativeSessionId !== undefined && !nativeIdFits(received.nativeSessionId) ? { ...received, nativeSessionId: undefined } : received;

    const existing = await ctx.db.acpSessions.findFirst({ where: { deviceId: device._id, hostSessionId } });

    if (existing) {
        // A session started as a fork that the agent did not fork (`fork_unsupported`, `fork_failed`) opened fresh: it holds none of the
        // source chat's conversation, so the chat is not a branch of it, and the link made when the fork was queued is taken back. Whatever
        // the session's state now (the chat may have been deleted, which ends it, and restored since). Once: the row records that it was
        // handled, so a report sent again after a prompt adds no second divider and attaches no second summary.
        // Only for the thread's current session: a delete and restore can leave an earlier session's report pending while a switch has
        // opened the next one, and its divider and summary would then land in the thread of an agent that never lacked the history.
        // A session still waiting on its fork result that opens with no verdict at all was opened by a computer that does not fork (an older
        // desktop sends none, and one that forks always does): its agent is as fresh as after a failed fork, so it is handled the same way.
        const notForked = open.fork === undefined ? existing.awaitingForkResult === true : open.fork.forked === false;
        const currentSession = notForked && existing.forkFallbackAt === undefined ? await sessionOfThread(ctx, existing.threadId) : null;
        const handleFallback = currentSession?._id === existing._id;

        // The agent has answered, whichever way (an older desktop sends no fork report), and a fallback is handled in this same transaction:
        // turns are taken again, and a report sent twice finds the mark.
        if (handleFallback) {
            await settleForkFallback(ctx, existing, now);
        } else if (existing.awaitingForkResult === true) {
            await patchRow(ctx.db, "acpSessions", existing, { awaitingForkResult: undefined, forkSourceThreadId: undefined });

            // A fork that did not fork, reported after a newer session became the chat's current one (a message reopened it, or an agent
            // switch): the chat is not a branch of the source whichever session is current, so the link goes as it does for the current one.
            // Not the fallback's divider and handoff: those belong to the session the chat now runs on.
            if (notForked) {
                await dropBranchLinks(ctx, existing.threadId);
            }
        }

        // A thread deleted in the app ends its session: the desktop learns it is over instead of posting into it.
        const thread = await ctx.db.get("threads", existing.threadId as Id<"threads">);

        if ((!thread || thread.deleted) && existing.status !== "ended") {
            await ctx.db.patch("acpSessions", existing._id, { status: "ended", updatedAt: now });
            await revokeTokensOfSession(ctx, existing, now);
            await endPreview(ctx, existing);

            return { ended: true, next: 0, outcome: "applied", threadId: existing.threadId as string };
        }

        // A session started from the web (`startHostSession`) waits as `starting` for this: the agent is up. The agent
        // can also report more once it has been used; the thread and session stay as they are. A delayed or
        // replayed open carries an older report and must not roll the stored one back: only a strictly newer one
        // replaces it (an equal time keeps what is stored), and a time ahead of this clock is taken as now, so one
        // future-dated report cannot shut out every later one.
        const reportedAt = open.capabilities ? Math.min(open.capabilities.reportedAt, now) : 0;
        const newerReport = open.capabilities !== undefined && reportedAt > (existing.capabilities?.reportedAt ?? 0);
        const opened = existing.status === "starting";
        // Once, as the session opens; a session that asked for no worktree ignores the field.
        const worktreeFields = opened && existing.worktreeId !== undefined ? worktreeOpenFields(open.worktree) : {};

        // A session the backend started with a saved session id (`openHostSession` records it on the row) that the agent
        // did not end up in: the thread says so and hands the conversation over instead. An agent that cannot say it
        // loaded the session counts as one that did not.
        const requestedNativeId = opened ? existing.nativeSessionId : undefined;
        const reattachFailure = requestedNativeId === undefined ? undefined : reattachFailureOf(requestedNativeId, open);

        if (reattachFailure !== undefined) {
            await markReattachFailed(ctx, existing.threadId, reattachFailure);

            // A resumed session was opened without the taint of a handoff, since loading its own session hands nothing over. Now the conversation is handed over.
            if (existing.resumed === true) {
                await ctx.db.patch("acpSessions", existing._id, { taintedBy: taintOfHandedOver(existing) });
            }

            // An agent that reported no id of its own leaves the asked-for one on the row, which would send a later switch
            // back to the same session that just failed to load.
            if (open.nativeSessionId === undefined) {
                await patchRow(ctx.db, "acpSessions", existing, { nativeSessionId: undefined });
            }
        }

        // The agent's own session id, kept for an import to find and a later reattach to use (S6); set once. One the agent
        // did not load is not the session it opened, so the id it opened replaces it.
        const learnedNativeId = existing.nativeSessionId === undefined || reattachFailure !== undefined ? open.nativeSessionId : undefined;
        // A message sent while the agent was still starting (§4.6) is waiting for it: the session opens already busy.
        const opening =
            opened &&
            (await ctx.db.persistentStreams.findFirst({
                where: { producer: "host", status: { in: ["pending", "streaming"] }, threadId: existing.threadId },
            })) !== null;

        if (existing.status !== "ended" && "worktreeState" in worktreeFields && worktreeFields.worktreeState === "active") {
            await markHandoffFetched(ctx, existing, now);
        }

        if (existing.status !== "ended" && (opened || newerReport || learnedNativeId !== undefined)) {
            await ctx.db.patch("acpSessions", existing._id, {
                updatedAt: now,
                ...worktreeFields,
                ...(newerReport && open.capabilities && { capabilities: { ...open.capabilities, reportedAt } }),
                ...(learnedNativeId !== undefined && { nativeSessionId: learnedNativeId }),
                ...(opened && open.withoutProject === true && { withoutProject: true }),
                ...(opened && { lastEventAt: now, status: opening ? ("busy" as const) : ("idle" as const) }),
            });
        }

        // The runner a project remembers is the one that opened: a start the computer refused or never opened records nothing.
        // Its own mutation: the record reads `.global()` rows and writes settings, and none of that may roll this open back.
        // The catch sees only a refusal inside the transaction; the job is handed to the scheduler after the commit, and a failed
        // handoff there is kept in Lunora's outbox and retried, without failing this post.
        // The job is named onto the device owner's shard, where the session lives.
        // One of several agents with the same task was not picked over the others, so none of them becomes the project's runner.
        if (opened && thread?.projectId && existing.fanOutId === undefined) {
            try {
                await runAfterOnShard(
                    ctx.scheduler,
                    0,
                    internal.acp.ingest.recordOpenedRunner,
                    { openedAt: now, projectId: thread.projectId, sessionId: existing._id },
                    device.userId,
                );
            } catch (error) {
                logger.warn("acp: the project's runner default was not scheduled", {
                    error: error instanceof Error ? error.message : String(error),
                    sessionId: existing._id,
                    threadId: existing.threadId,
                });
            }
        }

        return { ended: existing.status === "ended", next: 0, outcome: "applied", threadId: existing.threadId as string };
    }

    // A chat deleted for good took its session row with it: an open that arrives again is that session, not a new one, and makes no chat.
    const goneChat = await chatOfGoneSession(ctx, device, hostSessionId);

    if (goneChat !== null) {
        return { ended: true, next: 0, outcome: "applied", ...(goneChat !== "" && { threadId: goneChat }) };
    }

    const threadId = await insertThread(ctx.db, {
        createdBy: device.userId,
        ...threadHostFields({ agentKey: open.agentKey, agentLabel: open.agentLabel, deviceId: device._id }),
        mode: "text",
        model: open.agentKey,
        runner: "host",
        status: "active",
        tags: ["chat", "host"],
        title: sessionTitle(open),
        updatedAt: now,
        userId: device.userId,
    });

    await ctx.db.insert("acpSessions", {
        agentKey: open.agentKey,
        agentLabel: open.agentLabel,
        createdAt: now,
        deviceId: device._id,
        folderId: open.folderId,
        folderLabel: open.folderLabel,
        hostSessionId,
        lastEventAt: now,
        status: "idle",
        // Started on the computer and new: nothing it could have been given is unnamed.
        taintVersion: TAINT_VERSION,
        threadId,
        updatedAt: now,
        userId: device.userId,
        ...(open.capabilities && { capabilities: { ...open.capabilities, reportedAt: Math.min(open.capabilities.reportedAt, now) } }),
        ...(open.nativeSessionId !== undefined && { nativeSessionId: open.nativeSessionId }),
    });

    return { ended: false, next: 0, outcome: "applied", threadId: threadId as string };
};

/**
 * A usage report as it is stored: with the cost it kept from before, when it did not restate one (never an `undefined` value: the store refuses it).
 * An estimate it takes back is not kept; a cost the agent named is.
 */
const withKeptCost = (usage: Usage, stored: Usage | undefined): Usage => {
    const isTakenBack = usage.noEstimate === true && stored?.cost?.estimated === true;
    const cost = usage.cost ?? (isTakenBack ? undefined : stored?.cost);

    return { size: usage.size, used: usage.used, ...(cost !== undefined && { cost }) };
};

/** The same reported usage, field by field: stored values come back in whatever order the store keeps them. */
const sameUsage = (a: Usage | undefined, b: Usage | undefined): boolean =>
    a?.used === b?.used &&
    a?.size === b?.size &&
    a?.cost?.amount === b?.cost?.amount &&
    a?.cost?.currency === b?.cost?.currency &&
    a?.cost?.estimated === b?.cost?.estimated;

/**
 * A `session_state` report: each field present replaces the stored one, an absent field keeps it. A report older than the
 * one applied is dropped. One whose values are already stored writes only its ordering (`agentStateAt`, `agentStateSeq`), so a
 * later older report cannot overwrite it. Answered "applied" either way, so the desktop does not resend it. Not claim-once:
 * writing the same values twice changes nothing.
 */
const applySessionState = async (
    ctx: MutationCtx,
    device: Doc<"devices">,
    hostSessionId: string,
    event: Extract<Event, { kind: "session_state" }>,
    now: number,
): Promise<ApplyResult> => {
    const session = await ctx.db.acpSessions.findFirst({ where: { deviceId: device._id, hostSessionId } });

    if (!session || session.userId !== device.userId) {
        return REFUSED;
    }

    // The time is capped to the server clock, which is what the stored `agentStateAt` shows. A desktop clock running ahead cannot
    // order a report by its own time: a report that carries the desktop's sequence number is ordered by it (the newest observation
    // wins whatever the clocks say), and only a report without one (an older desktop) is ordered by its time, as before.
    // The report is stored even after the session closed: a debounced report can outlive its close, and its usage is the final one.
    const at = Math.min(event.at, now);
    const older =
        event.seq === undefined
            ? session.agentStateAt !== undefined && at < session.agentStateAt
            : session.agentStateSeq !== undefined && event.seq <= session.agentStateSeq;

    if (older) {
        return { ended: false, next: 0, outcome: "applied" };
    }

    const ordering = withoutUndefined({ agentStateSeq: event.seq });

    // A usage report that leaves the cost out keeps the cost reported before: the agent's cost is cumulative.
    const usage = event.usage === undefined ? undefined : withKeptCost(event.usage, session.agentState?.usage);
    const usageChanged = usage !== undefined && !sameUsage(usage, session.agentState?.usage);
    const changed = usageChanged || !sameReportedFields(session.agentState, event);

    // An option change refused without a known outcome is settled by the agent's own report of its value (a late answer, or a
    // restart before the answer was recorded): the record then says it was confirmed.
    const stored = session.optionResult;
    const settled = stored !== undefined && settledBy(stored, event);

    // The watermark is stored with every accepted report, changed or not: a report that repeats the stored values still records
    // its sequence, so a delayed older report that arrives later is dropped instead of overwriting the newest observation. The
    // desktop does not post a report whose values the backend already holds, so the row is written for each change.
    await ctx.db.patch("acpSessions", session._id, {
        ...(changed && { agentState: mergeAgentState(session.agentState, { ...event, ...(usage !== undefined && { usage }) }) }),
        agentStateAt: at,
        ...ordering,
        ...(settled && stored !== undefined && { optionResult: confirmedOf(stored) }),
    });

    return { ended: false, next: 0, outcome: "applied" };
};

/**
 * `worktree_failed`: the computer could not make the worktree this session was started for, so it started no agent. The session row says so
 * with a phrase from the fixed list (`acp/lib/worktree.ts`), and the session ends as one whose start was refused: a message held for it fails now
 * instead of waiting out the grace. Only for a session still `starting` that asked for a worktree and was not told it has one; a repeat of a
 * report already applied is answered as applied. Never starts anything.
 */
const applyWorktreeFailure = async (
    ctx: MutationCtx,
    device: Doc<"devices">,
    hostSessionId: string,
    event: Extract<Event, { kind: "worktree_failed" }>,
    now: number,
): Promise<ApplyResult> => {
    const session = await ctx.db.acpSessions.findFirst({ where: { deviceId: device._id, hostSessionId } });

    if (!session || session.userId !== device.userId || session.worktreeId === undefined) {
        return REFUSED;
    }

    if (session.worktreeState === "failed") {
        return { ended: session.status === "ended", next: 0, outcome: "applied", threadId: session.threadId as string };
    }

    if (session.status !== "starting") {
        return REFUSED;
    }

    await markWorktreeFailed(ctx, session, event.reason);
    await endStartingSession(ctx, device._id, hostSessionId, now, { neverOpened: true });

    return { ended: true, next: 0, outcome: "applied", threadId: session.threadId as string };
};

/**
 * `start_failed`: the computer could not start the agent and says why with a code (the agent is signed out there). The session row keeps the
 * code and ends as a start that never opened, so a message held for it fails now. Only for a session still `starting` or already ended (its grace ran out first), never one that opened; a repeat of a report
 * already applied is answered as applied. Never starts anything, and never changes a session that opened.
 */
const applyStartFailure = async (
    ctx: MutationCtx,
    device: Doc<"devices">,
    hostSessionId: string,
    event: Extract<Event, { kind: "start_failed" }>,
    now: number,
): Promise<ApplyResult> => {
    const session = await ctx.db.acpSessions.findFirst({ where: { deviceId: device._id, hostSessionId } });

    if (!session || session.userId !== device.userId) {
        return REFUSED;
    }

    if (session.startFailure === event.code) {
        return { ended: session.status === "ended", next: 0, outcome: "applied", threadId: session.threadId as string };
    }

    // A session whose start grace ran out before this report came is already `ended`; it still records why. One that opened (`idle`, `busy`) never gets it.
    if (session.status !== "starting" && session.status !== "ended") {
        return REFUSED;
    }

    await ctx.db.patch("acpSessions", session._id, { startFailure: event.code });
    await endStartingSession(ctx, device._id, hostSessionId, now, {
        ...(event.code === "project_untrusted" && { refusal: event.code }),
        neverOpened: true,
    });

    return { ended: true, next: 0, outcome: "applied", threadId: session.threadId as string };
};

/**
 * What became of words added to a turn, recorded on the call that carried them (`deviceCalls.steerOutcome`): once, only for a steer call of THIS computer and its
 * owner (and, when the event names a thread, that thread), and never from a call that is not one. An id that matches none is ignored: a refused post would end the
 * turn's posting, and the words are shown or not by the chunk alone.
 */
const recordSteerOutcome = async (
    ctx: MutationCtx,
    device: Doc<"devices">,
    event: { callId: string; outcome: SteerOutcome },
    threadId?: Id<"threads">,
): Promise<void> => {
    const callId = ctx.db.normalizeId("deviceCalls", event.callId);
    const call = callId === null ? null : await ctx.db.deviceCalls.findFirst({ where: { _id: callId } });

    if (
        !call ||
        call.deviceId !== device._id ||
        call.userId !== device.userId ||
        call.toolName !== "acp_send" ||
        // Once: what the computer said first stands, except that words it handed back to start as the next message can still be dropped (a Stop, a refusal behind the turn).
        (call.steerOutcome !== "sent" && !(call.steerOutcome === "handed_back" && event.outcome === "dropped")) ||
        (threadId !== undefined && call.threadId !== threadId)
    ) {
        return;
    }

    await patchDeviceCall(ctx, call._id, { steerOutcome: event.outcome });
};

/** The post that carries a `steer_outcome`: one event, turn-less, on its own (the words did not go into a turn, so no turn takes the post). */
const applySteerOutcome = async (ctx: MutationCtx, device: Doc<"devices">, event: Extract<Event, { kind: "steer_outcome" }>): Promise<ApplyResult> => {
    await recordSteerOutcome(ctx, device, event);

    return { ended: false, next: 0, outcome: "applied" };
};

/**
 * The desktop's session ended: the session ends now instead of waiting to be read as stale. A turn still live on it
 * lost its host's end (the desktop sends the close only after delivering its turns), so it ends as interrupted.
 * Answers success for a session it does not know or has already ended: the desktop has nothing more to try.
 */
const closeSession = async (ctx: MutationCtx, device: Doc<"devices">, hostSessionId: string, now: number, reason?: CloseReason): Promise<ApplyResult> => {
    const session = await ctx.db.acpSessions.findFirst({ where: { deviceId: device._id, hostSessionId } });

    if (!session || session.status === "ended") {
        return { ended: true, next: 0, outcome: "applied" };
    }

    // Ended first: a worker run that finishes with its turn starts the next queued message, and must find the session gone.
    await endSessionRow(ctx, session, now);

    // Closed before its agent ever opened it: the chat can go on with a fresh session on the next message (`canReopenSession`).
    if (session.status === "starting") {
        await ctx.db.patch("acpSessions", session._id, { openFailed: true });
        // A moved session that never opened: the chat did not move (`lib/move-end.ts#settleFailedMove`).
        await settleFailedMove(ctx, session._id);
    }

    // The app stopped, or the agent did not answer a Stop: the session opened and the person did not end it, so the chat goes on in a new one
    // (`session-resume.ts`). Only this close of a live session sets it: one already ended (a removed computer, a deleted chat, a person's close) returned above.
    if (reason !== undefined && session.status !== "starting") {
        await ctx.db.patch("acpSessions", session._id, { stoppedBy: reason });
    }

    // A fork closed before its agent opened never held the source's conversation: the chat is not a branch of it, as a fork that did not fork.
    if (session.awaitingForkResult === true) {
        await dropBranchLinks(ctx, session.threadId);
    }

    await endLiveHostTurns(ctx, session.threadId, { neverSent: session.status === "starting", reason: "interrupted" }, now);

    return { ended: true, next: 0, outcome: "applied", threadId: session.threadId as string };
};

/** Events that come from the agent itself: the first of them moves a turn to `running`. */
const isAgentEvent = (event: Event): boolean =>
    // A file checkpoint's state is the computer's own bookkeeping around the turn, not the agent speaking: it must not move the turn to `running`
    // or record the account guidance as handed over.
    // The same goes for a word about the server an agent is linked to: it comes before the agent has heard the prompt.
    event.kind !== "turn_start" &&
    event.kind !== "turn_end" &&
    event.kind !== "session_open" &&
    event.kind !== "checkpoint" &&
    event.kind !== "linked_server" &&
    // The person's words, taken by the agent at a safe point: the computer reporting its own step, not the agent speaking.
    event.kind !== "steer" &&
    event.kind !== "steer_outcome";

/** Chunks read to find a word of the agent's: the computer's own, before it has the prompt, are fewer. */
const FIRST_CHUNKS = 10;

/** Whether the agent itself was heard of in a turn that has `next` chunks. */
const wasAgentHeard = async (ctx: Pick<MutationCtx, "db">, streamId: Id<"persistentStreams">, next: number): Promise<boolean> => {
    if (next > FIRST_CHUNKS) {
        return true;
    }

    const { page } = await ctx.db.persistentChunks.findMany({ limit: FIRST_CHUNKS, where: { streamId } });

    return page.some(({ event }) => event === undefined || isAgentEvent(event));
};

/** The chunk an event leaves. Text and reasoning are the chunk's own fields; anything else rides as `event`. */
const chunkFor = (event: Event): Pick<Doc<"persistentChunks">, "event" | "reasoning" | "text"> => {
    if (event.kind === "text") {
        return { text: event.text };
    }

    if (event.kind === "reasoning") {
        return { reasoning: event.text, text: "" };
    }

    // The prompt is the user's saved message; the chunk only claims the slot. A turn's summary lives on the saved
    // reply, so its patch is not kept a second time for every reader of the stream.
    if (event.kind === "turn_end") {
        return { event: { kind: "turn_end", reason: event.reason, ...(event.error !== undefined && { error: event.error }) }, text: "" };
    }

    // A checkpoint's reason is stored as the fixed token the row keeps (`recordCheckpointEvent`), not as the word the computer sent.
    if (event.kind === "checkpoint" && event.reason !== undefined) {
        return { event: { ...event, reason: fixedReasonOf(event.reason) }, text: "" };
    }

    return { event: event.kind === "turn_start" ? { kind: "turn_start", text: "" } : event, text: "" };
};

const pendingAfter = (pending: string[], event: Event, seq: number): string[] => {
    if (event.kind === "permission_request") {
        const entry = permissionPauseId(event.requestId);

        return pending.includes(entry) ? pending : [...pending, entry];
    }

    if (event.kind === "permission_resolved") {
        return pending.filter((entry) => entry !== permissionPauseId(event.requestId));
    }

    if (event.kind === "question_request") {
        // A repeated request of one still waiting is the same question: its entry keeps the slot of the first.
        return pending.some((entry) => parseQuestionPause(entry)?.requestId === event.requestId)
            ? pending
            : [...pending, questionPauseId(seq, event.requestId)];
    }

    if (event.kind === "question_resolved") {
        return pending.filter((entry) => parseQuestionPause(entry)?.requestId !== event.requestId);
    }

    return pending;
};

/** What one event does to the stream's permission pause: the list after it, the pause it opened, whether it closed one. */
export interface PauseStep {
    /** The list was non-empty before this event and is empty after it. */
    closed: boolean;
    /**
     * The pause (the slot and the list entry of its request) that this event opened: the list went from empty to non-empty. A question's entry
     * is prefixed (`lib/question-pause.ts`), which is how its alert is told from a permission's.
     */
    opened?: { requestId: string; seq: number };
    pending: string[];
}

/** Folds one event, at slot `seq`, into the pause state (`applyTurnPost`). */
export const pauseAfter = (pending: string[], event: Event, seq: number): PauseStep => {
    const after = pendingAfter(pending, event, seq);
    const closed = pending.length > 0 && after.length === 0;

    if (pending.length === 0 && after.length > 0 && (event.kind === "permission_request" || event.kind === "question_request")) {
        return { closed, opened: { requestId: after.at(-1) ?? "", seq }, pending: after };
    }

    return { closed, pending: after };
};

/** The prompt of a turn that began on the computer, as the person's message. Not `typed`, it is saved with the `computer` not-typed mark. */
const savePrompt = async (
    ctx: MutationCtx,
    prompt: { carriesHandoff: boolean; session: Doc<"acpSessions">; text: string; threadId: Id<"threads">; typed: boolean; userId: string },
): Promise<string | undefined> => {
    const marks = prompt.typed ? {} : COMPUTER_MARKS;
    // What goes with it can be work nobody typed, and no later row would say that the agent has it (`lib/untyped-work.ts`).
    const leavesUntypedWork =
        prompt.carriesHandoff && beginsNoWork(prompt.text, marks) && (await goesOnWithUntypedWork(ctx, { session: prompt.session, threadId: prompt.threadId }));
    const { messages } = await addMessagesHandler(ctx, {
        fromUser: true,
        messages: [
            {
                message: { content: userTextContent(prompt.text, marks), role: "user" },
                ...(leavesUntypedWork && { providerMetadata: UNTYPED_WORK }),
                status: "success",
            },
        ],
        threadId: prompt.threadId,
        ...(prompt.typed && { typedHere: true as const }),
        userId: prompt.userId,
    });

    return messages[0]?._id;
};

const applyTurnPost = async (
    ctx: MutationCtx,
    device: Doc<"devices">,
    args: {
        carriesHandoff: boolean;
        events: Event[];
        firstSeq: number | undefined;
        hostSessionId: string;
        ownTurn: boolean;
        threadId: string;
        turnId: string | undefined;
        typed: boolean;
    },
    now: number,
): Promise<ApplyResult> => {
    const { events, firstSeq, turnId } = args;
    const threadId = ctx.db.normalizeId("threads", args.threadId);

    if (
        !threadId ||
        !turnId ||
        firstSeq === undefined ||
        !Number.isSafeInteger(firstSeq) ||
        firstSeq < 0 ||
        events.some((event) => event.kind === "session_open" || isImportEvent(event))
    ) {
        return REFUSED;
    }

    // The owner comparisons. A verified device may write only into a host thread its own user owns and runs a
    // session in; shard isolation proves none of this, so each is checked here.
    const thread = await ctx.db.threads.findFirst({ where: { _id: threadId } });
    const session = thread ? await sessionOfThread(ctx, threadId) : null;

    if (
        !thread ||
        thread.deleted === true ||
        thread.userId !== device.userId ||
        !isHostRunThread(thread) ||
        session?.deviceId !== device._id ||
        session.hostSessionId !== args.hostSessionId ||
        session.status === "ended"
    ) {
        return REFUSED;
    }

    let stream = await ctx.db.persistentStreams.findFirst({ where: { hostTurnId: turnId } });

    if (stream && (stream.userId !== device.userId || stream.threadId !== (threadId as string))) {
        return REFUSED;
    }

    // The server did not queue this turn and hears of it in this post first.
    const isBegunHere = !stream;

    if (!stream) {
        const [first] = events;

        // A turn the backend did not queue begins with the user's prompt, as the host's first event, or with none when the agent began it (`ownTurn`).
        if (first?.kind !== "turn_start" || firstSeq !== 0) {
            return REFUSED;
        }

        // The session runs one turn at a time, so the thread has at most one live stream. A new turn can still
        // arrive while the earlier one's end is on its way (its output is being retried after an outage); a second
        // live stream would hide the new turn from every viewer, so the host waits and asks again. The reaper bounds the wait.
        const live = await ctx.db.persistentStreams.findFirst({ where: { producer: "host", status: { in: ["pending", "streaming"] }, threadId } });

        // The same for a turn the agent began itself while the chat is moved: this session is about to end, and no prompt could start one in it.
        if (live || (args.ownTurn && activeMove(session, now) !== undefined)) {
            return { outcome: "busy" };
        }

        // A prompt typed on the computer that carried the chat's pending handoff (`pendingHandoff` of the fork-hold answer, `args.carriesHandoff`) is what delivers it:
        // read BEFORE the prompt is saved, since a saved prompt ends the wait (`pendingHandoffOf`). Only a turn the backend did not queue gets here, so
        // a replay of this post finds the stream and neither saves the prompt again nor marks anything twice.
        const carriesHandoff = args.carriesHandoff && (await pendingHandoffOf(ctx, thread)) !== undefined;
        const isTyped = !args.ownTurn && args.typed && isDesktopApp(device);
        const openerId = args.ownTurn
            ? await appendOwnTurnRow(ctx, thread, session)
            : await savePrompt(ctx, { carriesHandoff, session, text: first.text, threadId, typed: isTyped, userId: device.userId });

        if (!openerId) {
            return REFUSED;
        }

        const streamId = await createHostStream(
            ctx,
            {
                carriesHandoff,
                hostState: "received",
                impersonated: args.ownTurn && (await followsImpersonatedTurn(ctx, threadId)),
                keepArchived: args.ownTurn,
                messageId: openerId,
                ownWords: isTyped && !args.carriesHandoff,
                threadId,
                turnId,
                userId: device.userId,
            },
            now,
        );

        stream = await ctx.db.persistentStreams.findFirst({ where: { _id: streamId } });
    }

    if (!stream) {
        return REFUSED;
    }

    const next = await nextHostSeq(ctx, stream._id);

    // A stream that is over takes nothing more (the reaper timed it out, Stop ended it, a revoke cut it). The
    // host reads `ended` and stops posting.
    if (!isLiveStream(stream)) {
        const restarted = events.some((event) => event.kind === "turn_end" && event.reason === "interrupted");

        // A restart that comes after the reaper: the turn was cut off, not merely silent. The reply stays as it
        // was saved; only the reason moves on, so Continue (acp-agent-host.md §4.5) is offered all the same.
        if (stream.hostEndReason === "timeout" && restarted) {
            await markHostStreamInterrupted(ctx, stream._id);
        }

        const isUnreached = events.some((event) => event.kind === "turn_end" && saysUnreached(event.stop));

        if (isUnreached) {
            await noteLateReceipt(ctx, stream);
        }

        const isHeard = await wasAgentHeard(ctx, stream._id, next);

        // A computer that slept past the window posts the same turn again, from where the backend stopped (`lib/revive.ts`): the agent
        // never stopped, so the reply goes on. A post that starts beyond what is stored (a restart's probe) is not that.
        const revived = restarted || firstSeq > next ? undefined : await reviveTimedOutStream(ctx, { isHeard, now, stream, thread });

        if (revived === undefined) {
            // An agent that was heard of has the prompt, whatever is said of it (`finish.ts#endHostTurn`).
            if (isUnreached && !isHeard) {
                await noteRunUnreached(ctx, stream);
            }

            // Not in a worker's thread: a Stop there keeps what is queued on the computer, so nothing beside the turn is to end.
            const stopped = stream.hostEndReason === "stopped" && !(await isWorkerThread(ctx, threadId));

            return { ended: true, next, outcome: "applied", ...(stopped && { stopped }) };
        }

        stream = revived;
    }

    if (firstSeq > next) {
        return { next, outcome: "gap" };
    }

    const fresh = events.slice(next - firstSeq);
    let pending = stream.hostPendingPermissions ?? [];
    let questionSlots = stream.hostQuestionSlots;
    let { hostState } = stream;
    let seq = next;
    let sawContent = false;
    let ended = false;
    // The slot and id of the request that began a pause this post leaves open: the list went from empty to non-empty and is still there.
    let openPause: PauseStep["opened"];
    // A pause that was open when this post began, or opened in it, was closed by one of its events.
    let pauseClosed = false;
    // The slot of the newest plan in this post.
    let planSeq: number | undefined;

    for (const event of fresh) {
        await appendHostChunk(ctx, stream._id, seq, chunkFor(event));
        seq += 1;

        if (event.kind === "plan") {
            planSeq = seq - 1;
        }

        const step = pauseAfter(pending, event, seq - 1);

        questionSlots = questionSlotsAfter(questionSlots, pending, event, seq - 1);
        ({ pending } = step);
        openPause = step.opened ?? (step.closed ? undefined : openPause);
        pauseClosed ||= step.closed;

        if (event.kind === "turn_start" && isForwardHostState(hostState, "received")) {
            hostState = "received";
        }

        // A turn typed on the computer ends the note of a move that did not happen, as a send from the app does (`sendToHostFor`). Read again: the row is
        // replaced without the field, and this loop may have written it already. Only a session that holds such a note pays the read.
        if (event.kind === "turn_start" && session.move?.state === "failed") {
            const current = await ctx.db.get("acpSessions", session._id);

            if (current?.move?.state === "failed") {
                await patchRow(ctx.db, "acpSessions", current, { move: undefined });
            }
        }

        // The agent opened the turn whose prompt carried the handoff: only now does its saved session hold it (`receivedItsHandoff`).
        if (event.kind === "turn_start" && stream.carriesHandoff === true && session.handoffSentAt === undefined) {
            await ctx.db.patch("acpSessions", session._id, { handoffSentAt: now });
        }

        if (event.kind === "checkpoint") {
            await recordCheckpointEvent(ctx, { event, messageId: stream.messageId, session, turnId }, now);
        } else if (event.kind === "steer") {
            // The words the agent took: recorded on their call, which the sender reads (`getHostSteerDelivery`). Once, since each event of a post is applied once.
            await recordSteerOutcome(ctx, device, { callId: event.callId, outcome: "applied" }, threadId);
        }

        if (isAgentEvent(event)) {
            sawContent = true;

            if (isForwardHostState(hostState, "running")) {
                hostState = "running";

                // The agent's first event of a turn whose prompt carried account guidance is the proof it was handed over (not `turn_start`: a send held
                // for a session that is not open posts that at once and can still fail or be cancelled). Only now does the session hold the digest.
                if (stream.contextDigest !== undefined && stream.contextStamp !== undefined) {
                    await ctx.db.patch("acpSessions", session._id, {
                        contextCheckedAt: now,
                        contextDigest: stream.contextDigest,
                        contextSentAt: now,
                        contextStamp: stream.contextStamp,
                    });
                }

                // The same proof for the notice that files were restored: `turn_start` only says the computer has the prompt, which it may queue behind a
                // busy turn and drop before the agent runs it. No restore can end while a turn is live, so none sets the marker again in between.
                if (stream.carriesRestoreNotice === true && session.restoreNoticePending === true) {
                    await ctx.db.patch("acpSessions", session._id, { restoreNoticePending: false });
                }
            }
        }

        if (event.kind === "turn_end") {
            ended = true;
            break;
        }
    }

    const live = { ...stream, hostQuestionSlots: questionSlots, hostState };

    if (ended) {
        const end = fresh.find((event) => event.kind === "turn_end");

        if (end?.kind === "turn_end") {
            await finishHostTurn(
                ctx,
                live,
                {
                    askingMode: end.askingMode,
                    atOnce: isBegunHere,
                    changes: end.summary?.files.length ? end.summary : undefined,
                    error: end.error,
                    missedEvents: end.dropped,
                    neverSent: saysUnreached(end.stop),
                    reason: end.reason,
                    refusal: originRefusalOf(end.stop),
                    run: end.run,
                    stop: reportedStopOf(end.stop),
                    usageLimit: end.usageLimit,
                },
                now,
            );
            await recordWorkCheckpoint(ctx, { planSeq: planSeq ?? stream.hostPlanSeq, reason: end.reason, session, stream, thread }, now);
        }

        return { ended: true, next: seq, outcome: "applied" };
    }

    const expiresAt = bumpedExpiry(stream, now);
    const pendingChanged = pending.join("\n") !== (stream.hostPendingPermissions ?? []).join("\n");
    const stateChanged = hostState !== stream.hostState;
    const startsStreaming = sawContent && stream.status === "pending";
    const slotsChanged = questionSlots !== stream.hostQuestionSlots;

    // The stream row is read by a live query, so a plain text post (none of these) writes nothing to it.
    if (stateChanged || startsStreaming || expiresAt !== undefined || pendingChanged || slotsChanged || planSeq !== undefined) {
        await updateHostStream(ctx, stream, {
            expiresAt,
            hostState: stateChanged ? hostState : undefined,
            pending: pendingChanged ? { ids: pending, now } : undefined,
            planSeq,
            questionSlots: slotsChanged ? questionSlots : undefined,
            streaming: startsStreaming,
        });

        if (expiresAt !== undefined) {
            await noteShardDue(ctx, expiresAt);
        }
    }

    // A pause this post closed: its inbox row, if the grace period already wrote one, is read. A pause that is still inside the
    // grace period has no row yet, and its job (below) finds the pause closed and writes none.
    if (pauseClosed) {
        await markHostPermissionAlertsRead(ctx, device.userId, stream._id, now);
    }

    // A pause this post leaves open gets its inbox row after `HOST_PERMISSION_ALERT_GRACE_MS`, and only if it is still open then
    // (`raiseHostPermissionAlert`): a prompt answered at the computer within seconds raises nothing. A replayed post never gets here
    // again: its events were dropped above. A pause the same post ended, or a turn that ended with it, leaves nothing to wait for.
    if (openPause) {
        try {
            await runAfterOnShard(
                ctx.scheduler,
                HOST_PERMISSION_ALERT_GRACE_MS,
                internal.acp.ingest.raiseHostPermissionAlert,
                { pauseSeq: openPause.seq, requestId: openPause.requestId, streamId: stream._id },
                device.userId,
            );
        } catch (error) {
            // A refusal inside the transaction costs this pause its row, never the post. (A handoff that fails after the commit answers
            // the post with an error, as for the runner default above; the desktop's repeat of it is dropped by `(turnId, seq)`, so that pause has no row either.)
            logger.warn("acp: the permission alert was not scheduled", {
                error: error instanceof Error ? error.message : String(error),
                streamId: stream._id,
                threadId: thread._id,
            });
        }
    }

    await touchSession(ctx, session, "busy", now);

    return { ended: false, next: seq, outcome: "applied" };
};

/**
 * One verified post. `threadId` absent = a session-level post (`session_open`, or `close` with no events); present = a turn post.
 * `limited` and `refused` change nothing.
 */
export const applyHostEvents = internalMutation
    .input({
        // The caller already spent this post's budget (`spendHostBudget`), so it is not charged twice.
        budgetSpent: v.optional(v.boolean()),
        // The post starts a turn whose prompt, typed on the computer, had the chat's pending handoff in front of it (`fork-hold.ts`). A post-level field,
        // not one of the event: the event is stored on the chunk, and its shape is a column's.
        carriesHandoff: v.optional(v.boolean()),
        // A session-level question with no events: whether the session's agent has anything left to run for (`lib/session-over.ts`).
        check: v.optional(v.boolean()),
        // A session-level post with no events: the desktop's session ended.
        close: v.optional(v.boolean()),
        deviceId: v.string().max(MAX_LENGTH.id),
        events: v.array(vHostEvent).check((events) => events.length <= MAX_EVENTS_PER_POST, { message: "Too many events" }),
        firstSeq: v.optional(v.number()),
        // The post starts a turn the agent began itself (`lib/own-turn.ts`): a post-level field for the same reason as `carriesHandoff`.
        ownTurn: v.optional(v.boolean()),
        // A `close` only: the app stopped, or the agent did not answer a Stop, so the chat can go on in a new session (`closeSession`).
        reason: v.optional(vCloseReason),
        sessionId: v.string().max(MAX_LENGTH.id),
        threadId: v.optional(v.string().max(MAX_LENGTH.id)),
        turnId: v.optional(v.string().max(MAX_LENGTH.id)),
        // The post starts a turn whose prompt the owner typed in the agent's window. Absent (a hook's prompt, an older desktop): not typed. Believed
        // of the desktop app's own computer alone: a server, a machine paired by code and a browser have no such window.
        typed: v.optional(v.boolean()),
    })
    .output(vApplyResult)
    .mutation(async ({ args, ctx }) => {
        // Keyed by the VERIFIED device, so a forged post cannot spend a victim's budget.
        const limited = args.budgetSpent === true ? { ok: true } : await checkRateLimit(ctx, "hosts/ingest:free", { key: args.deviceId });

        if (!limited.ok) {
            return { outcome: "limited" as const };
        }

        const deviceId = ctx.db.normalizeId("devices", args.deviceId);
        const device = deviceId ? await ctx.db.devices.findFirst({ where: { _id: deviceId } }) : null;

        if (!device?.encryptedSecret) {
            return REFUSED;
        }

        const { now } = ctx;

        // The post is signed (`verifyHostPost`), so its computer holds the secret: a device that never sent a heartbeat counts as signed in.
        await recordFirstSignedUse(ctx, device, now);

        if (args.close === true) {
            return args.threadId === undefined && args.events.length === 0 ? await closeSession(ctx, device, args.sessionId, now, args.reason) : REFUSED;
        }

        if (args.check === true) {
            const over = args.threadId === undefined && args.events.length === 0 ? await isSessionOver(ctx, device, args.sessionId, now) : undefined;

            return over === undefined ? REFUSED : { ended: over, next: 0, outcome: "applied" as const };
        }

        // A state report is one event, posted turn-less on its own. Anywhere else (in a turn, an import, or beside a session
        // open) it is refused, so it can never be stored as a chunk or move a turn to `running`.
        const [first] = args.events;
        const isStateReport = args.threadId === undefined && args.events.length === 1 && first?.kind === "session_state";

        if (args.events.some((event) => event.kind === "session_state") && !isStateReport) {
            return REFUSED;
        }

        // The same for the report that a worktree could not be made: one event, turn-less, on its own.
        const isWorktreeFailure = args.threadId === undefined && args.events.length === 1 && first?.kind === "worktree_failed";

        if (args.events.some((event) => event.kind === "worktree_failed") && !isWorktreeFailure) {
            return REFUSED;
        }

        if (isWorktreeFailure && first?.kind === "worktree_failed") {
            return await applyWorktreeFailure(ctx, device, args.sessionId, first, now);
        }

        // And that the agent could not start because it is signed out.
        const isStartFailure = args.threadId === undefined && args.events.length === 1 && first?.kind === "start_failed";

        if (args.events.some((event) => event.kind === "start_failed") && !isStartFailure) {
            return REFUSED;
        }

        if (isStartFailure && first?.kind === "start_failed") {
            return await applyStartFailure(ctx, device, args.sessionId, first, now);
        }

        // And that the words added to a turn did not go in: one event, turn-less, on its own; anywhere else it is refused, so it can never be stored as a chunk.
        const isSteerOutcome = args.threadId === undefined && args.events.length === 1 && first?.kind === "steer_outcome";

        if (args.events.some((event) => event.kind === "steer_outcome") && !isSteerOutcome) {
            return REFUSED;
        }

        if (isSteerOutcome && first?.kind === "steer_outcome") {
            return await applySteerOutcome(ctx, device, first);
        }

        if (isStateReport && first?.kind === "session_state") {
            return await applySessionState(ctx, device, args.sessionId, first, now);
        }

        if (args.threadId === undefined) {
            return args.events[0]?.kind === "import_open"
                ? await openImport(ctx, device, args.sessionId, args.events, now)
                : await openSession(ctx, device, args.sessionId, args.events, now);
        }

        if (args.events.some((event) => isImportEvent(event))) {
            return await applyImportTurns(
                ctx,
                device,
                { events: args.events, firstSeq: args.firstSeq, hostSessionId: args.sessionId, threadId: args.threadId },
                now,
            );
        }

        return await applyTurnPost(
            ctx,
            device,
            {
                carriesHandoff: args.carriesHandoff === true,
                events: args.events,
                firstSeq: args.firstSeq,
                hostSessionId: args.sessionId,
                ownTurn: args.ownTurn === true,
                threadId: args.threadId,
                turnId: args.turnId,
                typed: args.typed === true,
            },
            now,
        );
    });

/**
 * Records the runner of a host session that opened as its project's default (`lib/project-runner.ts`), scheduled by the
 * session's open so a failure here leaves the open as it was. Only for a session that opened: not `starting`, and with the
 * `lastEventAt` the open wrote (`openedAt`) or a later one, so a session the desktop closed before this ran still records the
 * runner that opened, and one ended without opening (a refused start) records nothing. Its thread must still be in the project
 * it was in at the open.
 */
export const recordOpenedRunner = internalMutation
    .input({ openedAt: v.number(), projectId: v.id("projects"), sessionId: v.id("acpSessions") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const session = await ctx.db.get("acpSessions", args.sessionId);

        if (!session || session.status === "starting" || (session.lastEventAt ?? -Infinity) < args.openedAt) {
            return null;
        }

        const thread = await ctx.db.get("threads", session.threadId as Id<"threads">);

        if (!thread || thread.deleted || thread.projectId !== args.projectId) {
            return null;
        }

        await rememberOpenedRunner(ctx, { ...thread, projectId: args.projectId }, session);

        return null;
    });

/** Chunks read at a time, from a pause's slot on, when asking whether it closed since, and how many times. */
const PAUSE_WALK_CHUNKS = 400;
const PAUSE_WALK_PAGES = 10;

/**
 * Whether the list of waiting requests went empty at any event from `pauseSeq` on, so that a request waiting now belongs to a later pause.
 * `undefined` when the turn wrote more since than is read here: that shows no end of the pause, and does not show that there was none.
 */
const pauseClosedSince = async (ctx: MutationCtx, streamId: Id<"persistentStreams">, pauseSeq: number): Promise<boolean | undefined> => {
    let from = pauseSeq;
    let pending: string[] = [];

    for (let read = 0; read < PAUSE_WALK_PAGES; read += 1) {
        const { isDone, page } = await ctx.db.persistentChunks.findMany({
            limit: PAUSE_WALK_CHUNKS,
            orderBy: [{ seq: "asc" }],
            where: { seq: { gte: from }, streamId },
        });

        for (const chunk of page) {
            if (chunk.event === undefined) {
                continue;
            }

            const step = pauseAfter(pending, chunk.event, chunk.seq);

            if (step.closed) {
                return true;
            }

            ({ pending } = step);
        }

        if (isDone) {
            return false;
        }

        from = (page.at(-1)?.seq ?? from) + 1;
    }

    return undefined;
};

/**
 * The inbox row for a pause, scheduled `HOST_PERMISSION_ALERT_GRACE_MS` after the post that opened it (`applyTurnPost`). It
 * writes only when the pause is STILL open: the stream is live, the pause has not closed since its slot and a request is still waiting in it. A
 * pause answered or ended in the meantime, a stale job, or one run twice writes nothing (the `dedupeKey` keeps a second run
 * from writing a second row). The row names the chat's title only, as a cloud chat's tool approval does, never the tool,
 * command or target, and carries no `approvalId`: the phone's Approve and Deny for it come from its key (`sendPhonePush`).
 * A chat archived while the turn ran comes back in the same write: an archived chat's push is dropped (`hostPermissionPushNames`).
 */
export const raiseHostPermissionAlert = internalMutation
    .input({ pauseSeq: v.number(), requestId: v.string().max(QUESTION_PAUSE_ID_MAX), streamId: v.id("persistentStreams") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const stream = await ctx.db.get("persistentStreams", args.streamId);

        // The pause is judged by what still waits in it, not by the request that opened it: that one may be answered while another waits.
        // The row's kind follows the oldest request left.
        const waiting = stream && isLiveStream(stream) ? (stream.hostPendingPermissions ?? []) : [];
        const [oldest] = waiting;

        if (!stream || oldest === undefined) {
            return null;
        }

        // Past the chunks read, only the entry that opened the pause (`requestId`) still waiting shows that it is the same one.
        if ((await pauseClosedSince(ctx, stream._id, args.pauseSeq)) ?? !waiting.includes(args.requestId)) {
            return null;
        }

        const thread = await ctx.db.get("threads", stream.threadId as Id<"threads">);

        if (!thread || thread.deleted === true || thread.userId !== stream.userId) {
            return null;
        }

        const session = stream.hostOrigin?.kind === "unattended" ? await sessionOfThread(ctx, thread._id) : undefined;
        const device = session && (await ctx.db.devices.findFirst({ where: { _id: session.deviceId } }));
        const alert = await notifyQuietly(ctx, {
            // Without it the alert would lead to a card that offers no way to allow anything.
            ...(device && { body: runWaitsText(device.name, isQuestionPauseId(oldest)) }),
            dedupeKey: hostPermissionKey(stream._id, args.pauseSeq),
            link: `/chat/${thread._id}`,
            title: thread.title ?? "Chat",
            // A pause a question opened is the ask-user kind: no phone Approve or Deny is ever built for it (`hostRequestForPush` reads a `tool_approval` row only).
            type: isQuestionPauseId(oldest) ? "ask_user" : "tool_approval",
            userId: stream.userId,
        });

        // Only with a new row, so a second run leaves a chat archived again alone. `running`, as the live turn left it: its end gives
        // the thread back (`releaseThread`).
        if (alert !== null && thread.status === "archived") {
            await patchThread(ctx.db, thread._id, { status: "running", updatedAt: ctx.now });
        }

        return null;
    });

/** What the alert of a run that waits says. A request of it can be allowed from no other device; a question is answered from anywhere. */
export const runWaitsText = (deviceName: string, isQuestion: boolean): string => {
    const where = isQuestion
        ? `The agent has a question. Answer it in the chat, or in the Neore window on ${deviceName}.`
        : `You can allow it only in the Neore window on ${deviceName}.`;

    return `Started without you. ${where} The run is stopped when nobody answers within ${String(ANSWER_MINUTES)} minutes.`;
};

/**
 * Spends one post's share of a device's budget before the ingest does anything costly for it (finalizing the files
 * it names). `false` when the device is over it. The post's `applyHostEvents` then skips its own check, so the post
 * is charged once.
 */
export const spendHostBudget = internalMutation
    .input({ deviceId: v.string().max(MAX_LENGTH.id) })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => {
        const spent = await checkRateLimit(ctx, "hosts/ingest:free", { key: args.deviceId });

        return spent.ok;
    });

/** The shard tick (`lib/shard-housekeeping.ts#runShardTick`): reaps the host streams whose computer went silent, and says when the next one expires, for the tick to arm. */
export const reapHostStreams = internalMutation
    .input({})
    .output(v.object({ nextWakeAt: v.optional(v.number()) }))
    .mutation(async ({ ctx }) => {
        return { nextWakeAt: await reapExpiredHostStreams(ctx, ctx.now) };
    });
