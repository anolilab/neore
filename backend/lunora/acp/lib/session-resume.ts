import { LunoraError } from "lunorash/server";

import type { Doc } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { HostStartRefused, switchForResume } from "../switch";
import { webSessionId } from "./start";
import { WORKTREE_UNAVAILABLE_CODE } from "./worktree";

type Device = Doc<"devices">;
type Offer = NonNullable<Device["acpOffers"]>[number];

export type ResumeOutcome = "busy" | "offline" | "outdated" | "session_ended" | "session_starting";

/** What a send answers when the computer refuses the start of the session it reopens: one that is outdated or offline is said to be so. */
export const START_REFUSALS = {
    busy: "busy",
    // A start names no context, so this cannot come back; an agent that cannot be reopened is an ended session.
    context_unsupported: "session_ended",
    ineligible: "session_ended",
    input_too_large: "session_ended",
    offline: "offline",
    outdated: "outdated",
} as const;

/**
 * The chat of a session that opened and was then stopped without a person's wish (`acpSessions.stoppedBy`) goes on in a new session
 * (`session-reopen.ts` has made the guards, and none of them wrote anything). It is the switch to the same agent, so it shares the switch's code
 * (`switch.ts#switchForResume`): the saved session of the agent is loaded when `nativePlanFor` allows it, else the conversation is handed over;
 * the taint, the work checkpoint and the thread's worktree go as they do for a switch.
 *
 * `null`: the chat has no message to hand over, so the caller starts it as any session that never opened. `awaitingLoad`: the new session was asked to
 * load the agent's saved one and has not said whether it did. A prompt taken before that answer would be saved ahead of the handoff a failed load needs
 * (`pendingHandoffOf` stops at the first prompt), so the send is answered `session_starting` and the person's message waits in the client's queue, as it
 * does while any session opens.
 *
 * A refused start takes the new row back and leaves the chat as it was, so the next message tries again.
 */
export const resumeStoppedSession = async (
    ctx: MutationCtx,
    args: { device: Device; offer: Offer; session: Doc<"acpSessions">; thread: Doc<"threads"> },
    now: number,
): Promise<{ awaitingLoad: boolean; session: Doc<"acpSessions"> | null } | { outcome: ResumeOutcome } | null> => {
    const { device, offer, session, thread } = args;
    const hostSessionId = await webSessionId(session.userId, `resume:${session._id}`, { kind: "switch", threadId: thread._id });

    // The same stopped session was resumed already: its successor is on its way.
    if (await ctx.db.acpSessions.findFirst({ where: { deviceId: device._id, hostSessionId } })) {
        return { outcome: "session_starting" };
    }

    try {
        const resumed = await switchForResume(ctx, { device, now, offer, session, thread });

        if (resumed === null) {
            return null;
        }

        return { awaitingLoad: resumed.native, session: await ctx.db.acpSessions.findFirst({ where: { deviceId: device._id, hostSessionId } }) };
    } catch (error) {
        // A start the computer cannot take throws after `openHostSession` wrote its row: the row goes and the chat stays as it was.
        if (error instanceof HostStartRefused) {
            const orphan = await ctx.db.acpSessions.findFirst({ where: { deviceId: device._id, hostSessionId } });

            if (orphan) {
                await ctx.db.delete("acpSessions", orphan._id);
            }

            return { outcome: START_REFUSALS[error.refusal] };
        }

        // A computer whose app was downgraded below the worktree protocol, for a thread that has had a worktree: refused before any row was written.
        if (error instanceof LunoraError && (error.data as { code?: string } | undefined)?.code === WORKTREE_UNAVAILABLE_CODE) {
            return { outcome: "outdated" };
        }

        // A conversation that cannot be handed to a computer (it holds what someone else wrote): the chat cannot go on.
        if (error instanceof LunoraError) {
            return { outcome: "session_ended" };
        }

        throw error;
    }
};
