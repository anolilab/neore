/**
 * How a host turn ends, from every direction: the host's `turn_end`, the reaper, a revoked device and Stop. Each
 * saves the reply from the chunks written so far (a timeout or a revoke as a failed one, so the thread says why)
 * and ends the stream through `endHostStream` (status and `hostState: ended` in one write).
 */
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { addMessagesHandler } from "../../agent/messages";
import { isOwnTurnRow } from "../../agent/own-turn-shape";
import { patchThread } from "../../agent/table-writes";
import { promptOriginOf } from "../../chat/lib/attached-text";
import { endHostStream, isLiveStream } from "../../chat/streaming/persistent/host";
import { createAcpCancelCall } from "../../devices/lib/acp-call";
import { isDeviceOnline } from "../../devices/lib/state";
import { streamLogger } from "../../lib/logger";
import { patchRow } from "../../lib/patch";
import { settleHostGuide } from "../../source-control/guide-host-end";
import { findRunningHostRun } from "../../sub-agents/host-runs";
import type { SubAgentOutcome } from "../../sub-agents/functions";
import { isWorkerThread } from "../../sub-agents/worker-thread";
import type { RunCounts } from "../validators";
import { HOST_END_LATE_MS } from "./constants";
import { isAgentCommand } from "./agent-state";
import type { HostChanges } from "./changes";
import { scheduleChangedFiles } from "./file-overlap";
import { HOST_STOP_TEXT, type HostStop, turnFailureOf } from "./host-stop";
import { newestHostStream } from "./host-streams";
import { ORIGIN_REFUSALS, type OriginRefusal, takeBackUnreached } from "./origin";
import { readTurnQuestions, savedQuestionsOf } from "./question-record";
import { noteCheckCall } from "./reply-check";
import { runEndOf } from "./run-end";
import { settleRun } from "./run-origin";
import {
    addMediaToTranscript,
    addSteerToTranscript,
    appendChildEvent,
    appendToTranscript,
    buildHostReply,
    changesCountText,
    changesText,
    emptyTranscript,
    isChildEvent,
    isTranscriptFull,
    type HostReplyReason,
    type HostUsageLimit,
    hostResultText,
    hostStopOf,
} from "./reply";
import { sessionOfThread, touchSession } from "./sessions";
import { isUnreceived, isUnreceivedPrompt, recordReceipt } from "./unreceived-prompt";
import { withdrawPermissionAnswers, withdrawQuestionAnswers, withdrawSend, withdrawSteers } from "./withdraw";
import { recordWorkCheckpoint } from "./work-checkpoint";

type Stream = Doc<"persistentStreams">;

const CHUNK_PAGE = 200;

/**
 * The most chunk pages one finish reads from the front of a stream, and again from its end. Reasoning and tool
 * events do not fill the text cap, so without a bound a long turn would page through its whole history inside the
 * mutation that must save the reply and end the stream.
 */
export const MAX_TRANSCRIPT_PAGES = 25;

/** Pages read back from the end of a stream once the front budget is spent: a final answer after a long run of tool events lives there. */
export const MAX_TAIL_PAGES = 5;

/** Joins the front of a long turn to its end, so the reply says that the middle was left out. */
export const OMITTED_MARKER = "\n\n[… output omitted …]\n\n";

type ChunkRead = Pick<Doc<"persistentChunks">, "event" | "reasoning" | "seq" | "text">;

const appendChunks = (transcript: ReturnType<typeof emptyTranscript>, chunks: ChunkRead[]): void => {
    for (const chunk of chunks) {
        // Tool and permission events ride as `event` with no text of their own.
        if (chunk.text.length > 0 || chunk.reasoning) {
            // Past the cap the words are not kept; the paging goes on for the children and files that come after.
            if (!isTranscriptFull(transcript)) {
                appendToTranscript(transcript, chunk);
            }
        } else if (isChildEvent(chunk.event)) {
            appendChildEvent(transcript, chunk.event);
        }

        transcript.calls ??= new Map();
        noteCheckCall(transcript.calls, chunk.seq, chunk.event);

        if (chunk.event?.kind === "steer") {
            addSteerToTranscript(transcript, chunk.event.text);
        }

        if (chunk.event?.kind === "linked_server") {
            transcript.linkedServer = true;
        }

        if (chunk.event?.kind === "media") {
            const { contentType, fileId, name, reference, size, storageKey } = chunk.event;

            addMediaToTranscript(transcript, {
                name,
                reference,
                size,
                ...(contentType !== undefined && { contentType }),
                ...(fileId !== undefined && { fileId }),
                ...(storageKey !== undefined && { storageKey }),
            });
        }
    }
};

/**
 * What the host wrote to a stream, in order, up to the reply cap. Pages through the chunks; once the text is full
 * only children and files are still collected (reasoning after that point is not kept), within the same page budget. When the page budget is spent first, the last pages are read
 * too and joined on after a marker, so the answer that follows a long run of tool events is not lost.
 */
export const readHostTranscript = async (ctx: Pick<QueryCtx, "db">, streamId: Id<"persistentStreams">) => {
    const transcript = emptyTranscript();
    let cursor: string | undefined;
    let pages = 0;
    let lastSeq = -1;
    let exhausted: boolean;

    do {
        pages += 1;
        const page = await ctx.db.persistentChunks.findMany({ cursor, limit: CHUNK_PAGE, orderBy: [{ seq: "asc" }], where: { streamId } });

        appendChunks(transcript, page.page);
        lastSeq = page.page.at(-1)?.seq ?? lastSeq;
        exhausted = page.isDone;
        cursor = exhausted || pages >= MAX_TRANSCRIPT_PAGES ? undefined : (page.continueCursor ?? undefined);
    } while (cursor);

    if (exhausted) {
        return transcript;
    }

    // With events left unread, the turn's calls are not known whole: no check is told of it (`reply-check.ts`).
    if (isTranscriptFull(transcript)) {
        delete transcript.calls;

        return transcript;
    }

    const tail: ChunkRead[] = [];
    let tailCursor: string | undefined;
    let reachedFront = false;

    for (let read = 0; read < MAX_TAIL_PAGES && !reachedFront; read += 1) {
        const page = await ctx.db.persistentChunks.findMany({ cursor: tailCursor, limit: CHUNK_PAGE, orderBy: [{ seq: "desc" }], where: { streamId } });

        tail.push(...page.page.filter((chunk) => chunk.seq > lastSeq));
        reachedFront = page.isDone || page.page.some((chunk) => chunk.seq <= lastSeq + 1);
        tailCursor = page.continueCursor ?? undefined;
    }

    if (tail.length > 0) {
        tail.reverse();

        // The marker says the middle is missing, so it belongs wherever the tail adds text after a gap, even when the
        // front held only tool events; a tail with no text of its own has nothing for it to separate.
        if (!reachedFront && tail.some((chunk) => chunk.text.length > 0)) {
            appendToTranscript(transcript, { text: OMITTED_MARKER });
        }

        appendChunks(transcript, tail);
    }

    if (!reachedFront) {
        delete transcript.calls;
    }

    return transcript;
};

/** How a host turn ended, as the caller that ends it knows it. */
interface HostTurnEnd {
    /** Beside the refusal `agent_mode`: the name of the mode the person is to choose. */
    askingMode?: string;
    /** The post that began the turn here also ended it: this server saw nothing of how long it took. */
    atOnce?: boolean;
    changes?: HostChanges;
    error?: string;
    /** The computer dropped events of the turn (`turn_end.dropped`). */
    missedEvents?: boolean;
    /**
     * It is known that the agent never got the prompt: its computer says so, or nobody ever claimed the call that carried it. Never a guess: a claimed call whose
     * answer is missing may have been carried out.
     */
    neverSent?: boolean;
    reason: HostReplyReason;
    /** Why a prompt that nobody typed was refused, or its turn cut (`origin.ts`). */
    refusal?: OriginRefusal;
    /** Of a run nobody was there for: what the computer counted in its own record. */
    run?: RunCounts;
    stop?: HostStop;
    usageLimit?: HostUsageLimit;
}

/**
 * How long the turn was, or undefined where its end may have reached this server late: the turn was taken up again after its computer was out of reach
 * (`revive.ts`), or nothing was heard of the computer for longer than a posting one is ever quiet (`HOST_END_LATE_MS`).
 */
const durationOf = (stream: Stream, heardAt: number | undefined, now: number): number | undefined => {
    const isLate = stream.hostRevivedAt !== undefined || now - Math.max(stream._creationTime, heardAt ?? 0) >= HOST_END_LATE_MS;

    return isLate ? undefined : now - stream._creationTime;
};

/**
 * Saves the reply through the agent write surface, so branches apply: a regenerate points the thread at the
 * prompt first and fails the earlier pending step, which makes the new reply the prompt's SIBLING
 * (the rule `saveLocalTurnHandler` follows). Returns what the agent said, whether or not there was a row to save, and the row if one was.
 */
const saveHostReply = async (
    ctx: MutationCtx,
    stream: Stream,
    { atOnce, changes, error, missedEvents, reason, stop, usageLimit }: HostTurnEnd,
    now: number,
): Promise<{ hostStop?: HostStop; replyId?: string; text: string }> => {
    const threadId = stream.threadId as Id<"threads">;
    const thread = await ctx.db.get("threads", threadId);
    const opener = stream.messageId ? await ctx.db.get("messages", stream.messageId as Id<"messages">) : null;
    const session = await sessionOfThread(ctx, threadId);
    // What the turn left is read first: the worker run waiting on this turn is told it, whether or not there is a row to save.
    const transcript = await readHostTranscript(ctx, stream._id);
    const questions = await readTurnQuestions(ctx, stream);
    const isOwnTurn = opener !== null && isOwnTurnRow(opener);
    const asked = isAgentCommand(opener?.text ?? "", session?.agentState) ? "command" : "prompt";
    const hostStop = hostStopOf({
        changes,
        error,
        opener: isOwnTurn ? "nothing" : asked,
        questionCount: savedQuestionsOf(questions).length,
        reason,
        stop,
        transcript,
    });
    const unsaved = { hostStop, text: hostResultText(transcript, false) };

    // The thread was deleted while the turn ran: a reply saved now would outlive its cleanup.
    if (!thread || thread.deleted) {
        return unsaved;
    }

    // The prompt the reply answers is gone (a deleted message): saving would assert, and the reaper would
    // fail the whole shard tick on it.
    if (stream.messageId && !opener) {
        return unsaved;
    }

    const reply = buildHostReply({
        agentKey: session?.agentKey ?? "host",
        changes,
        // A turn the agent began itself is heard of when its computer can post, which may be long after it began.
        durationMs: isOwnTurn || atOnce === true ? undefined : durationOf(stream, session?.lastEventAt, now),
        error,
        hostStop,
        missedEvents,
        questions,
        quietIfEmpty: isOwnTurn,
        reason,
        transcript,
        usageLimit,
    });

    if (!reply) {
        return unsaved;
    }

    const promptMessageId = stream.messageId as Id<"messages">;
    const regenerate = stream.hostRegenerate === true;

    if (regenerate) {
        await patchThread(ctx.db, threadId, { activeLeafMessageId: promptMessageId });
    }

    const { messages } = await addMessagesHandler(ctx, { failPendingSteps: regenerate, messages: [reply], promptMessageId, threadId, userId: stream.userId });

    return { hostStop, replyId: messages[0]?._id, text: hostResultText(transcript, true) };
};

const STATUS_OF: Record<HostReplyReason, "done" | "error" | "timeout"> = {
    cancelled: "done",
    failed: "error",
    finished: "done",
    interrupted: "error",
    revoked: "error",
    stopped: "done",
    timeout: "timeout",
};

/** What a failed run carries beside its short `error`: the changed files by name, then the agent's words. `finishRun` cuts the end of it at the result cap, so a long report never costs the names. */
const partialResult = (text: string, changes: HostChanges | undefined): { result?: string } => {
    const result = [changesText(changes), text.trim()].filter(Boolean).join("\n\n");

    return result === "" ? {} : { result };
};

/**
 * What a worker run is told when its host turn ends: the agent's words on success, the reason on a failure. A refusal is a failure, also after a few
 * words: the reason and the count of changed files are the short `error`, and the words and the files by name ride in `result`, so neither is cut with it. A turn that ended
 * without an answer, or whose answer was lost (the chat's own rule, `hostStopOf`), is told as that, with the files it changed: the lead is never given an empty result.
 */
const workerOutcomeOf = (end: HostTurnEnd, text: string, hostStop: HostStop | undefined): SubAgentOutcome => {
    const { changes, error, reason, stop } = end;

    if (reason === "cancelled" || reason === "stopped") {
        return { kind: "cancelled" };
    }

    const failure = turnFailureOf(end, hostStop);

    if (reason === "finished") {
        if (stop !== undefined && failure !== undefined) {
            return { error: [failure.message, changesCountText(changes)].filter(Boolean).join(" "), kind: "failed", ...partialResult(text, changes) };
        }

        if (hostStop !== undefined) {
            return { kind: "succeeded", result: [error?.trim() || HOST_STOP_TEXT[hostStop], text.trim(), changesText(changes)].filter(Boolean).join(" ") };
        }

        if (text.trim() !== "") {
            return { kind: "succeeded", result: text };
        }

        // An answer of forms or of the agent's own sub-agents has no words: the lead is pointed to the thread, not told there was none.
        const told = "The agent ended its turn with no text of its own. What it did is in its thread.";

        return { kind: "succeeded", result: [told, changesText(changes)].filter(Boolean).join(" ") };
    }

    return {
        error: failure?.message ?? "",
        kind: "failed",
        // A limit the computer reported (`failed` with a stop word) leaves what the agent had written: the lead gets it beside the short reason.
        ...(reason === "failed" && stop !== undefined && partialResult(text, changes)),
    };
};

/**
 * Keeps on a turn that nobody typed why it left no whole answer, for the caller that asks later (`key-runs.ts`): the code of the judgement a worker's lead is told,
 * or why the prompt was refused. Never the computer's words, which can name its folders and its user. A turn taken up again after a timeout ends twice, and the
 * later end counts.
 */
const noteOriginEnd = async (ctx: MutationCtx, stream: Stream, end: HostTurnEnd, hostStop: HostStop | undefined): Promise<Stream["hostKeyFailure"]> => {
    if (stream.hostOrigin === undefined) {
        return undefined;
    }

    // A refusal says whether the agent had the prompt, so one that says it had not counts only where that is known.
    const refusal = end.refusal !== undefined && (ORIGIN_REFUSALS[end.refusal].reachedAgent || end.neverSent === true) ? end.refusal : undefined;
    const code = refusal ?? turnFailureOf(end, hostStop)?.code;
    const mode = refusal === "agent_mode" ? end.askingMode : undefined;

    const failure = code === undefined ? undefined : { code, ...(mode !== undefined && { mode }) };

    await patchRow(ctx.db, "persistentStreams", stream, { hostKeyFailure: failure });

    return failure;
};

/**
 * A host turn ended: if a worker run sent it, that run ends with it, through the same `finishRun` a cloud run ends
 * through (so the lead gets the per-run post, a failure included, and the worker's next queued message starts).
 * A turn nobody dispatched finishes nothing. `functions.ts` is loaded only when a run is waiting, so the ingest
 * does not carry the sub-agent module on every turn, and the two modules do not import each other at load.
 */
export const settleWorkerRun = async (ctx: MutationCtx, stream: Stream, outcome: SubAgentOutcome): Promise<void> => {
    const run = await findRunningHostRun(ctx, stream);

    if (!run) {
        return;
    }

    const { finishRun } = await import("../../sub-agents/functions");

    await finishRun(ctx, run._id, outcome);
};

/**
 * Saves the reply and ends the stream, whoever ends it. A stream that already ended is left alone (false). The
 * session goes idle only when the caller says so (`idle`: a turn's end), not for a revoke, which has ended it. A worker run
 * that sent the turn ends after that, so the line it holds can start the next message on a session that is free.
 */
export const endHostTurn = async (ctx: MutationCtx, stream: Stream, told: HostTurnEnd & { idle?: boolean }, now: number): Promise<boolean> => {
    if (!isLiveStream(stream)) {
        return false;
    }

    // An agent that was heard of in the turn has the prompt, whatever is said of it.
    const neverSent = told.neverSent === true && stream.hostState !== "running";
    const end = { ...told, neverSent };

    const { hostStop, replyId, text } = await saveHostReply(ctx, stream, end, now);

    await withdrawPermissionAnswers(ctx, stream, now);
    await withdrawQuestionAnswers(ctx, stream, now);

    // Only a timeout can be taken back (`revive.ts`): the computer may have slept, and its next post continues the turn.
    const kept = end.reason === "timeout" ? replyId : undefined;

    if (!(await endHostStream(ctx, stream, { reason: end.reason, ...(kept !== undefined && { replyId: kept }), status: STATUS_OF[end.reason] }, now))) {
        return false;
    }

    await scheduleChangedFiles(ctx, stream, end.changes?.files, now);

    const failure = await noteOriginEnd(ctx, stream, end, hostStop);

    // A pull request's guide written by this turn is finished, or failed, by how the turn ended. A turn the agent began itself wrote none.
    const opener = await ctx.db.get("messages", stream.messageId as Id<"messages">);

    // The app's own notes can have gone into the turn before its prompt was kept back, which reads as a word of the agent's. The computer's word then still holds for a
    // prompt with no origin: the conversation it was to carry is owed again. One nobody typed has its marks taken back only where it is certain.
    if (neverSent || (told.neverSent === true && stream.hostOrigin === undefined)) {
        await takeBackUnreached(ctx, stream);
    }

    if (opener) {
        // A prompt the person typed that waited in vain (for their own model server, for the folder to be recorded) says nothing of the agent's saved session.
        // So too for what the agent worked on last (`untyped-work.ts`), where a prompt nobody typed that the person sent again counts unless it is certain.
        const isSaid = told.neverSent === true && promptOriginOf(opener.message as Parameters<typeof promptOriginOf>[0]) === undefined;

        await recordReceipt(ctx, opener, {
            neverSent: neverSent || isSaid,
            unreceived: (neverSent && stream.hostOrigin !== undefined) || isUnreceived(stream.hostState, end.reason),
        });
    }

    if (!opener || !isOwnTurnRow(opener)) {
        await settleHostGuide(ctx, stream, end.reason);
    }

    // Another host turn still live on the thread keeps the shared session busy: stopping one of two overlapping turns is not the
    // session's end.
    const another = await newestHostStream(ctx, stream.threadId as Id<"threads">, ["pending", "streaming"]);

    if (end.idle && another === undefined) {
        const session = await sessionOfThread(ctx, stream.threadId as Id<"threads">);

        if (session) {
            await touchSession(ctx, session, "idle", now);
        }
    }

    await settleWorkerRun(ctx, stream, workerOutcomeOf(end, text, hostStop));

    // What workers of this chat answered waited for the turn to end (`postRunResult`). One that its computer may take up again goes on holding it.
    if (stream.hostHoldsResults === true && another === undefined && end.reason !== "timeout") {
        const { releaseHeldResults } = await import("../../sub-agents/functions");

        await releaseHeldResults(ctx, stream.threadId);
    }

    if (stream.hostOrigin?.kind === "unattended") {
        const isStopped = end.reason === "stopped" || end.reason === "cancelled";

        await settleRun(ctx, stream, await runEndOf(ctx, stream, { counts: end.run, failure, isStopped, neverSent, text }));
    }

    return true;
};

/** The host's `turn_end` or Stop: {@link endHostTurn}, then the session is free again. */
export const finishHostTurn = async (ctx: MutationCtx, stream: Stream, end: HostTurnEnd, now: number): Promise<boolean> =>
    await endHostTurn(ctx, stream, { ...end, idle: true }, now);

/**
 * The computer says of a turn a Stop had ended here that its agent never got the prompt: it waited there, for its session or behind another turn. Only while
 * no later turn of the chat could have been judged by what this one left on the session.
 */
export const noteLateReceipt = async (ctx: MutationCtx, stream: Stream): Promise<void> => {
    const newest = await newestHostStream(ctx, stream.threadId as Id<"threads">, ["pending", "streaming", "done", "error", "timeout"]);

    if (stream.hostEndReason !== "stopped" || newest?._id !== stream._id) {
        return;
    }

    const opener = await ctx.db.get("messages", stream.messageId as Id<"messages">);

    await takeBackUnreached(ctx, stream);

    if (opener) {
        await recordReceipt(ctx, opener, { neverSent: true, unreceived: stream.hostOrigin !== undefined || isUnreceivedPrompt(opener) });
    }
};

/** Live host streams read per pass by {@link endLiveHostTurns}. A thread runs one turn at a time, so a pass is rarely more than one. */
export const LIVE_STREAM_BATCH = 50;

/**
 * Ends every live host stream of a thread through {@link endHostTurn}, each saving its reply. Read in bounded
 * passes: a stream that ended is no longer live, so the next pass starts from the front and finds the rest.
 */
export const endLiveHostTurns = async (
    ctx: MutationCtx,
    threadId: Id<"threads">,
    end: Pick<HostTurnEnd, "error" | "neverSent" | "reason">,
    now: number,
): Promise<void> => {
    // repo-rule-disable-next-line endless-mutation-loop -- a thread has at most one live host stream (ingest answers busy to a second), so a pass ends one; LIVE_STREAM_BATCH only bounds a thread that broke that
    for (;;) {
        const { page: live } = await ctx.db.persistentStreams.findMany({
            limit: LIVE_STREAM_BATCH,
            where: { producer: "host", status: { in: ["pending", "streaming"] }, threadId },
        });
        let ended = 0;

        for (const stream of live) {
            if (await endHostTurn(ctx, stream, end, now)) {
                ended += 1;
            }
        }

        if (live.length < LIVE_STREAM_BATCH || ended === 0) {
            return;
        }
    }
};

/**
 * Asks the stream's host to stop the turn. Best effort: a refusal (budget, device gone) leaves the stream ended all the same.
 * The computer drops the prompts queued behind the turn unless `keepQueue`. A worker's thread always keeps them: only the
 * worker's own messages queue there (`/hosts/send` refuses its thread), and ending the stopped turn signs the next one's
 * `acp_send` in the same transaction, which the computer may apply before this cancel.
 */
export const sendHostCancel = async (ctx: MutationCtx, stream: Stream, now: number, keepQueue = false): Promise<boolean> => {
    // Nothing runs on the computer for this stream, so there is nothing to cancel: that counts as delivered.
    if (!stream.hostTurnId) {
        return true;
    }

    const keep = keepQueue || (await isWorkerThread(ctx, stream.threadId));

    const session = await sessionOfThread(ctx, stream.threadId as Id<"threads">);

    if (!session || session.status === "ended") {
        return true;
    }

    try {
        const result = await createAcpCancelCall(
            ctx,
            {
                deviceId: session.deviceId,
                hostSessionId: session.hostSessionId,
                keepQueue: keep,
                threadId: stream.threadId as Id<"threads">,
                turnId: stream.hostTurnId,
                userId: stream.userId,
            },
            now,
        );

        // A refusal is an answer, not a throw: the device already holds its whole budget of open calls (`busy`) or is
        // gone (`ineligible`). The stream ends all the same, and the host stops the turn when its own cap or restart does.
        if ("error" in result) {
            streamLogger.warn(`[acp] could not ask the host to cancel a turn: ${result.error}`);

            return false;
        }

        return true;
    } catch (error) {
        // Best effort, as above: the stream ends either way.
        streamLogger.warn("[acp] could not ask the host to cancel a turn", error);

        return false;
    }
};

/**
 * What a turn stopped from here leaves of its work, as its `turn_end` would. Only while the computer is online, so the
 * cancel can reach it; a cancel it never takes drops the state again (`onAcpCallEnded`). Never fails the Stop.
 */
const recordStoppedWork = async (ctx: MutationCtx, stream: Stream, now: number): Promise<void> => {
    const threadId = stream.threadId as Id<"threads">;

    try {
        const [thread, session] = await Promise.all([ctx.db.get("threads", threadId), sessionOfThread(ctx, threadId)]);

        if (!thread || !session || session.status === "ended") {
            return;
        }

        const device = await ctx.db.devices.findFirst({ where: { _id: session.deviceId } });

        if (device && isDeviceOnline(device, now)) {
            await recordWorkCheckpoint(ctx, { planSeq: stream.hostPlanSeq, reason: "stopped", session, stream, thread }, now);
        }
    } catch (error) {
        streamLogger.warn("[acp] a stopped turn's work checkpoint was not kept", error);
    }
};

/** The sidebar's Stop for a host stream: keep what was written, end the stream, tell the host to cancel. */
export const stopHostTurn = async (ctx: MutationCtx, stream: Stream, now: number, keepQueue = false): Promise<boolean> => {
    if (!isLiveStream(stream)) {
        return true;
    }

    // A prompt the computer has not acknowledged is withdrawn, so a Stop before the computer took it means it never runs.
    const neverSent = stream.hostState === "accepted" && (await withdrawSend(ctx, stream, now));

    // Words added to the turn that the computer has not taken do not start a prompt after the Stop, whatever state the turn was in.
    await withdrawSteers(ctx, stream, now);

    // The cancel is signed BEFORE the turn ends: ending it can start the worker's next queued message, whose send must
    // follow the cancel, not reach the computer while it is still running the turn that was stopped.
    const delivered = await sendHostCancel(ctx, stream, now, keepQueue);

    await finishHostTurn(ctx, stream, { neverSent, reason: "stopped" }, now);

    // A cancel the computer was not told of leaves its agent running.
    if (delivered) {
        await recordStoppedWork(ctx, stream, now);
    }

    return delivered;
};

/**
 * Ends a live host turn from the Neore side, for a worker run that was stopped or failed while its turn ran: a prompt the
 * computer has not acknowledged is withdrawn so it cannot start later, what the agent wrote is kept, and the computer is told to cancel.
 */
export const cancelHostTurnNow = async (ctx: MutationCtx, stream: Stream, now: number): Promise<void> => {
    // What waits on the computer behind this turn is other runs' messages, so the cancel leaves it queued.
    await stopHostTurn(ctx, stream, now, true);
};
