/**
 * What a move of a chat into a worktree (`acp/move.ts`) and a handoff of its work to another computer (`acp/handoff.ts`) ask first: the same chat, the same
 * caller, the same open session on the person's own desktop app. One function, so neither can be let through where the other is refused.
 */
import { LunoraError } from "lunorash/server";

import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { loadEligibleThread } from "../../devices/internal";
import { isDeviceInScope, resolveThreadProject } from "../../devices/lib/scope";
import { isDeviceOnline, isHandoffCapable, isMoveCapable } from "../../devices/lib/state";
import { isThreadLocked } from "../../lib/thread-lock";
import { isWorkerThread } from "../../sub-agents/worker-thread";
import { hasForkReservation } from "./fork-reservation";
import { ownHostThread } from "./host-thread";
import { activeMove } from "./move-marker";
import type { MoveReason } from "./move-marker";
import { hasOpenThreadCall } from "./open-calls";
import { hostOrganizationOf, hostOrganizationRefusalCode } from "./organization-cap";
import { sessionOfThread } from "./sessions";
import { HOST_START_OUT_OF_SCOPE, isWebSessionId, offerOf } from "./start";
import { hasUndecidedFork } from "./undecided-fork";
import { liveHostStream } from "./waiting-requests";

export interface Caller {
    activeOrganization?: { id: string } | null;
    impersonatedBy?: string | null;
    userId: string;
}

type Judged =
    | { device: Doc<"devices">; organizationId: string | undefined; reason?: undefined; session: Doc<"acpSessions">; thread: Doc<"threads"> }
    | { reason: MoveReason };

/**
 * Everything a plan or an apply depends on, read in the one mutation that queues the call (a reason, or the rows). The cheap refusals come first. A
 * computer limited to some projects that this chat is outside of is refused with the same error a restore throws. A chat that already runs in a worktree
 * cannot move into one; its work goes to another computer like any other's.
 */
export const judgeCarry = async (ctx: MutationCtx, caller: Caller, threadId: Id<"threads">, kind: "acp_handoff" | "acp_move"): Promise<Judged> => {
    const { userId } = caller;
    const { now } = ctx;

    // The owner's own computer is theirs to ask for, not support's.
    if (caller.impersonatedBy) {
        throw new LunoraError("FORBIDDEN", "A chat cannot be moved while impersonating");
    }

    const thread = await ownHostThread(ctx, threadId, userId);

    if (!thread || thread.deletingAt !== undefined) {
        return { reason: "not_found" };
    }

    if (isThreadLocked(thread)) {
        return { reason: "locked" };
    }

    if (thread.status === "archived") {
        return { reason: "archived" };
    }

    if (thread.isTemporary === true) {
        return { reason: "temporary" };
    }

    // A worker's chat takes its messages from its lead, and a shared, public or group chat is not one a computer takes (the switch's rules).
    if ((await isWorkerThread(ctx, threadId)) || !(await loadEligibleThread(ctx, threadId, userId))) {
        return { reason: "unsupported" };
    }

    const session = await sessionOfThread(ctx, threadId);

    // An `offline` session (a chat restored from the trash) is not one the computer holds open.
    if (!session || session.status === "ended" || session.status === "starting" || session.status === "offline") {
        return { reason: "session_not_open" };
    }

    if (kind === "acp_move" && session.worktreeId !== undefined) {
        return { reason: "already_in_worktree" };
    }

    if (activeMove(session, now) !== undefined) {
        return { reason: "moving" };
    }

    // A chat started in the computer's own window: the computer does not find its session again by an id the backend signs.
    if (!isWebSessionId(session.hostSessionId)) {
        return { reason: "unsupported" };
    }

    // From the primary: the pairing decides whether the computer is still the caller's and is the desktop app itself.
    const device = await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: session.deviceId, userId } });

    if (!device?.encryptedSecret || device.revokedAt !== undefined || device.viaDeviceId !== undefined || device.transport !== undefined) {
        return { reason: "unsupported" };
    }

    if (!(kind === "acp_move" ? isMoveCapable(device) : isHandoffCapable(device))) {
        return { reason: "outdated" };
    }

    if (device.platform === "windows") {
        return { reason: "unsupported_platform" };
    }

    if (!isDeviceOnline(device, now)) {
        return { reason: "offline" };
    }

    if (offerOf(device, session.agentKey, session.folderId) === undefined) {
        return { reason: "unsupported" };
    }

    // A computer limited to some projects is not asked to write in a chat outside them, the rule a send, a switch and a restore follow.
    if (!isDeviceInScope(device, await resolveThreadProject(ctx, thread, userId, [device], { primary: true }))) {
        throw new LunoraError("BAD_REQUEST", "That computer is not allowed in this project. Change which projects it may be used in, in its settings.", {
            data: { code: HOST_START_OUT_OF_SCOPE },
        });
    }

    // The agent starts a session on the computer, so the organization that caps the chat must allow that, as for a switch.
    const organizationId = hostOrganizationOf(thread, caller.activeOrganization?.id);

    if ((await hostOrganizationRefusalCode(ctx, organizationId, userId)) !== null) {
        return { reason: "organization" };
    }

    if (session.status === "busy" || (await liveHostStream(ctx, threadId))) {
        return { reason: "turn_running" };
    }

    if (await hasOpenThreadCall(ctx, session.deviceId, threadId, ["acp_handoff", "acp_move"], now)) {
        return { reason: "moving" };
    }

    if (await hasOpenThreadCall(ctx, session.deviceId, threadId, ["acp_clone", "acp_commit", "acp_restore"], now)) {
        return { reason: "work_running" };
    }

    if ((await hasUndecidedFork(ctx, threadId)) || (await hasForkReservation(ctx, threadId))) {
        return { reason: "fork_running" };
    }

    return { device, organizationId, session, thread };
};

/** What a call the backend could not queue is told as. */
export const reasonOfCallError = (error: "busy" | "context_unsupported" | "ineligible" | "input_too_large" | "offline" | "outdated"): MoveReason => {
    switch (error) {
        case "context_unsupported":
        case "input_too_large": {
            return "failed";
        }
        case "ineligible": {
            return "unsupported";
        }
        default: {
            return error;
        }
    }
};
