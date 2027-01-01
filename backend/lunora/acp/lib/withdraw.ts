/**
 * Coding-agent commands that must not be delivered once the turn they belong to is over. Expiring the call is what
 * stops it: a host that comes back finds nothing pending to claim.
 */
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { patchDeviceCall } from "../../devices/lib/call-writes";
import { ACP_CLEARED } from "./constants";
import { sessionOfThread } from "./sessions";

type Call = Doc<"deviceCalls">;
type Stream = Doc<"persistentStreams">;

const turnIdOf = (call: Call): string | undefined => {
    try {
        const parsed = JSON.parse(call.input) as { turnId?: unknown };

        return typeof parsed.turnId === "string" ? parsed.turnId : undefined;
    } catch {
        return undefined;
    }
};

/** Expires the open calls that match. Answers whether there was one and nobody ever claimed any: a claim that lapsed back to `pending` keeps its time. */
const withdraw = async (
    ctx: MutationCtx,
    threadId: Id<"threads">,
    now: number,
    reason: string,
    matches: (call: Call) => boolean,
    statuses: ReadonlyArray<"claimed" | "pending"> = ["pending", "claimed"],
): Promise<boolean> => {
    const session = await sessionOfThread(ctx, threadId);

    if (!session) {
        return false;
    }

    let claimed = 0;

    let found = 0;

    for (const status of statuses) {
        const { page } = await ctx.db.deviceCalls.findMany({ limit: 50, where: { deviceId: session.deviceId, status } });

        for (const call of page) {
            if (!matches(call)) {
                continue;
            }

            found += 1;
            claimed += call.claimedAt === undefined ? 0 : 1;
            await patchDeviceCall(ctx, call._id, { completedAt: now, error: reason, status: "expired", ...ACP_CLEARED });
        }
    }

    return found > 0 && claimed === 0;
};

/** The turn a send adds its words to (`steer: { turnId }`, `lib/steer-turn.ts`), or none for an ordinary send. */
const steeredTurnOf = (call: Call): string | undefined => {
    try {
        const parsed = JSON.parse(call.input) as { steer?: { turnId?: unknown } };

        return typeof parsed.steer?.turnId === "string" ? parsed.steer.turnId : undefined;
    } catch {
        return undefined;
    }
};

/**
 * Words added to a turn (`lib/steer-turn.ts`) that the computer has not taken are not delivered once the person's Stop, a deletion or a timeout ended things:
 * a steer that comes after a natural end is handed back and sent as a prompt, but one that Stop or a delete met must not start a new turn. Every steer of the
 * thread is expired, not only those naming the turn that ended: a steer that named an earlier turn is just as unwanted. Only a call still `pending` is
 * expired; one the computer already took is running there and is answered by what it does.
 */
export const withdrawSteersOfThread = async (ctx: MutationCtx, threadId: Id<"threads">, now: number): Promise<void> => {
    await withdraw(ctx, threadId, now, "Stopped", (call) => call.toolName === "acp_send" && call.threadId === threadId && steeredTurnOf(call) !== undefined, [
        "pending",
    ]);
};

/**
 * A prompt the computer has not acknowledged does not run after the person pressed Stop, or once its turn is over for another reason. Answers whether it is known
 * never to have reached the computer: one it claimed and did not answer may be running there.
 */
export const withdrawSend = async (ctx: MutationCtx, stream: Stream, now: number): Promise<boolean> =>
    await withdraw(ctx, stream.threadId as Id<"threads">, now, "Stopped", (call) => call.toolName === "acp_send" && turnIdOf(call) === stream.hostTurnId);

/** Expires the unclaimed steers of the thread of a turn that ended (`withdrawSteersOfThread`). */
export const withdrawSteers = async (ctx: MutationCtx, stream: Stream, now: number): Promise<void> => {
    await withdrawSteersOfThread(ctx, stream.threadId as Id<"threads">, now);
};

/**
 * Answers still on their way when the turn ends. Delivered later they would allow a step of a turn that is over,
 * and an agent that is still running it (a lost cancel) would carry on with it.
 */
export const withdrawPermissionAnswers = async (ctx: MutationCtx, stream: Stream, now: number): Promise<void> => {
    await withdraw(
        ctx,
        stream.threadId as Id<"threads">,
        now,
        "The turn ended",
        (call) => call.toolName === "acp_permission_answer" && call.threadId === stream.threadId,
    );
};

/** Form answers still on their way when the turn ends: the question is over, and the person's words must not be delivered after it. */
export const withdrawQuestionAnswers = async (ctx: MutationCtx, stream: Stream, now: number): Promise<void> => {
    await withdraw(ctx, stream.threadId as Id<"threads">, now, "The turn ended", (call) => call.toolName === "acp_answer" && call.threadId === stream.threadId);
};

/**
 * A fork's `acp_start` the computer has not taken does not run once the chat is gone: a host that comes back finds nothing pending to
 * claim, so no agent session is forked for a chat that was deleted (a fork whose answer was lost, taken back after its start was queued).
 */
export const withdrawUnclaimedStart = async (ctx: MutationCtx, session: Pick<Doc<"acpSessions">, "deviceId" | "threadId">, now: number): Promise<void> => {
    const { page } = await ctx.db.deviceCalls.findMany({
        limit: 50,
        where: { deviceId: session.deviceId, status: "pending", threadId: session.threadId, toolName: "acp_start" },
    });

    for (const call of page) {
        // A start whose claim lapsed back to `pending` was taken once: the computer may still run it, and the fork's source stays held until
        // it lapses (`forkStartStillLive`), so it is left to its own deadline.
        if (call.claimedAt !== undefined) {
            continue;
        }

        await patchDeviceCall(ctx, call._id, { completedAt: now, error: "The chat was deleted", status: "expired", ...ACP_CLEARED });
    }
};

const CALL_STATUSES = ["pending", "claimed", "completed", "failed", "denied", "expired"] as const;

/**
 * The stop the reaper sent for a turn it timed out, taken back because the turn's computer is posting again. False when the computer already
 * took it (a claim, whatever came of it): it may have stopped the agent, so the turn is not continued. A stop nobody took is expired, so the
 * computer that wakes finds nothing to claim. The reaper made it after the stream's window ran out, which tells it from an older turn's.
 */
export const takeBackReaperCancel = async (ctx: MutationCtx, stream: Stream, now: number): Promise<boolean> => {
    const open: Call[] = [];

    for (const status of CALL_STATUSES) {
        const { page } = await ctx.db.deviceCalls.findMany({
            limit: 50,
            where: { status, threadId: stream.threadId as Id<"threads">, toolName: "acp_cancel" },
        });

        for (const call of page) {
            if (call.claimedAt !== undefined && call.createdAt >= stream.expiresAt) {
                return false;
            }

            if (status === "pending" && turnIdOf(call) === stream.hostTurnId) {
                open.push(call);
            }
        }
    }

    for (const call of open) {
        await patchDeviceCall(ctx, call._id, { completedAt: now, error: "The turn went on", status: "expired", ...ACP_CLEARED });
    }

    return true;
};
