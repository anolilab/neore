import type { Doc } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { isTeamMember } from "../../auth/lib/team-helpers";
import { isDeviceInScope } from "../../devices/lib/scope";
import { isDeviceOnline } from "../../devices/lib/state";
import { patchRow } from "../../lib/patch";
import { writableProject } from "../../projects/functions";
import { settleForkFallback } from "./fork-fallback";
import { forkDeviceOf, forkDeviceUsable } from "./sessions";
import { offerOf, webSessionId } from "./start";
import { openHostSession } from "./start-session";

type Refusal = "busy" | "not_allowed" | "offline" | "outdated" | "session_ended" | "session_starting";

/**
 * A fork whose `acp_start` was refused or expired before its agent opened ended with its session still waiting on the agent's report
 * (`endStartingSession`): it holds none of the source's conversation, and its chat is as fresh as a fork that fell back. A message sent to
 * it opens a new, fresh session in the same chat, as a switch of agent does (`switch.ts#startOn`), and the copied history goes with the
 * first prompt as it does for any fork that fell back (`settleForkFallback`: divider, handoff, taint).
 *
 * Everything a start refuses on is judged first and writes nothing: the computer and the (agent, folder) pair it still offers, its project
 * scope, the project's writability, the team, a chat being deleted. The organization cap, the lock and the trash are the caller's, ahead of
 * this. A refusal of the call itself takes the new session row back, so the chat stays as it was and the next message tries again.
 * The old session is settled only once the new one is queued, so a refused open never costs the chat its way back.
 *
 * Known gap: a reopened session whose own start fails ends with no mark, so that chat is ended for good, as any chat whose agent closed.
 */
export const reopenFailedFork = async (
    ctx: MutationCtx,
    args: { requestId: string; session: Doc<"acpSessions">; thread: Doc<"threads"> },
    now: number,
): Promise<{ outcome: Refusal } | { session: Doc<"acpSessions"> | null }> => {
    const { requestId, session, thread } = args;
    const { userId } = session;

    // From the primary, as a start reads them: the pairing and the scope decide the start, and a replica can show them as they were.
    const device = await forkDeviceOf(ctx, session);

    const offer = offerOf(device, session.agentKey, session.folderId);

    // `forkDeviceUsable` is the check `canResumeFork` makes, so a send the web was not offered is refused here as it is there.
    if (!device || !offer || !forkDeviceUsable(session, device) || thread.deletingAt !== undefined) {
        return { outcome: "session_ended" };
    }

    if (thread.teamId && !(await isTeamMember(ctx, thread.teamId, userId))) {
        return { outcome: "not_allowed" };
    }

    const project = thread.projectId ? await writableProject(ctx, thread.projectId, userId, { primary: true }) : null;

    if ((thread.projectId && !project) || !isDeviceInScope(device, project?._id)) {
        return { outcome: "session_ended" };
    }

    if (!isDeviceOnline(device, now)) {
        return { outcome: "offline" };
    }

    const hostSessionId = await webSessionId(userId, requestId, { kind: "reopen", threadId: thread._id });

    if (await ctx.db.acpSessions.findFirst({ where: { deviceId: device._id, hostSessionId } })) {
        return { outcome: "session_starting" };
    }

    const call = await openHostSession(ctx, { device, hostSessionId, offer, taintedBy: session.taintedBy, threadId: thread._id, userId }, now);

    if ("error" in call) {
        // The refusal leaves the row `openHostSession` wrote: taken back, or the newest session would be one with no mark to reopen from.
        const opened = await ctx.db.acpSessions.findFirst({ where: { deviceId: device._id, hostSessionId } });

        if (opened) {
            await ctx.db.delete("acpSessions", opened._id);
        }

        const outcomes = {
            busy: "busy",
            // A start names no context, so this cannot come back; an agent that cannot be reopened is an ended session.
            context_unsupported: "session_ended",
            ineligible: "session_ended",
            input_too_large: "session_ended",
            offline: "offline",
            outdated: "outdated",
        } as const;

        return { outcome: outcomes[call.error] };
    }

    await settleForkFallback(ctx, session, now);

    // The new session is warned about as the old one now is: what the source carried, and the handoff the copied history gives it.
    const settled = await ctx.db.acpSessions.findFirst({ where: { _id: session._id } });
    const opened = await ctx.db.acpSessions.findFirst({ where: { deviceId: device._id, hostSessionId } });

    if (opened && settled?.taintedBy !== undefined) {
        await patchRow(ctx.db, "acpSessions", opened, { taintedBy: settled.taintedBy });

        // Read again: the first turn is signed with the row as it stands, taint included.
        return { session: await ctx.db.acpSessions.findFirst({ where: { _id: opened._id } }) };
    }

    return { session: opened };
};
