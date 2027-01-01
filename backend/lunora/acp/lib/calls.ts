/**
 * What a coding-agent command's end means for the thread (acp-agent-host.md §4.1, §4.6), whichever way the
 * call ends: the desktop's signed result, its refusal to run the call, the claim window closing, or the deadline.
 *
 * - `acp_send` accepted: the host holds the prompt, so the turn is `received` (forward only; the host's own
 *   `turn_start` says the same).
 * - `acp_send` refused or never answered: the turn never reached the agent. The stream ends as failed with the
 *   reason, so no client keeps a "Sending" turn that nothing will carry out. A turn the host already acknowledged is
 *   its own to end, and is left alone.
 * - `acp_start` refused or never answered: the session never opened, so it ends.
 * - `acp_clone` needs nothing here: it touches no session or turn, and its own row (status and signed refusal) is what `getHostClone` reads.
 * - `acp_restore` ended: a dry run that answered schedules the clearing of its list of paths; an apply records its phrase and counts on its checkpoint and,
 *   when files were put back, marks the session so the agent's next prompt carries the one fixed notice (`restore-end.ts`).
 * - `acp_move` ended: a plan that answered schedules the clearing of its list of paths; an apply that answered `ready` schedules the switch-over of the chat,
 *   any other end frees the chat with a closed reason (`move-end.ts`).
 * - `acp_handoff` ended: the same for a plan and for a capture, which goes to another computer; a delete says so on its row (`handoff-end.ts`).
 * - `acp_set_config` ended either way: the session row records how the agent answered (`optionResult`), which the
 *   options row beside the composer shows. A change that was not carried out leaves the options as they were.
 *
 * And the prompt is cleared. A device call keeps its text in `input` and in its signed `envelope`, and the audit
 * list previews `input` for 30 days; the thread keeps the text as the user's message, and the desktop has the
 * envelope by the time the call ends.
 */
import type { Doc, Id } from "../../_generated/dataModel";
import { internal } from "../../_generated/internal";
import type { MutationCtx } from "../../_generated/server";
import { isForwardHostState, updateHostStream } from "../../chat/streaming/persistent/host";
import { onAuthCallEnded } from "../../devices/lib/auth-end";
import { onUsageCallEnded } from "../../devices/lib/usage-end";
import { isRecord } from "../../lib/storage-sign";
import { carriesContext, clearContextPush, isAcpAuthTool, isAcpTool, isAcpUsageTool, OPEN_CALL_PAGE, OPEN_CALL_STATUSES } from "../../devices/lib/state";
import { HANDOFF_START_GRACE_MS, START_GRACE_MS, WORKTREE_SETUP_MS } from "./constants";
import { finishHostTurn } from "./finish";
import { dropBranchLinks } from "./fork-fallback";
import { onHandoffEnded } from "./handoff-end";
import { onMoveEnded, settleFailedMove } from "./move-end";
import { ORIGIN_REFUSALS, type OriginRefusal, originRefusalOf, refusalText } from "./origin";
import { markReattachFailed } from "./reattach";
import { onRestoreEnded } from "./restore-end";
import { onRetireEnded } from "./retire";
import { endSessionRow } from "./sessions";
import { CONTEXT_OFF_NOTICE, CONTEXT_SCOPE_NOTICE } from "./start";
import { leavesSavedSession } from "./start-model";
import { withdrawSend } from "./withdraw";
import { dropUnstoppedWork } from "./work-checkpoint";
import { markWorktreeFailed } from "./worktree";

type Call = Doc<"deviceCalls">;

/** `output` is the computer's signed answer of an `acp_restore` only (judged, and dropped unless it is a closed document, by `onRestoreEnded`): no other call passes one. */
export type AcpCallEnd = {
    error?: string;
    output?: string;
    /** The computer signed this end itself: what it says it refused did not happen. Any other end is this side's own conclusion. */
    signed?: true;
    status: "completed" | "denied" | "expired" | "failed";
};

/** Whether what a call asked for is known not to have been done: its computer signed that, or nobody ever claimed it. A claim that lapsed may have been acted on. */
const isKnownUndone = (call: Call, end: AcpCallEnd): boolean => end.status !== "completed" && (end.signed === true || call.claimedAt === undefined);

export const HOST_DID_NOT_ANSWER = "host did not answer";

const inputOf = (call: Call): Record<string, unknown> => {
    try {
        const parsed: unknown = JSON.parse(call.input);

        return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
        return {};
    }
};

/** What the computer's Rust core signs when it refuses guidance because its owner switched sharing off (`CONTEXT_OFF` in `device-core/src/acp_call.rs`). */
export const CONTEXT_OFF_REASON = "context_off";

export const REFUSAL_PREFIX = /^(The device refused the request|refused): ?/u;

/** Why the computer did not carry a command out, in its own words. */
const refusedFor = (end: AcpCallEnd): string => (end.error ?? "").replace(REFUSAL_PREFIX, "").trim();

/** The words a thread shows for a command that was not carried out. `refusal`: the words of one for what sent the prompt (`origin.ts`). */
const reasonOf = (end: AcpCallEnd, reason: string, refusal: string | undefined): string => {
    // One that was claimed before and is refused only on a second look is no refusal of the first: nobody can say what came of that.
    if (end.status === "expired" || (refusal === undefined && originRefusalOf(reason) !== undefined)) {
        return "The host did not answer.";
    }

    if (refusal !== undefined) {
        return refusal;
    }

    return reason === "" ? "The host did not carry out the message." : `The host did not carry out the message: ${reason.slice(0, 300)}.`;
};

export const SESSION_NEVER_OPENED = "The agent did not start, so the message was not sent.";

/**
 * A session still waiting for its agent to open ends, and so does a message held for it (`acp_send` is accepted
 * while the session is `starting`): its stream fails with the reason instead of waiting for the reaper. One that
 * opened meanwhile is left alone.
 */
export const endStartingSession = async (
    ctx: MutationCtx,
    deviceId: Id<"devices">,
    hostSessionId: string,
    now: number,
    /** `neverOpened`: it is known that no agent opened or will. `refusal`: why the start was refused for what asked for it, when that is what ends it. */
    { neverOpened = false, refusal }: { neverOpened?: boolean; refusal?: OriginRefusal } = {},
): Promise<void> => {
    const session = await ctx.db.acpSessions.findFirst({ where: { deviceId, hostSessionId } });

    if (session?.status !== "starting") {
        return;
    }

    await endSessionRow(ctx, session, now);

    // The agent never opened: the chat can go on with a fresh session on the next message (`canReopenSession`).
    await ctx.db.patch("acpSessions", session._id, { openFailed: true });

    // A moved session that never opened: the chat did not move, and the next message starts in the project folder (`move-end.ts#settleFailedMove`).
    await settleFailedMove(ctx, session._id);

    // A fork whose agent never opened holds none of the source's conversation, so its chat is not a branch of it, as one whose agent
    // reported it did not fork (`settleForkFallback`). Only here, not in `endSessionRow`: a deleted fork keeps its link for a restore.
    if (session.awaitingForkResult === true) {
        await dropBranchLinks(ctx, session.threadId);
    }

    // A session that was to load its saved one never did: the divider that asked is no longer a resumed session. One that ended before the agent was asked for it
    // says nothing of the saved session: the next start asks for it again (`session-reopen.ts`).
    if (session.nativeSessionId !== undefined && !leavesSavedSession(session)) {
        await markReattachFailed(ctx, session.threadId, "load_failed");
    }

    const held = await ctx.db.persistentStreams.findFirst({
        orderBy: [{ _creationTime: "desc" }],
        where: { producer: "host", status: { in: ["pending", "streaming"] }, threadId: session.threadId },
    });

    if (held) {
        // Not delivered to a session that is over here: an agent that opens later all the same would run it unseen.
        const withdrawn = held.hostState === "accepted" && (await withdrawSend(ctx, held, now));

        await finishHostTurn(
            ctx,
            held,
            {
                error: refusal === undefined || held.hostOrigin === undefined ? SESSION_NEVER_OPENED : refusalText(refusal, held.hostOrigin.kind),
                neverSent: neverOpened || withdrawn,
                reason: "failed",
                refusal,
            },
            now,
        );
    }
};

/**
 * The only reasons an option change shows: the fixed phrases the computer signs (`AgentSession.setOption`, the receipt log). What
 * else a failed call carries (a relay's exception, a device's own message) can quote the environment, so it is never shown.
 */
const OPTION_REASONS: ReadonlySet<string> = new Set([
    "a mode is changed on the computer, not from here",
    "that session no longer exists",
    "the agent did not accept the change",
    "the agent did not answer",
    "the agent did not apply the change",
    "the agent does not offer that choice",
    "the app restarted before the agent answered, so the change may or may not have been made",
    "the device was removed",
    "this session is not open",
]);

const OTHER_REASON = "The host did not change the option.";

/** Records how an `acp_set_config` call ended on its session, for the options row to show. */
const recordOptionResult = async (ctx: MutationCtx, call: Call, input: Record<string, unknown>, end: AcpCallEnd, now: number): Promise<void> => {
    if (typeof input.sessionId !== "string" || typeof input.valueId !== "string") {
        return;
    }

    const session = await ctx.db.acpSessions.findFirst({ where: { deviceId: call.deviceId, hostSessionId: input.sessionId } });

    if (!session || session.userId !== call.userId) {
        return;
    }

    // A change asked for after this one, already answered, stands: an older change ending now (its window closed late) does not replace it.
    const answered = session.optionResult === undefined ? null : await ctx.db.get("deviceCalls", session.optionResult.callId as Id<"deviceCalls">);

    if (answered && answered.createdAt > call.createdAt) {
        return;
    }

    const signed = (end.error ?? "").replace(REFUSAL_PREFIX, "").trim();
    let reason = OPTION_REASONS.has(signed) ? signed : OTHER_REASON;

    if (end.status === "expired") {
        reason = "The host did not answer.";
    }

    await ctx.db.patch("acpSessions", session._id, {
        optionResult: {
            at: now,
            callId: call._id as string,
            outcome: end.status === "completed" ? "confirmed" : "refused",
            ...(typeof input.optionId === "string" && { optionId: input.optionId }),
            ...(end.status !== "completed" && { reason }),
            valueId: input.valueId,
        },
    });
};

/**
 * A device removed while its option changes are open: each of those calls ends without a reply, so the change gets its refusal
 * here, as it would from the computer. Other calls keep the ending they always had.
 */
export const recordRemovedDeviceOptions = async (ctx: MutationCtx, deviceId: Id<"devices">, now: number): Promise<void> => {
    // Every open call, page by page: a change beyond the first page would otherwise get no answer before its call expires.
    for (const status of OPEN_CALL_STATUSES) {
        let cursor: string | undefined;

        do {
            const page = await ctx.db.deviceCalls.findMany({ cursor, limit: OPEN_CALL_PAGE, where: { deviceId, status } });

            for (const call of page.page) {
                if (call.toolName === "acp_set_config") {
                    await recordOptionResult(ctx, call, inputOf(call), { error: "the device was removed", status: "failed" }, now);
                }
            }

            cursor = page.isDone ? undefined : (page.continueCursor ?? undefined);
        } while (cursor);
    }
};

/**
 * Run with the call as it was BEFORE its terminal write, since the effects read the prompt's ids from `input`.
 * Does nothing for a device tool.
 */
export const onAcpCallEnded = async (ctx: MutationCtx, call: Call, end: AcpCallEnd, now: number): Promise<void> => {
    if (!isAcpTool(call.toolName)) {
        return;
    }

    // A sign-in call belongs to no turn or session: its end is read by the sign-in rows (`devices/lib/auth-end.ts`).
    if (isAcpAuthTool(call.toolName)) {
        await onAuthCallEnded(ctx, call, end, now);

        return;
    }

    if (isAcpUsageTool(call.toolName)) {
        await onUsageCallEnded(ctx, call, end, now);

        return;
    }

    const input = inputOf(call);

    // The computer answers every cancel it takes as completed, a turn already over included: any other end means it never got it.
    if (call.toolName === "acp_cancel") {
        if (end.status !== "completed" && typeof input.turnId === "string") {
            await dropUnstoppedWork(ctx, input.turnId);
        }

        return;
    }

    if (call.toolName === "acp_set_config") {
        await recordOptionResult(ctx, call, input, end, now);

        return;
    }

    if (call.toolName === "acp_move" || call.toolName === "acp_handoff") {
        const ended = call.toolName === "acp_move" ? onMoveEnded : onHandoffEnded;

        await ended(ctx, call, input, { ...end, ...(end.error !== undefined && { error: end.error.replace(REFUSAL_PREFIX, "") }) }, now);

        return;
    }

    if (call.toolName === "acp_retire") {
        await onRetireEnded(ctx, call, { ...end, ...(end.error !== undefined && { error: end.error.replace(REFUSAL_PREFIX, "") }) });

        return;
    }

    if (call.toolName === "acp_restore") {
        await onRestoreEnded(ctx, call, input, { ...end, ...(end.error !== undefined && { error: end.error.replace(REFUSAL_PREFIX, "") }) }, now);

        return;
    }

    if (call.toolName === "acp_send" && typeof input.turnId === "string") {
        // The computer's own owner switched guidance off since its last manifest: it refused the block, and with it the whole send. The row
        // says so now, so the next send carries none (whether or not the turn is still there to end). Matched exactly, and only for a send
        // that carried guidance: any other refusal keeps its own wording.
        const reason = refusedFor(end);
        const refusedGuidance = end.status !== "completed" && reason === CONTEXT_OFF_REASON && carriesContext(call);

        if (refusedGuidance) {
            await clearContextPush(ctx, call.deviceId, call.manifestIssuedAt);
        }

        const stream = await ctx.db.persistentStreams.findFirst({ where: { hostTurnId: input.turnId } });

        if (!stream) {
            return;
        }

        if (end.status === "completed") {
            if (isForwardHostState(stream.hostState, "received") && stream.status === "pending") {
                await updateHostStream(ctx, stream, { hostState: "received", streaming: false });
            }
        } else if (stream.hostState === "accepted") {
            // The person is told to send again: their text is the saved message. A claim that was refused for the same reason
            // (`refuseClaim`) already carries the notice, which is shown as it is.
            const isUndone = isKnownUndone(call, end);
            const refusal = isUndone && stream.hostOrigin !== undefined ? originRefusalOf(reason) : undefined;
            // The computer did not carry this call out a second time, but the agent had its prompt from the first.
            const neverSent = isUndone && (refusal === undefined || !ORIGIN_REFUSALS[refusal].reachedAgent);
            const refusalWords = refusal && stream.hostOrigin && refusalText(refusal, stream.hostOrigin.kind);

            const refusedAtClaim = end.error === CONTEXT_OFF_NOTICE || end.error === CONTEXT_SCOPE_NOTICE ? end.error : undefined;

            await finishHostTurn(
                ctx,
                stream,
                { error: (refusedGuidance ? CONTEXT_OFF_NOTICE : refusedAtClaim) ?? reasonOf(end, reason, refusalWords), neverSent, reason: "failed", refusal },
                now,
            );
        }

        return;
    }

    if (call.toolName === "acp_start" && typeof input.sessionId === "string") {
        if (end.status === "completed") {
            const worktree = isRecord(input.worktree) ? input.worktree : undefined;
            const grace = worktree?.handoff === undefined ? START_GRACE_MS : HANDOFF_START_GRACE_MS;

            // Whether a setup script will run there is known only to the computer, so every start in a worktree gets the time for one.
            await ctx.scheduler.runAfter(grace + (worktree === undefined ? 0 : WORKTREE_SETUP_MS), internal.acp.calls.endUnopenedSession, {
                deviceId: call.deviceId,
                hostSessionId: input.sessionId,
            });

            return;
        }

        // A start the computer refused or failed: a worktree it was asked for is not made, and the session says why with a fixed phrase, never the
        // computer's own words (`worktreeReasonOf` keeps only a phrase on the list).
        const refused = await ctx.db.acpSessions.findFirst({ where: { deviceId: call.deviceId, hostSessionId: input.sessionId } });

        if (refused?.status === "starting") {
            await markWorktreeFailed(ctx, refused, (end.error ?? "").replace(REFUSAL_PREFIX, ""));
        }

        const neverOpened = isKnownUndone(call, end);

        await endStartingSession(ctx, call.deviceId, input.sessionId, now, {
            neverOpened,
            refusal: neverOpened ? originRefusalOf(refusedFor(end)) : undefined,
        });
    }
};
