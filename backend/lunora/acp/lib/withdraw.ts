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

const withdraw = async (ctx: MutationCtx, stream: Stream, now: number, reason: string, matches: (call: Call) => boolean): Promise<void> => {
    const session = await sessionOfThread(ctx, stream.threadId as Id<"threads">);

    if (!session) {
        return;
    }

    for (const status of ["pending", "claimed"] as const) {
        const { page } = await ctx.db.deviceCalls.findMany({ limit: 50, where: { deviceId: session.deviceId, status } });

        for (const call of page) {
            if (matches(call)) {
                await patchDeviceCall(ctx, call._id, { completedAt: now, error: reason, status: "expired", ...ACP_CLEARED });
            }
        }
    }
};

/** A prompt the computer has not acknowledged does not run after the person pressed Stop. */
export const withdrawSend = async (ctx: MutationCtx, stream: Stream, now: number): Promise<void> => {
    await withdraw(ctx, stream, now, "Stopped", (call) => call.toolName === "acp_send" && turnIdOf(call) === stream.hostTurnId);
};

/**
 * Answers still on their way when the turn ends. Delivered later they would allow a step of a turn that is over,
 * and an agent that is still running it (a lost cancel) would carry on with it.
 */
export const withdrawPermissionAnswers = async (ctx: MutationCtx, stream: Stream, now: number): Promise<void> => {
    await withdraw(ctx, stream, now, "The turn ended", (call) => call.toolName === "acp_permission_answer" && call.threadId === stream.threadId);
};

/** Form answers still on their way when the turn ends: the question is over, and the person's words must not be delivered after it. */
export const withdrawQuestionAnswers = async (ctx: MutationCtx, stream: Stream, now: number): Promise<void> => {
    await withdraw(ctx, stream, now, "The turn ended", (call) => call.toolName === "acp_answer" && call.threadId === stream.threadId);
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
