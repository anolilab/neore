import { LunoraError } from "lunorash/server";

import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { leafRowOf } from "../../agent/agent-switch";
import { isTeamMember } from "../../auth/lib/team-helpers";
import { promptOriginOf } from "../../chat/lib/attached-text";
import { isDeviceInScope } from "../../devices/lib/scope";
import { isDeviceOnline } from "../../devices/lib/state";
import { checkRateLimit } from "../../lib/rate-limiter";
import { writableProject } from "../../projects/functions";
import { forkFallbackTaint, planForkFallback, settleForkFallback } from "./fork-fallback";
import { reopenDeviceOf, reopenDeviceUsable } from "./sessions";
import { awaitsSavedSession, markReattachFailed } from "./reattach";
import { taintOfHandedOver } from "./session-taint";
import { resumeStoppedSession, START_REFUSALS } from "./session-resume";
import type { TurnOrigin } from "./origin";
import { offerOf, webSessionId } from "./start";
import { leavesSavedSession } from "./start-model";
import { openHostSessionOrNone } from "./start-session";
import { WORKTREE_UNAVAILABLE_CODE } from "./worktree";
import { moveWorkCheckpoint } from "./work-checkpoint";

/** How long a message that comes after a start that ended over its model is taken for one a client sent again by itself: longer than its pause between tries. */
const MODEL_RETRY_PAUSE_MS = 15_000;

/** Sessions read to tell that none of a chat ever opened: more tries than that, and it is taken for one that did. */
const TRIES_READ = 50;

/**
 * Whether the chat is one that a prompt nobody typed began, and no agent ever opened in it: the start that made it was refused or failed, so this one makes it, and the
 * computer puts it in the mode in which the agent asks (`startsChat`).
 */
const isChatOfOrigin = async (ctx: MutationCtx, threadId: Id<"threads">): Promise<boolean> => {
    const { isDone, page } = await ctx.db.acpSessions.findMany({ limit: TRIES_READ, where: { threadId } });

    if (!isDone || page.some(({ openFailed }) => openFailed !== true)) {
        return false;
    }

    const first = await ctx.db.messages.findFirst({ orderBy: [{ _creationTime: "asc" }], where: { threadId } });

    return promptOriginOf(first?.message as Parameters<typeof promptOriginOf>[0]) !== undefined;
};

type Refusal = "busy" | "not_allowed" | "offline" | "outdated" | "rate_limited" | "session_ended" | "session_starting";

/**
 * Opens a new session, for the same agent, computer and folder, in a chat whose newest one ended with a mark that lets it go on (`sessions.ts#isReopenMarked`),
 * as a switch of agent does (`switch.ts#startOn`). A session its app stopped (`stoppedBy`) is told apart further down; the rest is of one that never opened: a
 * fork whose `acp_start` was refused or expired (it holds none of the source's conversation), or any other start that was refused, failed or lapsed.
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
 * A start that was to load the agent's saved session and ended before the agent was asked for it (`start-model.ts#leavesSavedSession`) says nothing of it: the next one is asked
 * to load it again, and the message waits for that as after a stop (`awaitingLoad`). A client sends a waiting message again by itself, so one that comes right
 * after such a failure is answered `busy`: it stays with the person, who reads why, and no agent is started over and over.
 *
 * Known gap: a reopened session whose own start fails ends marked `openFailed` too, so the chat can go on again; nothing limits how often.
 */
export const reopenEndedSession = async (
    ctx: MutationCtx,
    args: { origin: TurnOrigin | undefined; requestId: string; session: Doc<"acpSessions">; thread: Doc<"threads"> },
    now: number,
): Promise<{ outcome: Refusal } | { awaitingLoad?: boolean; session: Doc<"acpSessions"> | null }> => {
    const { origin, requestId, session, thread } = args;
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

    const keepsSaved = session.nativeSessionId !== undefined && leavesSavedSession(session) && (await awaitsSavedSession(ctx, thread._id));
    // How a start for something nobody typed ended does not hold back the person's own.
    const isOthersStart = session.startedForOrigin === true && origin === undefined;

    if (keepsSaved && !isOthersStart && now - session.updatedAt < MODEL_RETRY_PAUSE_MS) {
        return { outcome: "busy" };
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

    // A chat with no message yet has nothing to load or to hand over: it starts as one whose session never opened.
    const leaf = await leafRowOf(ctx, thread);

    if (leaf && session.stoppedBy !== undefined && session.awaitingForkResult !== true) {
        return await resumeStoppedSession(ctx, { device, leaf, offer, origin, session, stoppedBy: session.stoppedBy, thread }, now);
    }

    // Read only, and before the start is signed: the new session is warned about what the copied history carries as the old one now is, and the
    // computer marks it from this start, so a prompt typed there before any send is judged by it. The writes wait for the start to be accepted.
    const isFork = session.awaitingForkResult === true;
    const plan = isFork ? await planForkFallback(ctx, session) : null;
    let call: Awaited<ReturnType<typeof openHostSessionOrNone>>;

    try {
        call = await openHostSessionOrNone(
            ctx,
            {
                device,
                hostSessionId,
                origin: origin && { ...origin, ...((await isChatOfOrigin(ctx, thread._id)) && { startsChat: true as const }) },
                originPrompted: plan?.originPrompted === true,
                ...(keepsSaved && { nativeSessionId: session.nativeSessionId, resumed: session.resumed === true }),
                offer,
                // A start that was to load the agent's saved session and never did hands the conversation over instead. Any session that opened has an id of
                // the agent's own too: one stopped before its first message has nothing to hand over.
                taintedBy:
                    session.openFailed === true && session.nativeSessionId !== undefined && !keepsSaved
                        ? taintOfHandedOver(session)
                        : forkFallbackTaint(session, plan),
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
        return { outcome: START_REFUSALS[call.error] };
    }

    if (isFork) {
        await settleForkFallback(ctx, session, now, plan);
    } else {
        // A start that was to load the agent's saved session never did: the divider that asked hands the whole conversation over instead.
        if (session.nativeSessionId !== undefined && !keepsSaved) {
            await markReattachFailed(ctx, thread._id, "load_failed");
        }

        if (leaf) {
            await moveWorkCheckpoint(ctx, { from: session, leaf, thread });
        }
    }

    return { awaitingLoad: keepsSaved, session: await ctx.db.acpSessions.findFirst({ where: { deviceId: device._id, hostSessionId } }) };
};
