import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { createAcpCall, type AcpCallResult } from "../../devices/lib/acp-call";
import { isSteerReporting } from "../../devices/lib/state";
import { type DeviceTaintSource, mergeTaint } from "../../devices/lib/taint";
import { taintOfSession } from "./session-taint";
import { liveHostStream } from "./waiting-requests";

/**
 * Adds words to the turn that runs in a host thread (steering, `docs/agents/device-core.md`, "The steering arm"): the signed `acp_send` names the running turn
 * in `steer`, and nothing else is written. No message, no stream and no session state change: the words are the person's message only once the
 * computer says it applied them, and then they stand where the agent took them: as a `steer` event of the turn at protocol 16, otherwise as a quote in its text (`apps/desktop/src/acp/session.ts#steer`). A second stream would hide
 * the turn from every reader of `liveHostStream`.
 *
 * Refused when no turn runs (`turn_not_running`: the caller sends it as an ordinary message), so a steer never starts one.
 */
export const queueHostSteer = async (
    ctx: MutationCtx,
    args: {
        session: Doc<"acpSessions">;
        /** Untrusted content the text carries: signed into the call, as for any send. */
        taintedBy?: ReadonlyArray<DeviceTaintSource>;
        text: string;
        threadId: Id<"threads">;
        userId: string;
    },
    now: number,
): Promise<{ error: Extract<AcpCallResult, { error: string }>["error"] | "turn_not_running" } | { callId: string }> => {
    const { session, text, threadId, userId } = args;
    const running = await liveHostStream(ctx, threadId);

    // A turn of the session this computer holds: a stream of another session, or one the computer has not been told of, is not one to steer.
    if (!running?.hostTurnId || running.hostState === "accepted") {
        return { error: "turn_not_running" };
    }

    // Only a computer at the protocol that reads `report` is asked to report: an older one refuses the key, and one that is asked reports to a backend that knows how.
    const device = await ctx.db.devices.findFirst({ where: { _id: session.deviceId } });
    const report = device !== null && isSteerReporting(device);

    const call = await createAcpCall(
        ctx,
        {
            deviceId: session.deviceId,
            input: {
                sessionId: session.hostSessionId,
                steer: report ? { report: true, turnId: running.hostTurnId } : { turnId: running.hostTurnId },
                text,
                // The send's own id: it owns no turn, so no stream carries it, and the computer's receipt log keys it.
                turnId: crypto.randomUUID(),
            },
            kind: "acp_send",
            taintedBy: mergeTaint(taintOfSession(session, false), args.taintedBy),
            threadId,
            userId,
        },
        now,
    );

    return "error" in call ? { error: call.error } : { callId: call.callId };
};
