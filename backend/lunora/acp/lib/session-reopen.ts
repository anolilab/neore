import { LunoraError } from "lunorash/server";

import type { Doc } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { leafRowOf } from "../../agent/agent-switch";
import { isTeamMember } from "../../auth/lib/team-helpers";
import { isDeviceInScope } from "../../devices/lib/scope";
import { isDeviceOnline } from "../../devices/lib/state";
import { checkRateLimit } from "../../lib/rate-limiter";
import { writableProject } from "../../projects/functions";
import { forkFallbackTaint, planForkFallback, settleForkFallback } from "./fork-fallback";
import { reopenDeviceOf, reopenDeviceUsable } from "./sessions";
import { markReattachFailed } from "./reattach";
import { resumeStoppedSession } from "./session-resume";
import { offerOf, webSessionId } from "./start";
import { openHostSession } from "./start-session";
import { WORKTREE_UNAVAILABLE_CODE } from "./worktree";
import { moveWorkCheckpoint } from "./work-checkpoint";

type Refusal = "busy" | "not_allowed" | "offline" | "outdated" | "rate_limited" | "session_ended" | "session_starting";

/**
 * A session that ended before its agent opened (`canReopenSession`): a fork whose `acp_start` was refused or expired (it holds none of the source's
 * conversation), or any start of the chat - an agent switch, a clear, a first start - that was refused, failed or lapsed (`calls.ts#endStartingSession`).
 * A message sent to it opens a new session for the same agent, computer and folder in the same chat, as a switch of agent does (`switch.ts#startOn`).
 *
 * What the new session carries, by what the failed row held:
 * - the taint it was signed with (`taintedBy`), so the new start and every prompt keep the warning the failed one had;
 * - for a fork, the copied history, with the first prompt, as for any fork that fell back (`settleForkFallback`: divider, handoff, taint);
 * - for a switch, the divider's handoff, which is on the chat's path and goes with the first `acp_send` (`pendingHandoffOf`); a saved session the failed
 *   start was to load is marked as not loaded first (`markReattachFailed`), so the divider hands over the whole conversation, not a catch-up;
 * - the work checkpoint a switch moved onto the failed row (`moveWorkCheckpoint`), and the notice of restored files (`openHostSession` reads it off the newest row).
 * The thread's own marks (`hasHandoff`, `capOrganizationId`) stay on the thread, and the capabilities and the agent's own session id come from the new
 * session's open. A chat whose very first session never opened has no history to hand over, so its new session starts with the prompt alone.
 *
 * Everything a start refuses on is judged first and writes nothing: the computer and the (agent, folder) pair it still offers, its project
 * scope, the project's writability, the team, a chat being deleted. The organization cap, the lock and the trash are the caller's, ahead of
 * this. A refusal of the call itself takes the new session row back, so the chat stays as it was and the next message tries again.
 * The old session is settled (a fork's fallback) only once the new one is queued, so a refused open never costs the chat its way back.
 *
 * A session that opened and was stopped without a person's wish (`stoppedBy`: the app stopped, or an unanswered Stop) goes on through the switch's own code
 * (`session-resume.ts`): the same guards, then a new session that loads the agent's saved one or takes the conversation over, in the thread's worktree, with the
 * taint of the stopped session. `awaitingLoad` in the answer: the new session was asked to load the saved one, so the message is not taken yet.
 *
 * Known gap: a reopened session whose own start fails ends marked `openFailed` too, so the chat can go on again; nothing limits how often.
 */
export const reopenUnopenedSession = async (
    ctx: MutationCtx,
    args: { requestId: string; session: Doc<"acpSessions">; thread: Doc<"threads"> },
    now: number,
): Promise<{ outcome: Refusal } | { awaitingLoad?: boolean; session: Doc<"acpSessions"> | null }> => {
    const { requestId, session, thread } = args;
    const { userId } = session;

    // From the primary, as a start reads them: the pairing and the scope decide the start, and a replica can show them as they were.
    const device = await reopenDeviceOf(ctx, session);

    const offer = offerOf(device, session.agentKey, session.folderId);

    // `reopenDeviceUsable` is the check `canReopenSession` makes, so a send the web was not offered is refused here as it is there.
    if (!device || !offer || !reopenDeviceUsable(session, device) || thread.deletingAt !== undefined) {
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

    const hostSessionId = await webSessionId(userId, requestId, { failedSessionId: String(session._id), kind: "reopen", threadId: thread._id });

    if (await ctx.db.acpSessions.findFirst({ where: { deviceId: device._id, hostSessionId } })) {
        return { outcome: "session_starting" };
    }

    // The start spends the budget every other way of starting an agent on a computer spends (`hosts/start`: a direct start, a switch, `/clear`), after every
    // refusal above, so a send that is refused for another reason costs none of it. The send's own limit was spent before.
    const startLimit = await checkRateLimit(ctx, "hosts/start:free", { key: userId });

    if (!startLimit.ok) {
        return { outcome: "rate_limited" };
    }

    if (session.stoppedBy !== undefined && session.awaitingForkResult !== true) {
        const resumed = await resumeStoppedSession(ctx, { device, offer, session, thread }, now);

        if (resumed !== null) {
            return resumed;
        }
    }

    // Read only, and before the start is signed: the new session is warned about what the copied history carries as the old one now is, and the
    // computer marks it from this start, so a prompt typed there before any send is judged by it. The writes wait for the start to be accepted.
    const isFork = session.awaitingForkResult === true;
    const plan = isFork ? await planForkFallback(ctx, session) : null;
    let call: Awaited<ReturnType<typeof openHostSession>>;

    try {
        call = await openHostSession(
            ctx,
            {
                device,
                hostSessionId,
                offer,
                taintedBy: forkFallbackTaint(session, plan),
                threadId: thread._id,
                userId,
            },
            now,
        );
    } catch (error) {
        // A computer whose app was downgraded below the worktree protocol, for a thread that has had a worktree: refused before any row was written,
        // as a computer that is outdated is, instead of a server error out of the send.
        if (error instanceof LunoraError && (error.data as { code?: string } | undefined)?.code === WORKTREE_UNAVAILABLE_CODE) {
            return { outcome: "outdated" };
        }

        throw error;
    }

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

    if (isFork) {
        await settleForkFallback(ctx, session, now, plan);
    } else {
        // A start that was to load the agent's saved session never did: the divider that asked hands the whole conversation over instead.
        if (session.openFailed === true && session.nativeSessionId !== undefined) {
            await markReattachFailed(ctx, thread._id, "load_failed");
        }

        const leaf = session.checkpoint === undefined ? null : await leafRowOf(ctx, thread);

        if (leaf) {
            await moveWorkCheckpoint(ctx, { from: session, leaf, thread });
        }
    }

    return { session: await ctx.db.acpSessions.findFirst({ where: { deviceId: device._id, hostSessionId } }) };
};
