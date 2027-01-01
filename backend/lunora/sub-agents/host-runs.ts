/**
 * A worker run on a paired computer's coding agent (agent-orchestrator.md S5): the dispatch as the existing
 * `acp_send` call, and the reads that tie a run to its host turn. Light on purpose: the `acp` module reads these from
 * the turn's end, and `functions.ts` (which finishes runs) is loaded from there only when a run is actually waiting.
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { hostContextForTurn } from "../acp/lib/host-context-send";
import { queueHostTurn } from "../acp/lib/send-turn";
import type { DeviceTaintSource } from "../devices/lib/taint";
import { sessionOfThread } from "../acp/lib/sessions";
import { hasUndecidedFork } from "../acp/lib/undecided-fork";
import { markLeadChain } from "../agent/others-words";
import { isLiveStream } from "../chat/streaming/persistent/host";
import { buildSubAgentPrompt } from "./logic";
import { roleInstructionsByOthers, roleSystemText } from "./roles";

type RunDoc = Doc<"subAgentRuns">;

/** Every untrusted source: the lead's run is not traced call by call, so its task is treated as having read all of them. */
const LEAD_TASK_TAINT: ReadonlyArray<DeviceTaintSource> = ["web", "knowledge", "mcp", "device", "files"];

/**
 * What a worker run is sent to the agent as: the person's own words as written, a lead's task framed as a delegation,
 * after its role's instructions when it has a role (the coding agent has no system text of ours to carry them).
 */
const promptOf = (run: Pick<RunDoc, "clientId" | "role" | "task">): string => {
    if (run.clientId !== undefined) {
        return run.task;
    }

    const prompt = buildSubAgentPrompt(run.task);

    return run.role ? `${roleSystemText(run.role)}\n\n${prompt}` : prompt;
};

const REFUSALS = {
    busy: "That computer is busy. Try again in a moment.",
    context_unsupported: "That computer cannot take this account guidance.",
    ineligible: "That computer is no longer paired.",
    input_too_large: "The message is too long to send to the agent.",
    offline: "The host did not answer: that computer is offline.",
    outdated: "The Neore app on that computer is out of date. Update it, then try again.",
} as const;

/** How often a message that met a computer with no room for another call is tried again before it fails. A turn holding the session does not count ({@link HostSendRefusal}). */
export const HOST_START_MAX_ATTEMPTS = 8;

/** The wait between tries while a turn holds the session: its length is not ours to know, so a steady poll rather than a growing wait. */
export const HOST_SESSION_BUSY_RETRY_MS = 30_000;

const HOST_START_RETRY_BASE_MS = 5000;
const HOST_START_RETRY_CAP_MS = 120_000;

/** The wait before the next try after `attempts` busy answers: 5 s, doubling, at most 2 min. */
export const hostStartRetryDelayMs = (attempts: number): number => Math.min(HOST_START_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1), HOST_START_RETRY_CAP_MS);

/**
 * Why a host run's message was not sent: `retry` means the computer is only busy right now, so the run waits; otherwise it is final.
 * `holdsSession` is the busy that is another turn running in the session: it ends when that turn does (a host stream
 * is bounded by its own reaper), so the wait is not counted toward {@link HOST_START_MAX_ATTEMPTS}.
 */
export type HostSendRefusal = { error: string; holdsSession?: boolean; retry: boolean };

/**
 * Sends a claimed run's message to the worker's agent: the same signed `acp_send` as a message from the web
 * (`queueHostTurn`), under a turn id the run keeps, so that turn's end finishes this run and no other. Answers why
 * nothing was sent: a refusal that is `retry` is a busy computer (its open-call budget is spent, or a turn holds the
 * session: `holdsSession`) and the caller holds the run for another try; any other fails the run, the turn is not held back for a
 * host that is not answering.
 */
export const sendHostRunTurn = async (ctx: MutationCtx, run: RunDoc, now: number): Promise<HostSendRefusal | { turnId: string }> => {
    const session = run.childThreadId === undefined ? null : await sessionOfThread(ctx, run.childThreadId as Id<"threads">);

    if (!session || session.status === "ended") {
        return { error: "The agent's session has ended. Start a new worker to continue.", retry: false };
    }

    // The session runs one turn at a time. A turn the person started in the desktop window holds it.
    const busy = await ctx.db.persistentStreams.findFirst({
        where: { producer: "host", status: { in: ["pending", "streaming"] }, threadId: session.threadId },
    });

    if (busy) {
        return { error: "The agent is busy with another turn on that computer.", holdsSession: true, retry: true };
    }

    // A fork of this chat is waiting for its agent to say whether it forked its session: a turn now would be in the source's session and
    // not in the fork's copy. Like a turn holding the session, it ends on its own, so the run waits and is not counted against its tries.
    if (await hasUndecidedFork(ctx, session.threadId)) {
        return { error: "A fork of this chat is still starting. The message goes once it has.", holdsSession: true, retry: true };
    }

    // A task the lead wrote is model output, shaped by whatever the lead's run read: mark it untrusted on every count,
    // so the computer never offers "Always allow" for that turn, and save it as the app's text, not the person's typing.
    // One the person typed (`clientId`) is theirs.
    const typed = run.clientId !== undefined;
    // The worker's own session holds no guidance until its first brief carried it; later briefs carry it only when it changed. The run is the
    // person's own: a worker belongs to its lead's owner alone.
    const thread = run.impersonated ? null : await ctx.db.get("threads", session.threadId);
    const context = thread?.userId === run.userId ? await hostContextForTurn(ctx, { session, thread, userId: run.userId }, now) : undefined;
    const queued = await queueHostTurn(
        ctx,
        {
            appWritten: !typed,
            context,
            impersonated: run.impersonated,
            origin: undefined,
            own: run.ownWords,
            session,
            taintedBy: typed ? undefined : LEAD_TASK_TAINT,
            text: promptOf(run),
            threadId: session.threadId,
            userId: run.userId,
        },
        now,
    );

    if ("error" in queued) {
        return { error: REFUSALS[queued.error], retry: queued.error === "busy" };
    }

    await ctx.db.patch("subAgentRuns", run._id, { hostTurnId: queued.turnId, updatedAt: now });

    // Role instructions not the person's own (a project owner's, or written from a sign-in not theirs), or guidance holding text the
    // person did not write in the editor (a plugin's or an imported skill, team notes), reach the lead chat through the worker's report:
    // every chat above the worker's is marked.
    if (roleInstructionsByOthers(run.role) || context?.tainted === true) {
        await markLeadChain(ctx, session.threadId, now);
    }

    return { turnId: queued.turnId };
};

/** The running host run that sent this stream's turn, or null: a turn nobody dispatched belongs to no run. */
export const findRunningHostRun = async (
    ctx: Pick<MutationCtx, "db">,
    stream: Pick<Doc<"persistentStreams">, "hostTurnId" | "threadId">,
): Promise<RunDoc | null> => {
    if (stream.hostTurnId === undefined) {
        return null;
    }

    const running = await ctx.db
        .query("subAgentRuns")
        .withIndex("by_childThreadId_and_status", (q) => q.eq("childThreadId", stream.threadId).eq("status", "running"))
        .take(5);

    return running.find((run) => run.runner?.kind === "host" && run.hostTurnId === stream.hostTurnId) ?? null;
};

/**
 * A host run's activity: when its host last wrote an event, and whether the agent is waiting on a person's answer to a
 * permission request. The worker's thread shows no new message while a turn streams (the reply is saved at its end),
 * so the stream's own events are the clock. While it waits on a person it is not stuck, and neither the quiet notice
 * nor the stale clock runs.
 *
 * `chunk` is for the reaper: the later of the newest event and the session's clock. The session's clock matters
 * because the desktop's keepalive posts (every 30 s, while a long tool call is silent) write no chunk but do move it;
 * without it a turn inside one long build would read as quiet. A live query reads `session` alone, which moves at
 * most every `SESSION_TOUCH_MS`: every post writes a chunk, and a view reading it would re-run for every viewer
 * several times a second.
 *
 * The session is the thread's current one ({@link sessionOfThread}), not any row of the thread: after a switch of
 * agent the earlier, ended sessions are still there.
 */
export const hostRunActivity = async (
    ctx: Pick<QueryCtx, "db">,
    run: Pick<RunDoc, "childThreadId" | "hostTurnId">,
    precision: "chunk" | "session",
): Promise<{ at: number | undefined; waitingOnPerson: boolean }> => {
    const stream = run.hostTurnId === undefined ? null : await ctx.db.persistentStreams.findFirst({ where: { hostTurnId: run.hostTurnId } });

    if (!stream) {
        return { at: undefined, waitingOnPerson: false };
    }

    const waitingOnPerson = isLiveStream(stream) && (stream.hostPendingPermissions?.length ?? 0) > 0;
    const session = await sessionOfThread(ctx, stream.threadId as Id<"threads">);

    if (precision === "session") {
        return { at: session?.lastEventAt, waitingOnPerson };
    }

    const newest = await ctx.db.persistentChunks.findFirst({ orderBy: [{ seq: "desc" }], where: { streamId: stream._id } });
    const at = Math.max(newest?._creationTime ?? 0, session?.lastEventAt ?? 0);

    return { at: at === 0 ? undefined : at, waitingOnPerson };
};
