/**
 * Starting, stopping and answering a coding agent from the web or the phone (acp-agent-host.md §3, §4.4, §8 S4).
 *
 * Each of these is the OWNER's alone and only queues a signed command (`devices/lib/acp-call.ts`); the computer
 * decides whether to carry it out. Nothing here can approve a pair the user has not approved in the local window,
 * pick an "always" option, or answer from chat text: a start names a pair the signed manifest offered, an answer
 * names an option the agent itself offered, and both are checked again by Rust (`device-core/src/acp_call.rs`).
 */
import { taintOfSession } from "./lib/session-taint";
import { capabilityOf, isAvailable } from "@neore/ai/capabilities";
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { ActionCtx, MutationCtx } from "../_generated/server";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { agentSwitchOf } from "../agent/agent-switch-logic";
import { isOwnTurnRow } from "../agent/own-turn-shape";
import { approxRowBytes } from "../admin/shard-footprint-logic";
import type { ByteMeter } from "../agent/branch-rows";
import { FORK_READ_BYTES, pathTooLongError, resolveLeafRowBounded, walkPath } from "../agent/branch-rows";
import { forkEndByPaging } from "../agent/fork-end-paged";
import { settledMessageIdByPaging } from "../agent/settled-scan-paged";
import { refuseNotOwnSession } from "../auth/lib/caller-session";
import { LEFT_ORGANIZATION_MESSAGE } from "../auth/lib/organization-policy";
import { isTeamMember } from "../auth/lib/team-helpers";
import { insertThread, insertThreadRelationship, patchThread } from "../agent/table-writes";
import { stopHostTurn } from "./lib/finish";
import { claimFence, claimRow, prefixEnd, recordClaimResult, releaseClaim } from "../lib/claim-once";
import { getMaxMessage } from "../agent/messages";
import { discardNewThread } from "../chat/side-chat";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { authAction, authMutation, authQuery, rateLimit } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { createAcpCall, createAcpCancelCall } from "../devices/lib/acp-call";
import { isDeviceInScope } from "../devices/lib/scope";
import { ACP_CLAIM_WINDOW_MS, MAX_DEVICES_PER_USER } from "../devices/lib/constants";
import { countOpenCalls, isDeviceOnline, isDeviceOutdated, isStartModelCapable, type WorktreeRefusal, worktreeRefusalOf } from "../devices/lib/state";
import { FORK_CHILD_RECORD_EXPIRES_AT, FORK_CLAIM_TTL_MS, STEER_INTERRUPTED_REASON } from "./lib/constants";
import { claimKeyOf, FORK_CHILD_SCOPE, forkChildKey, forkClaimKey } from "./lib/fork-claim";
import { FORK_RESERVED_MESSAGE, hasForkReservation } from "./lib/fork-reservation";
import { activeMove, movingError } from "./lib/move-marker";
import { withdrawSteersOfThread } from "./lib/withdraw";
import { isThreadLocked, throwThreadLocked } from "../lib/thread-lock";
import { isHostRunThread, ownHostThread } from "./lib/host-thread";
import type { TurnOrigin } from "./lib/origin";
import { forkReplyStamp } from "./lib/fork-reply-stamp";
import { endStartingSession, REFUSAL_PREFIX } from "./lib/calls";
import { parseCloneRepo, fitsCloneUrlBytes } from "./lib/clone-repo";
import { hostOrganizationRefusal } from "./lib/organization-cap";
import { nativeIdFits } from "./lib/reattach";
import { cancelLimitContinue } from "./lib/limit-continue";
import { givenUpError, isGivenUpNow } from "./lib/retire-marker";
import { sessionOfThread } from "./lib/sessions";
import { projectRunnerOf, runnerStillOffered } from "./lib/project-runner";
import { worktreeOptionFor } from "./lib/worktree-option";
import { HOST_START_OUT_OF_SCOPE, hostStartError, offerOf, OUTDATED_NOTICE, startFailureMessage, startRefusalOf, webSessionId } from "./lib/start";
import { currentModelOf, reportedModels, type StartModel } from "./lib/start-model";
import { openHostSession } from "./lib/start-session";
import type { DeviceTaintSource } from "../devices/lib/taint";
import { vDeviceTaintSource } from "../devices/validators";
import { readableProject, writableProject } from "../projects/functions";
import { hostChannelRefusal } from "./lib/host-channel";
import { optionOf, requestOf } from "./lib/call-request";
import { hostRequestsNow, liveHostStream } from "./lib/waiting-requests";
import { fitsIdBytes, vPendingPermission } from "./validators";

/** A double tap, or a retry after a lost answer, within this is the same start. */
const START_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;
/** The sessions of one send that are read before another of its agents starts: more than its chats have by then, since they start together. */
const FAN_OUT_ROWS = 20;
/** The rows {@link forkEndsPath} walks back from the chat's newest message to the copy's last one. */
const FORK_TAIL_ROWS = 500;

/** The host session a queued call's input names, or undefined when the input names none. */
const inputSessionOf = (input: string): string | undefined => {
    try {
        const parsed: unknown = JSON.parse(input);

        return typeof parsed === "object" && parsed !== null && "sessionId" in parsed && typeof parsed.sessionId === "string" ? parsed.sessionId : undefined;
    } catch {
        return undefined;
    }
};

export interface StartHostSessionInput {
    agentKey: string;
    /** The organization that only caps an unfiled chat (`threads.capOrganizationId`): checked as the organization is, but the thread stays unfiled. Ignored when the thread is filed under one. */
    capOrganizationId?: string;
    clientId: string;
    /** Make the thread and take the claim, but queue no session: the caller does that once it has copied the history in (`forkHostThreadRun`). */
    deferOpen?: boolean;
    deviceId: Id<"devices">;
    /**
     * The start is one of several with the same task (`fan-out.ts`), all under this id: it runs in a worktree of its own or not at all, so it is refused where
     * the computer has said it has none for the folder.
     */
    fanOutId?: string;
    folderId: string;
    /** The chat this start forks (with `forkSessionId`): its claim and session id are its own, not an ordinary start's. */
    forkOfThreadId?: string;
    /** The agent's own session id to fork into the new thread's session (`forkHostThread`); no client names it. */
    forkSessionId?: string;
    /** The model the chat is started for, by the ids its agent reported on this computer; any other is refused (`lib/start-model.ts`). */
    model?: Pick<StartModel, "optionId" | "valueId">;
    /** A worktree of its own or no start at all, whatever the project's option says: the agent never opens in the shared folder. */
    onlyInWorktree?: boolean;
    /** The caller's verified active organization (`ctx.user.activeOrganization`), unset in the personal space. */
    organizationId?: string;
    /** An API key asks for the start (`lib/origin.ts`): signed as its own, and the chat is one the key made. */
    origin: TurnOrigin | undefined;
    /** The project the thread is filed under; the start then remembers its runner there (`lib/project-runner.ts`). */
    projectId?: Id<"projects">;
    /** What the session the new one forks was handed over (`acpSessions.taintedBy`): carried, so a fork never has less warning than its source. */
    taintedBy?: ReadonlyArray<DeviceTaintSource>;
    /** The team a forked chat belongs to (`threads.teamId`), carried from its source as a switch and a side chat do; no client names it. */
    teamId?: string;
    /** What the chat is called, in place of the agent and the folder. */
    title?: string;
    /**
     * Run the new thread in a worktree of its own. Unset, the project's option decides (`lib/worktree-option.ts`, read here for the caller); `true`
     * asks for one whatever it says and `false` asks for none (a start that must work on a branch already checked out in the folder, like the
     * pull-request guide's). It is not an argument of any public procedure, so a client never asks for one: it only turns the project's option on.
     * A fork asks only through its source (`openHostFork`). A computer that cannot make a worktree refuses the start and nothing is written.
     */
    worktree?: boolean;
}

/**
 * What a start whose claim was already taken answers: the session the first try made, so a lost answer is found again.
 * `requested` is the project the first try was for, as the claim read once by the caller recorded it (a claim from before that
 * was recorded has none: those starts took no project). A retry naming another project is not the same start, so it is refused
 * rather than handed the first try's thread, whichever computer it names: the session is looked up on that computer only.
 */
const answerRetry = async (
    ctx: MutationCtx,
    deviceId: Id<"devices">,
    hostSessionId: string,
    requested: string,
    projectId: string,
): Promise<{ started: boolean; threadId?: string }> => {
    if (requested !== projectId) {
        throw new LunoraError("BAD_REQUEST", "That start was made for another project. Start it again from the project it was made in.");
    }

    const first = await ctx.db.acpSessions.findFirst({ where: { deviceId, hostSessionId } });

    return { started: false, ...(first && { threadId: first.threadId as string }) };
};

/** The most agents one send starts: what the split view shows side by side, and what one computer carries. The owner's choice. */
const MAX_FAN_OUT = 3;

const WORKTREE_REFUSALS: Readonly<Record<WorktreeRefusal, string>> = {
    outdated: OUTDATED_NOTICE,
    unsupported: "Several agents can only be started on a computer with the Neore desktop app, not on a server.",
    worktrees_off: "Worktrees are off for that folder. Turn them on in the desktop app first.",
};

/** Refuses a start that is one of several where it could have no worktree of its own, past their number, or in another folder than the others. Nothing is written. */
const refuseFanOut = async (ctx: MutationCtx, args: { device: Doc<"devices">; fanOutId: string; folderId: string; userId: string }): Promise<void> => {
    const { device, fanOutId, folderId, userId } = args;
    const refusal = worktreeRefusalOf(device, folderId);

    if (refusal !== undefined) {
        throw hostStartError(refusal, WORKTREE_REFUSALS[refusal]);
    }

    const { page } = await ctx.db.acpSessions.findMany({ limit: FAN_OUT_ROWS, where: { fanOutId, userId } });

    if (new Set(page.map((session) => session.threadId)).size >= MAX_FAN_OUT || page.length >= FAN_OUT_ROWS) {
        throw hostStartError("fan_out_full", `At most ${String(MAX_FAN_OUT)} agents can be started with one message.`);
    }

    if (page.some((session) => session.deviceId !== device._id || session.folderId !== folderId)) {
        throw hostStartError("failed", "The agents of one message are started in one folder.");
    }
};

/** The chosen model as the agent itself last reported it on this computer, name included. Refused when it is not one of those, or the app is too old to start on it. */
const offeredModel = async (
    ctx: MutationCtx,
    args: { agentKey: string; device: Doc<"devices">; model: Pick<StartModel, "optionId" | "valueId">; userId: string },
): Promise<StartModel> => {
    const { agentKey, device, model, userId } = args;

    if (!isStartModelCapable(device)) {
        throw hostStartError("outdated", OUTDATED_NOTICE);
    }

    const reported = await reportedModels(ctx, { agentKey, deviceId: device._id, userId });
    const choice = reported?.optionId === model.optionId ? reported.models.find(({ value }) => value === model.valueId) : undefined;

    if (choice === undefined) {
        throw hostStartError("model_unknown", "That agent does not offer this model on that computer any more. Choose another one.");
    }

    return { name: choice.name, optionId: model.optionId, valueId: choice.value };
};

/** The body of {@link startHostSession}, callable from another mutation that starts an agent for its own purpose. */
export const startHostSessionFor = async (
    ctx: MutationCtx,
    userId: string,
    args: StartHostSessionInput,
): Promise<{ claimedAt?: number; started: boolean; threadId?: string }> => {
    // From the primary: the device's pairing and project scope decide the start, and a replica can still show them as they were.
    const device = await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: args.deviceId, userId } });
    const offer = offerOf(device, args.agentKey, args.folderId);

    if (!device?.encryptedSecret || !offer) {
        throw hostStartError("not_approved", "That agent is not approved for that folder on this computer. Approve it in the desktop app first.");
    }

    // The session id comes from the client id, so a retry finds the first try's session whatever it became since.
    // A fork has a claim and a session id of its own, keyed by the chat it forks, so one operation never replays the other.
    const claimScope = args.forkOfThreadId === undefined ? "host-start" : "host-fork";
    const hostSessionId = await webSessionId(
        userId,
        args.clientId,
        args.forkOfThreadId === undefined ? { kind: "start" } : { kind: "fork", threadId: args.forkOfThreadId },
    );
    const startKey = args.forkOfThreadId === undefined ? `${userId}:${args.clientId}` : `${userId}:${args.forkOfThreadId}:${args.clientId}`;
    // Checked before the claim: a project the caller may not file into refuses the start and gives nothing up. From the primary:
    // the project's organization decides whose cap holds the start, and a replica can still show the one it just moved out of.
    const project = args.projectId ? await writableProject(ctx, args.projectId, userId, { primary: true }) : null;
    // The first try's claim, read once: a retry is judged by what this one read recorded, so a claim lapsing between two reads
    // cannot make the same start look like another.
    const firstTry = await claimRow(ctx, claimScope, startKey);
    // A computer limited to some projects starts threads only in those, the rule a switch and its tools follow (`devices/lib/scope.ts`):
    // a thread with no project is in none of them.
    let refusal: LunoraError | null = null;

    if (args.projectId && !project) {
        refusal = new LunoraError("FORBIDDEN", "Project not found or access denied");
    } else if (!isDeviceInScope(device, project?._id)) {
        refusal = new LunoraError(
            "BAD_REQUEST",
            project
                ? "That computer is not allowed in this project. Change which projects it may be used in, in its settings."
                : "That computer may only be used in some projects. Start the agent from one of them, or change this in its settings.",
            { data: { code: HOST_START_OUT_OF_SCOPE } },
        );
    }

    if (refusal) {
        // A retry of a start that went through, its project deleted or closed to the computer since: the first try's thread is still the answer.
        if (firstTry) {
            return await answerRetry(ctx, device._id, hostSessionId, firstTry.result ?? "", args.projectId ?? "");
        }

        throw refusal;
    }

    if (!isDeviceOnline(device, ctx.now)) {
        throw hostStartError("offline", "That computer is not online.");
    }

    if (firstTry) {
        return await answerRetry(ctx, device._id, hostSessionId, firstTry.result ?? "", project?._id ?? "");
    }

    if (args.fanOutId !== undefined) {
        await refuseFanOut(ctx, { device, fanOutId: args.fanOutId, folderId: offer.folderId, userId });
    }

    const model = args.model === undefined ? undefined : await offeredModel(ctx, { agentKey: offer.agentKey, device, model: args.model, userId });

    // No live claim was read above, and none can be taken in between: this transaction is the only writer of it.
    const claimedAt = await claimFence(ctx, claimScope, startKey, { ttlMs: args.deferOpen === true ? FORK_CLAIM_TTL_MS : START_CLAIM_TTL_MS, userId });

    if (claimedAt === null) {
        throw new LunoraError("CONFLICT", "That start is already being made.");
    }

    // The project this start is for is kept on its claim, so a retry is judged by it and not by where the thread is filed now.
    await recordClaimResult(ctx, claimScope, startKey, claimedAt, project?._id ?? "");

    // A project of an organization files its thread under that organization, whatever space the start came from, so the
    // organization's cap holds the thread. Otherwise the thread is filed under the caller's organization: a project moved
    // out of one keeps `organizationId: ""`, which is no organization.
    const organizationId = project?.organizationId || args.organizationId;
    // A chat that is not filed under an organization keeps only the cap of the one it was capped by, so it stays out of that organization's list.
    const capOrganizationId = organizationId ? undefined : args.capOrganizationId;

    // After the claim, so a retry of a start that went through still finds its session. Throwing gives the claim back.
    const refused = await hostOrganizationRefusal(ctx, organizationId || capOrganizationId, userId);

    if (refused) {
        throw hostStartError(refused === LEFT_ORGANIZATION_MESSAGE ? "left_organization" : "not_allowed", refused, "FORBIDDEN");
    }

    // Filed under the organization it was started in, as a chat is: its cap holds the thread whatever space it is used from.
    const threadId = await insertThread(ctx.db, {
        createdBy: userId,
        mode: "text",
        model: offer.agentKey,
        ...(project && { projectId: project._id }),
        ...(organizationId && { organizationId }),
        ...(capOrganizationId && { capOrganizationId }),
        ...(args.teamId && { teamId: args.teamId }),
        runner: "host",
        status: "active",
        tags: ["chat", "host"],
        // With its model the title is told from the default one, so no local model's title replaces it (`chat/local-titles.ts`): the chats of one send have one
        // prompt, and would all be called the same.
        title: (args.title ?? `${offer.agentLabel}${model === undefined ? "" : ` (${model.name})`} · ${offer.folderLabel}`).slice(0, MAX_LENGTH.short),
        updatedAt: ctx.now,
        userId,
    });

    // A fork opens its session later: the history is copied into the new chat first, so an early turn finds the copied prompts in place.
    // The claim's own time comes back with it: only the attempt that took the claim may give it back (`releaseHostForkClaim`).
    if (args.deferOpen === true) {
        return { claimedAt, started: true, threadId: threadId as string };
    }

    // The project's option, for the caller, when the caller did not say. (A fork returned above, and asks through its source chat.)
    const inOwnWorktree =
        args.fanOutId !== undefined || args.onlyInWorktree === true || (args.worktree ?? (project !== null && (await worktreeOptionFor(ctx, project, userId))));
    const call = await openHostSession(
        ctx,
        {
            device,
            ...(args.fanOutId !== undefined && { fanOutId: args.fanOutId }),
            ...(args.forkSessionId !== undefined && { forkSessionId: args.forkSessionId }),
            hostSessionId,
            origin: args.origin && { ...args.origin, startsChat: true },
            // A chat that begins is handed nothing.
            originPrompted: false,
            ...(model !== undefined && { model }),
            offer,
            ...(args.onlyInWorktree === true && { onlyInWorktree: true }),
            ...(args.taintedBy !== undefined && { taintedBy: args.taintedBy }),
            threadId,
            userId,
            ...(inOwnWorktree && { worktree: {} }),
        },
        ctx.now,
    );

    if ("error" in call) {
        // Throwing rolls the thread and the session back with the claim.
        throw hostStartError(startRefusalOf(call.error), startFailureMessage(call.error));
    }

    // The project's default is recorded when the agent opens (`acp/ingest.ts`), not here: a start the computer refuses leaves it.
    return { started: true, threadId: threadId as string };
};

/**
 * Starts a coding agent on one of the caller's computers, for a pair the user approved there. Makes the thread and
 * its session now (`starting`) and queues `acp_start`; the session is `idle` once the computer's agent has opened it.
 * A double tap starts one session (`host-start`, claim-once).
 */
export const startHostSession = authMutation
    .use(rateLimit("hosts/start"))
    .input({
        agentKey: v.string().max(128),
        clientId: v.string().max(MAX_LENGTH.id),
        deviceId: v.id("devices"),
        folderId: v.string().max(128),
        projectId: v.optional(v.id("projects")),
    })
    .output(v.object({ started: v.boolean(), threadId: v.optional(v.string()) }))
    .mutation(async ({ args, ctx }) => {
        const result = await startHostSessionFor(ctx, ctx.user.userId, { ...args, organizationId: ctx.user.activeOrganization?.id, origin: undefined });

        ctx.log.event("acp.start_host_session", { started: result.started });

        return result;
    });

/** What a begun fork answers: the new chat, the marks its copied history carries, and what opening its session needs (absent for a retry). */
const vBegunFork = v.object({
    hasContextReset: v.optional(v.boolean()),
    hasHandoff: v.optional(v.boolean()),
    open: v.optional(
        v.object({
            agentKey: v.string(),
            /** When the claim of this attempt was taken: the fork's session is queued, and the claim given back, only while it still is the key's claim. */
            claimedAt: v.number(),
            deviceId: v.id("devices"),
            folderId: v.string(),
            forkSessionId: v.string(),
            /**
             * The source chat's content revision when the fork began (`threads.messageContentRevision`, moved by every in-place rewrite of any message): the
             * session is queued only while it is unchanged, so no EARLIER copied message was rewritten between two copy batches.
             */
            sourceContentRevision: v.number(),
            /**
             * The source chat's edit count when the fork began (`threads.summaryEpoch`, moved by every in-place edit of a reply, whichever one on the
             * path): the session is queued only while it is unchanged, so no copied reply was edited after the agent's session took its own copy.
             */
            sourceEditEpoch: v.number(),
            /** The branch the source chat was on when the fork began (its active leaf, unset for a chat that never branched): the session is queued only while it still is. */
            sourceLeafId: v.optional(v.string()),
            /** The newest message of the source chat when the fork began: the session is queued only while it still is, so the agent's session holds nothing the copy does not. */
            sourceNewestMessageId: v.optional(v.string()),
            /** The source chat's session the fork was made from: the one it must still be when the fork's session is queued. */
            sourceSessionId: v.id("acpSessions"),
            taintedBy: v.optional(v.array(vDeviceTaintSource)),
        }),
    ),
    /** Whether the source chat has any message at all: with no settled one to copy up to, that tells a long or still-replying chat from an empty one. */
    sourceHasMessages: v.optional(v.boolean()),
    started: v.boolean(),
    threadId: v.optional(v.string()),
});

/** Names `childId` as the new chat of the attempt that took the claim `claimedAt`. */
const recordForkChild = async (ctx: MutationCtx, claimKey: string, claimedAt: number, childId: string, userId: string): Promise<void> => {
    await ctx.db.insert("idempotencyClaims", {
        claimedAt,
        expiresAt: FORK_CHILD_RECORD_EXPIRES_AT,
        key: forkChildKey(claimKey, claimedAt),
        result: childId,
        scope: FORK_CHILD_SCOPE,
        userId,
    });
};

const FORK_CHANGED_MESSAGE = "This chat changed while it was being forked. Fork it again once its reply has finished.";

export const beginHostFork = internalMutation
    .input({ clientId: v.string().max(MAX_LENGTH.id), threadId: v.id("threads"), userId: v.string() })
    .output(vBegunFork)
    .mutation(async ({ args, ctx }) => {
        const { userId } = args;
        const thread = await ctx.db.threads.findFirst({ consistency: "primary", where: { _id: args.threadId, userId } });

        // A retry is answered from the fork's own record, before the source is judged at all: a response lost on its way back is retried
        // after the source was deleted or locked, and what the first try made is still the answer. The key holds the caller's own id, the
        // click's id and the source's id, so another user's chat names no fork here. The source's newest session may also have switched
        // agent or computer since. The fork's session row is written last, once the copied history and its marks are in place
        // (`openHostFork`), so a row is a finished fork and nothing else is.
        const hostSessionId = await webSessionId(userId, args.clientId, { kind: "fork", threadId: String(args.threadId) });
        const { page: devices } = await ctx.db.devices.findMany({ limit: MAX_DEVICES_PER_USER, where: { userId } });

        for (const device of devices) {
            // From the primary, as the claim below is: a replica can lag the transaction that opened the fork, and a retry would then
            // read the click as not yet forked.
            const first = await ctx.db.acpSessions.findFirst({ consistency: "primary", where: { deviceId: device._id, hostSessionId } });

            if (first) {
                const made = await ctx.db.threads.findFirst({ consistency: "primary", where: { _id: first.threadId, userId } });

                // The chat the fork made is gone: its id would open a deleted chat, so this click is not that fork any more.
                if (!made || made.deleted === true || made.deletingAt !== undefined) {
                    throw new LunoraError("NOT_FOUND", "That fork was removed. Fork again.");
                }

                // A fork whose start lapsed before its agent opened (the session ended still waiting on its fork report) is a fork all the same:
                // the next message sent to its chat opens a fresh session in it (`reopenEndedSession`), so a retry of the click finds it as any other.
                return { started: false, threadId: first.threadId as string };
            }
        }

        // A chat that is not the caller's answers as one that does not exist.
        if (!thread || thread.deleted === true || !isHostRunThread(thread)) {
            throw new LunoraError("NOT_FOUND", "Chat not found");
        }

        if (isThreadLocked(thread)) {
            throw new LunoraError("FORBIDDEN", "Unlock this chat to fork it.");
        }

        // The key is held and there is no session yet: the first try is between its halves (the copy), or was cut off and its claim has not lapsed.
        // Said as a refusal to try again, never as an answer with no chat; checked before anything that can change between tries.
        if ((await claimRow(ctx, "host-fork", forkClaimKey(userId, String(thread._id), args.clientId))) !== null) {
            throw new LunoraError("CONFLICT", "This fork is still being made. Try again in a moment.");
        }

        const session = await sessionOfThread(ctx, thread._id);
        const nativeId = session?.nativeSessionId;

        // The branch a fork starts from is being committed to.
        if (isGivenUpNow(session, ctx.now)) {
            throw givenUpError();
        }

        // A chat that is being moved into its own worktree is forked once the move has ended: the agent's session it would copy is about to end.
        if (activeMove(session, ctx.now) !== undefined) {
            throw movingError();
        }

        if (!session || session.userId !== userId || nativeId === undefined || !nativeIdFits(nativeId)) {
            throw new LunoraError("BAD_REQUEST", "This chat has no saved agent session to fork yet. Send a message first.");
        }

        if (!isAvailable(capabilityOf(session.capabilities, "sessions.fork"))) {
            throw new LunoraError("BAD_REQUEST", "This agent cannot fork a session.");
        }

        // A reply still being written is in the agent's session and not in the copy (which stops at the last settled message): forking now
        // would hand the new chat a session that has seen more than its chat shows.
        if ((await liveHostStream(ctx, thread._id)) !== null) {
            throw new LunoraError("CONFLICT", "This chat is still replying. Fork it once the reply has finished.");
        }

        // A prompt typed on the computer was answered "no fork pending" and has not reached the agent yet: forking now would copy a session
        // that is about to take a turn the copy lacks. Checked again where the fork's session is queued (`openHostFork`), which decides.
        if (await hasForkReservation(ctx, thread._id)) {
            throw new LunoraError("CONFLICT", FORK_RESERVED_MESSAGE);
        }

        // A team's chat forks into that team, so the owner must still be on it: one who left keeps the chat but starts no team-tagged copy.
        if (thread.teamId && !(await isTeamMember(ctx, thread.teamId, userId))) {
            throw new LunoraError("FORBIDDEN", "You are no longer a member of this chat's team.");
        }

        // The new chat is the source chat's own, not the caller's active space: filed under the organization it is in, or only capped by the
        // one that caps it (an unfiled chat stays unfiled), so that organization's membership and host-agent cap are checked as for any start
        // there (`startHostSessionFor`), and a chat of a space the caller has left, or whose cap no longer allows an agent on a computer, is
        // refused rather than forked into another.
        const { capOrganizationId, organizationId } = thread;
        const taintedBy = taintOfSession(session);
        const result = await startHostSessionFor(ctx, userId, {
            agentKey: session.agentKey,
            clientId: args.clientId,
            // Keyed by the source chat too (and a claim of their own): the id is the caller's per click, and one reused for another chat, or
            // for an ordinary start, is another operation, not a replay.
            deferOpen: true,
            deviceId: session.deviceId,
            folderId: session.folderId,
            forkOfThreadId: String(thread._id),
            forkSessionId: nativeId,
            origin: undefined,
            ...(organizationId && { organizationId }),
            ...(!organizationId && capOrganizationId && { capOrganizationId }),
            ...(thread.projectId && { projectId: thread.projectId }),
            // A team's chat forks into the same team, as a side chat and a switch keep the parent's.
            ...(thread.teamId && { teamId: thread.teamId }),
            // Whatever the source session was handed over stays warned about: the fork carries the whole of its context.
            ...(taintedBy.length > 0 && { taintedBy }),
        });

        // Once, by the start that made the thread: a retry of it finds the link already there.
        if (result.started && result.threadId !== undefined) {
            // The chat is named on a record of this attempt before anything can stop the action: if it stops before the session is queued, the
            // claim lapses and the chat has no owner left, which a later fork of this chat or the sweep finds from here (`reapAbandonedHostFork`).
            if (result.claimedAt !== undefined) {
                await recordForkChild(ctx, forkClaimKey(userId, String(thread._id), args.clientId), result.claimedAt, result.threadId, userId);
            }

            await insertThreadRelationship(ctx.db, {
                branchType: "branch",
                createdAt: ctx.now,
                parentThreadId: thread._id,
                threadId: result.threadId as Id<"threads">,
                userId,
            });

            // The source's worker-dispatch policy (allowed sources and hourly cap) governs the fork's worker requests too, as a side chat's
            // parent's does (`chat/side-chat.ts#copyWorkerPolicy`); it is not a thread-creation field, so it is set here.
            if (thread.workerPolicy) {
                await patchThread(ctx.db, result.threadId as Id<"threads">, { workerPolicy: thread.workerPolicy });
            }
        }

        const newest = await getMaxMessage(ctx, thread._id);

        // What the copied history carries with it (`/clear`, a handed-over conversation), marked on the new chat after the copy as a side chat does.
        return {
            started: result.started,
            ...(result.threadId !== undefined && { threadId: result.threadId }),
            ...(thread.hasContextReset === true && { hasContextReset: true }),
            ...(thread.hasHandoff === true && { hasHandoff: true }),
            ...(newest !== null && newest !== undefined && { sourceHasMessages: true }),
            ...(result.started &&
                result.claimedAt !== undefined && {
                    open: {
                        agentKey: session.agentKey,
                        claimedAt: result.claimedAt,
                        deviceId: session.deviceId,
                        folderId: session.folderId,
                        forkSessionId: nativeId,
                        sourceContentRevision: thread.messageContentRevision ?? 0,
                        sourceEditEpoch: thread.summaryEpoch ?? 0,
                        ...(thread.activeLeafMessageId !== undefined && { sourceLeafId: thread.activeLeafMessageId as string }),
                        ...(newest !== null && newest !== undefined && { sourceNewestMessageId: newest._id as string }),
                        sourceSessionId: session._id,
                        ...(taintedBy.length > 0 && { taintedBy }),
                    },
                }),
        };
    });

/**
 * The second half of a fork: queues the new chat's session, once its history is in place. The computer and the (agent, folder) pair are
 * checked again, as for any start, and a session that cannot be queued throws so the caller takes the new chat back.
 */
export const openHostFork = internalMutation
    .input({
        agentKey: v.string(),
        claimedAt: v.number(),
        clientId: v.string().max(MAX_LENGTH.id),
        /** The last settled message the copy ended at and what it said when the copy began (`forkReplyStamp`): an edit in place since is a different reply. */
        copiedEndId: v.optional(v.id("messages")),
        copiedEndStamp: v.optional(v.string()),
        deviceId: v.id("devices"),
        folderId: v.string(),
        forkOfThreadId: v.id("threads"),
        forkSessionId: v.string(),
        sourceContentRevision: v.number(),
        sourceEditEpoch: v.number(),
        sourceLeafId: v.optional(v.string()),
        sourceNewestMessageId: v.optional(v.string()),
        sourceSessionId: v.id("acpSessions"),
        taintedBy: v.optional(v.array(vDeviceTaintSource)),
        threadId: v.id("threads"),
        userId: v.string(),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const { userId } = args;
        const thread = await ctx.db.threads.findFirst({ consistency: "primary", where: { _id: args.threadId, userId } });
        const device = await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: args.deviceId, userId } });
        const offer = offerOf(device, args.agentKey, args.folderId);

        // A chat being deleted had its session ended by the deletion: it is not given a new one.
        if (!thread || thread.deleted === true || thread.deletingAt !== undefined || !isHostRunThread(thread) || !device?.encryptedSecret || !offer) {
            throw new LunoraError("BAD_REQUEST", "That agent is not approved for that folder on this computer. Approve it in the desktop app first.");
        }

        // The new chat is visible while its history is copied, so it can be locked meanwhile: a locked chat starts no agent, as `sendToHost` refuses one.
        if (isThreadLocked(thread)) {
            throw new LunoraError("FORBIDDEN", "Unlock this chat to start an agent in it.");
        }

        // The history was copied since the fork began, and the source, the caller's membership and the project may have changed meanwhile:
        // everything a start refuses on is read again here, before anything is queued (the caller takes the new chat back on a refusal).
        // A source that was locked or trashed after the copy is no source any more, whether or not there was anything to copy.
        const source = await ctx.db.threads.findFirst({ consistency: "primary", where: { _id: args.forkOfThreadId, userId } });

        if (!source || source.deleted === true || source.deletingAt !== undefined) {
            throw new LunoraError("NOT_FOUND", "Chat not found");
        }

        if (isThreadLocked(source)) {
            throw new LunoraError("FORBIDDEN", "Unlock this chat to fork it.");
        }

        // The agent session this fork continues must still be the source chat's own: a switch of agent (or a new session) while the history was
        // copied would leave the new chat holding messages the session it continues has never seen.
        const current = await sessionOfThread(ctx, source._id);

        // The same agent, on the same computer and folder, still able to fork: a switch back and forth, or a report that it no longer forks,
        // leaves a session that is not the one the fork was made from.
        if (
            current?._id !== args.sourceSessionId ||
            current.nativeSessionId !== args.forkSessionId ||
            current.agentKey !== args.agentKey ||
            current.deviceId !== args.deviceId ||
            current.folderId !== args.folderId ||
            !isAvailable(capabilityOf(current.capabilities, "sessions.fork"))
        ) {
            throw new LunoraError("CONFLICT", "This chat's agent changed while it was being forked. Fork it again.");
        }

        // A move began while the history was copied: the same refusal as at the start, judged again where the fork's session is queued.
        if (activeMove(current, ctx.now) !== undefined) {
            throw movingError();
        }

        // The agent forks its session when the computer takes the start, later than the copy: a turn that began or was written since the fork
        // began is in that session and not in the copied chat, so the fork is refused rather than made with a history that disagrees.
        // A switch to another branch of the source during the copy leaves the agent's session on one branch and the copied chat on the other.
        if ((source.activeLeafMessageId as string | undefined) !== args.sourceLeafId) {
            throw new LunoraError("CONFLICT", "This chat switched branch while it was being forked. Fork it again.");
        }

        const newestNow = await getMaxMessage(ctx, source._id);

        if ((await liveHostStream(ctx, source._id)) !== null || (newestNow?._id as string | undefined) !== args.sourceNewestMessageId) {
            throw new LunoraError("CONFLICT", FORK_CHANGED_MESSAGE);
        }

        // A reply edited in place keeps its id, so the checks above cannot see it: the agent's session holds the reply as it was, and the copy
        // may show the edited one (or the other way round). Any reply of the path moves the edit count (`editAssistantReply`); the digest of the
        // last settled message backs it for a writer that edits a row without moving it (`updateMessage`).
        if ((source.summaryEpoch ?? 0) !== args.sourceEditEpoch) {
            throw new LunoraError("CONFLICT", FORK_CHANGED_MESSAGE);
        }

        // Any message rewritten in place since the fork began, the earlier ones of a copy made in several batches included.
        if ((source.messageContentRevision ?? 0) !== args.sourceContentRevision) {
            throw new LunoraError("CONFLICT", FORK_CHANGED_MESSAGE);
        }

        if (args.copiedEndId !== undefined && (await forkReplyStamp(ctx, source._id, args.copiedEndId)) !== args.copiedEndStamp) {
            throw new LunoraError("CONFLICT", FORK_CHANGED_MESSAGE);
        }

        // The same transaction that queues the fork's session: a reservation taken since the fork began (`checkForkHold`) is seen here, and one
        // taken after this commits finds the fork pending instead.
        if (await hasForkReservation(ctx, source._id)) {
            throw new LunoraError("CONFLICT", FORK_RESERVED_MESSAGE);
        }

        // Only the attempt that took the claim queues the session: one that ran past its claim's lapse, or whose key a retry took since, is not
        // the fork of this click any more.
        const heldClaim = await claimRow(ctx, "host-fork", forkClaimKey(userId, String(args.forkOfThreadId), args.clientId));

        if (heldClaim?.claimedAt !== args.claimedAt) {
            throw new LunoraError("CONFLICT", "This fork took too long and was given up. Fork it again.");
        }

        // The session row written below makes the chat a finished fork: the record that marks it as one to take back goes in the same transaction.
        await releaseClaim(
            ctx,
            FORK_CHILD_SCOPE,
            forkChildKey(forkClaimKey(userId, String(args.forkOfThreadId), args.clientId), args.claimedAt),
            args.claimedAt,
        );

        // The new chat was filed under the source's project when the fork began: a source moved to another project meanwhile would otherwise be
        // forked under the old project's writability and computer scope.
        if ((source.projectId ?? "") !== (thread.projectId ?? "")) {
            throw new LunoraError("CONFLICT", "This chat was moved to another project while it was being forked. Fork it again.");
        }

        // The owner may have left the team while the history was copied, or the source may have moved to another team: either way the new chat
        // is not a team chat the owner can still file.
        if ((source.teamId ?? "") !== (thread.teamId ?? "")) {
            throw new LunoraError("CONFLICT", "This chat was moved to another team while it was being forked. Fork it again.");
        }

        if (source.teamId && !(await isTeamMember(ctx, source.teamId, userId))) {
            throw new LunoraError("FORBIDDEN", "You are no longer a member of this chat's team.");
        }

        const refused = await hostOrganizationRefusal(ctx, thread.organizationId || thread.capOrganizationId, userId);

        if (refused) {
            throw new LunoraError("FORBIDDEN", refused);
        }

        const project = thread.projectId ? await writableProject(ctx, thread.projectId, userId, { primary: true }) : null;

        if (thread.projectId && !project) {
            throw new LunoraError("FORBIDDEN", "Project not found or access denied");
        }

        // The organization the new chat is filed under is the one a start would file it under now (`startHostSessionFor`: the project's, else the
        // source's own or the one that caps it): a source moved to another space, or a project moved out of its organization, is another fork.
        const filedUnder = project?.organizationId || source.organizationId || "";

        if (filedUnder !== (thread.organizationId || "") || (filedUnder ? "" : source.capOrganizationId || "") !== (thread.capOrganizationId || "")) {
            throw new LunoraError("CONFLICT", "This chat was moved to another space while it was being forked. Fork it again.");
        }

        if (!isDeviceInScope(device, project?._id)) {
            throw new LunoraError("BAD_REQUEST", "That computer is not allowed in this project. Change which projects it may be used in, in its settings.", {
                data: { code: HOST_START_OUT_OF_SCOPE },
            });
        }

        const model = currentModelOf(current);
        const call = await openHostSession(
            ctx,
            {
                // The fork goes on in what an agent asked for, and holds what it read.
                asks: current.asks === true,
                device,
                forkOfThreadId: args.forkOfThreadId,
                forkSessionId: args.forkSessionId,
                hostSessionId: await webSessionId(userId, args.clientId, { kind: "fork", threadId: String(args.forkOfThreadId) }),
                // A fork is the person's own act.
                origin: undefined,
                originPrompted: current.originPrompted === true,
                ...(model !== undefined && { model }),
                offer,
                ...(args.taintedBy !== undefined && { taintedBy: args.taintedBy }),
                threadId: thread._id,
                userId,
                // A fork of a thread that runs in a worktree gets one of its own (never the source's), made from where the source's branch stands
                // while that worktree is live: the agent's forked session then finds the work it continues. The same computer and folder, checked above.
                ...(current.worktreeId !== undefined && {
                    worktree: current.worktreeState === "active" && current.worktreeBranch !== undefined ? { baseBranch: current.worktreeBranch } : {},
                }),
            },
            ctx.now,
        );

        if ("error" in call) {
            throw new LunoraError("BAD_REQUEST", startFailureMessage(call.error));
        }

        return null;
    });

/** A reply that stopped without finishing (stored `failed`; an interrupted one too): an assistant row with no tool call, no tool row. */
const failedReplyOf = (row: Doc<"messages">): boolean => {
    const { content, role } = (row.message ?? {}) as { content?: unknown; role?: string };
    const hasToolPart = Array.isArray(content) && content.some((part: { type?: string }) => part.type === "tool-call" || part.type === "tool-result");

    return row.status === "failed" && row.tool !== true && role === "assistant" && !hasToolPart;
};

/**
 * Whether the copy's last message (`endId`) is the newest message of the chat's active path, ignoring agent-switch dividers: anything after
 * it (a reply still being written, an unanswered tool call) is in the agent's session and not in the copy. `branch` when the chat is no
 * longer on the leaf the fork began on (`sourceLeafId`), so the copy and the open check read one branch. The walk stops at the copy's end.
 * `{ failedEndId }` when the only message after it is a reply that failed or was interrupted (`failedReplyOf`): the copy then ends at that
 * reply, so a fork can start from the last reply the person sees.
 */
export const forkEndsPath = internalQuery
    .input({ endId: v.id("messages"), sourceLeafId: v.optional(v.string()), threadId: v.id("threads") })
    .output(v.union(v.literal("ok"), v.literal("branch"), v.literal("tail"), v.object({ failedEndId: v.id("messages") })))
    .query(async ({ args, ctx }) => {
        const thread = await ctx.db.get("threads", args.threadId);

        // Before any descent: a chat that moved to another branch since the fork began is answered `branch` (the conflict that tells the person to
        // fork again), never spent on a descent of the branch the fork is no longer of, which could end in a size error instead.
        if (thread && (thread.activeLeafMessageId as string | undefined) !== args.sourceLeafId) {
            return "branch" as const;
        }

        // `leafRowOf` loads the whole message tree when the stored leaf was deleted, which a fork of a long chat of large rows cannot afford: the
        // bounded descent finds the same row and throws the typed too-long error past its step ceiling. A chat that never branched has no stored leaf.
        // Every step of the descent runs in this one query, so they share a byte meter: `FORK_READ_BYTES` (16 MiB, the budget the fork-end walk
        // keeps). The budget is checked between steps, so the descent reads at most that plus its last step (about six rows of up to 2 MB, 12 MB),
        // about 28 MiB, under the 32 MiB a transaction may read. The tail walk below keeps charging the same meter, so the whole query stays
        // within that one budget however large the rows after the copy's end are.
        const meter: ByteMeter = { limit: FORK_READ_BYTES, used: 0 };
        let leaf: Doc<"messages"> | null = null;

        if (thread) {
            leaf = thread.activeLeafMessageId
                ? await resolveLeafRowBounded(ctx, thread._id, thread.activeLeafMessageId, undefined, meter)
                : await getMaxMessage(ctx, thread._id);

            // The walk below charges the leaf as its first row, and the descent already charged it: counted once (as `pathStartOf` does).
            if (leaf && thread.activeLeafMessageId) {
                meter.used -= approxRowBytes(leaf);
            }
        }

        if (!thread || !leaf) {
            return "tail" as const;
        }

        if (leaf._id === args.endId) {
            return "ok" as const;
        }

        // Metered: a tail of large rows (failed replies, say) ends the walk at the budget instead of being read whole.
        const { next, rows } = await walkPath(ctx, args.threadId, leaf, { limit: FORK_TAIL_ROWS, meter, stopAtId: args.endId });

        // The budget ran out before the copy's end was reached: where the tail stops is not known within it, which is a chat too long to
        // fork, whatever the rows read so far hold.
        if (next !== null && next._id !== args.endId && rows.length < FORK_TAIL_ROWS && meter.used >= meter.limit) {
            throw pathTooLongError();
        }

        if (next?._id !== args.endId) {
            return "tail" as const;
        }

        const body = rows.filter((row) => row.message !== undefined && !agentSwitchOf(row) && !isOwnTurnRow(row));

        if (body.length === 0) {
            return "ok" as const;
        }

        // The one thing allowed after the copy's end: the chat's newest message, a lone reply that failed or was interrupted (nothing is
        // streaming). A pending reply, one with a tool call, or anything after it still makes the fork wait.
        const failed = body.length === 1 ? body[0] : undefined;

        if (failed && failed._id === leaf._id && failedReplyOf(failed)) {
            return { failedEndId: failed._id };
        }

        return "tail" as const;
    });

/**
 * Whether {@link openHostFork} committed for this new chat. Its session row and the `acp_start` it queued are written in one transaction, so
 * the session row, read from the primary, is the proof of both: a found row never answers "not committed". For the caller that did not get
 * the open's answer and must decide whether the chat is a finished fork or one to take back.
 */
export const hostForkOpened = internalQuery
    .input({ threadId: v.id("threads"), userId: v.string() })
    .output(v.boolean())
    .query(async ({ args, ctx }) => {
        const session = await ctx.db.acpSessions.findFirst({ consistency: "primary", where: { threadId: args.threadId, userId: args.userId } });

        return session !== null;
    });

/** What the copy's last message says now (`forkReplyStamp`), read before the copy so the open can tell an edit made meanwhile. */
export const forkReplyStampOf = internalQuery
    .input({ messageId: v.id("messages"), threadId: v.id("threads") })
    .output(v.union(v.null(), v.string()))
    .query(async ({ args, ctx }) => await forkReplyStamp(ctx, args.threadId, args.messageId));

/** Gives back the claim of a fork whose new chat was taken back, so the same click can fork again (a claim otherwise holds its key for a day). */
export const releaseHostForkClaim = internalMutation
    .input({ claimedAt: v.number(), clientId: v.string().max(MAX_LENGTH.id), forkOfThreadId: v.id("threads"), userId: v.string() })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        // Only the claim this attempt took: a late failure must not clear the claim of a retry that took the key after this one lapsed.
        const key = forkClaimKey(args.userId, args.forkOfThreadId, args.clientId);

        await releaseClaim(ctx, "host-fork", key, args.claimedAt);
        // The chat of this attempt was taken back by the caller: nothing is left for the cleanup to find.
        await releaseClaim(ctx, FORK_CHILD_SCOPE, forkChildKey(key, args.claimedAt), args.claimedAt);

        return null;
    });

/** Records a retry or one sweep pass looks at; the rest wait for the next. */
const FORK_CHILD_BATCH = 20;

/** The fork attempts of this chat on record whose chat may need taking back: their keys, for {@link reapAbandonedHostFork} to judge. */
export const listForkChildren = internalQuery
    .input({ threadId: v.id("threads"), userId: v.string() })
    .output(v.array(v.object({ claimedAt: v.number(), key: v.string() })))
    .query(async ({ args, ctx }) => {
        const prefix = `${args.userId}:${String(args.threadId)}:`;
        const records = await ctx.db
            .query("idempotencyClaims")
            .withIndex("by_scope_key", (q) => q.eq("scope", FORK_CHILD_SCOPE).gte("key", prefix).lt("key", prefixEnd(prefix)))
            .take(FORK_CHILD_BATCH);

        return records.map((row) => {
            return { claimedAt: row.claimedAt, key: row.key };
        });
    });

/**
 * Judges the record of one fork attempt: the chat to take back, or `null` when there is none to take back. A chat is taken back only when
 * the attempt's claim has lapsed (a live one is an action still at work, or a retry's), the chat still exists and has no session of its
 * own, read from the primary: `openHostFork` writes the session in the transaction that gives the click its fork, and it refuses once the
 * claim lapsed, so a chat with no session after the lapse never gets one. A chat that has one is a finished fork whose answer was lost, and is
 * kept; a record of a chat that is gone (its branch link apart) or deleted is dropped.
 */
export const judgeForkChild = internalMutation
    .input({ claimedAt: v.number(), key: v.string().max(MAX_LENGTH.cursor) })
    .output(v.union(v.null(), v.id("threads")))
    .mutation(async ({ args, ctx }) => await judgeForkChildRecord(ctx, args.key, args.claimedAt));

const judgeForkChildRecord = async (ctx: MutationCtx, key: string, claimedAt: number): Promise<Id<"threads"> | null> => {
    const record = await claimRow(ctx, FORK_CHILD_SCOPE, key);

    // A record that is gone or was replaced by a later attempt (`claimedAt`) is not this one's to judge.
    if (record?.claimedAt !== claimedAt || record.result === undefined || record.userId === undefined) {
        return null;
    }

    // The attempt's own claim is still held: its action may be copying. A claim a retry took since is another attempt's, and this one is dead.
    const attemptClaim = await claimRow(ctx, "host-fork", claimKeyOf(key, claimedAt));

    if (attemptClaim?.claimedAt === claimedAt) {
        return null;
    }

    const childId = ctx.db.normalizeId("threads", record.result);
    const child = childId === null ? null : await ctx.db.threads.findFirst({ consistency: "primary", where: { _id: childId, userId: record.userId } });

    // A chat that is gone may have left its branch link (a cleanup that removed the chat but not the link): the link is still taken back.
    if (childId !== null && child === null && (await ctx.db.threadRelationships.findFirst({ where: { threadId: childId } })) !== null) {
        return childId;
    }

    // A chat whose delete began (`deletingAt`, stamped by its first page) and whose rest never ran is what a discard that only scheduled its
    // later pages leaves when they fail: it is taken back again (the pages start over and are safe to repeat), not dropped as gone. A trashed
    // one (`deleted`) is the person's own and is dropped.
    if (!child || child.deleted === true || !isHostRunThread(child)) {
        await releaseClaim(ctx, FORK_CHILD_SCOPE, key, claimedAt);

        return null;
    }

    // A session of the chat's own: the fork was finished, its answer is what was lost. The chat stays.
    if ((await ctx.db.acpSessions.findFirst({ consistency: "primary", where: { threadId: child._id, userId: record.userId } })) !== null) {
        await releaseClaim(ctx, FORK_CHILD_SCOPE, key, claimedAt);

        return null;
    }

    return child._id;
};

/**
 * Whether the chat a fork attempt's record names is verifiably gone: no thread row (read from the primary, whoever its state) and no branch
 * link left. `discardNewThread` can return after it only scheduled further deletion pages, so the record may be forgotten only on this
 * answer. A record that is not this attempt's any more, or names no chat, has nothing left to keep: `true`.
 */
export const isForkChildGone = internalQuery
    .input({ claimedAt: v.number(), key: v.string().max(MAX_LENGTH.cursor) })
    .output(v.boolean())
    .query(async ({ args, ctx }) => {
        const record = await claimRow(ctx, FORK_CHILD_SCOPE, args.key);

        if (record?.claimedAt !== args.claimedAt || record.result === undefined) {
            return true;
        }

        const childId = ctx.db.normalizeId("threads", record.result);

        if (childId === null || record.userId === undefined) {
            return true;
        }

        return (
            (await ctx.db.threads.findFirst({ consistency: "primary", where: { _id: childId, userId: record.userId } })) === null &&
            (await ctx.db.threadRelationships.findFirst({ where: { threadId: childId } })) === null
        );
    });

/** Drops the record of a fork attempt whose chat was taken back, only while it still is that attempt's. */
export const forgetForkChild = internalMutation
    .input({ claimedAt: v.number(), key: v.string().max(MAX_LENGTH.cursor) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await releaseClaim(ctx, FORK_CHILD_SCOPE, args.key, args.claimedAt);

        return null;
    });

/**
 * Takes back the new chat of one fork attempt whose action stopped between the two halves (after `beginHostFork` committed the chat and its
 * branch link, before `openHostFork` queued its session): ends nothing it did not make, since the chat has no session, and deletes the chat
 * with its link as a failed copy does (`discardNewThread`). Returns whether a chat was taken back; a failed cleanup keeps the record, so
 * the sweep tries again. `discardNewThread` may return after only scheduling further deletion pages (and those can fail), so the record
 * is forgotten only once the chat is verifiably gone ({@link isForkChildGone}); until then it stays and the next sweep or fork of the
 * chat judges it again. Returns `false` while the chat is still there.
 */
export const reapAbandonedHostFork = async (ctx: Pick<ActionCtx, "runMutation" | "runQuery">, record: { claimedAt: number; key: string }): Promise<boolean> => {
    const childId = await ctx.runMutation(internal.acp.remote.judgeForkChild, record);

    if (childId === null) {
        return false;
    }

    await discardNewThread(ctx, childId);

    if (!(await ctx.runQuery(internal.acp.remote.isForkChildGone, record))) {
        return false;
    }

    await ctx.runMutation(internal.acp.remote.forgetForkChild, record);

    return true;
};

/** {@link reapAbandonedHostFork} as a job, for the sweep. */
export const reapAbandonedHostForkJob = internalAction
    .input({ claimedAt: v.number(), key: v.string().max(MAX_LENGTH.cursor) })
    .output(v.boolean())
    .action(async ({ args, ctx }) => await reapAbandonedHostFork(ctx, args));

/**
 * The claim scope of where {@link sweepAbandonedHostForks} reads on from: one row (key `cursor`), its `result` the key of the last record
 * a pass looked at. Dropped once a pass reaches the end of the records, so the next one starts again from the first; tagged with that
 * record's user, so the account's erasure takes it.
 */
const FORK_SWEEP_SCOPE = "host-fork-sweep";

const FORK_SWEEP_KEY = "cursor";

/** A cursor not moved for this long is ignored (the purge then takes it), and the walk starts from the first record: harmless, only a restart. */
const FORK_SWEEP_CURSOR_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Housekeeping sweep (`shardSweeps()`): schedules the cleanup of the new chat of each fork attempt whose claim lapsed with no session (see
 * {@link judgeForkChild}), for a person who never forks that chat again. The jobs judge the record again; this only finds the records.
 * A pass looks at {@link FORK_CHILD_BATCH} records, on from the key the last one stopped at ({@link FORK_SWEEP_SCOPE}), and a record whose
 * attempt still holds its claim is passed over, not waited on, so live attempts never hide the lapsed ones behind them. The pass that
 * reaches the last record drops the cursor, so the next starts from the first and a record that lapses later is still reached.
 */
export const sweepAbandonedHostForks = internalMutation
    .input({})
    .output(v.number())
    .mutation(async ({ ctx }) => {
        const { now } = ctx;
        const cursor = await ctx.db
            .query("idempotencyClaims")
            .withIndex("by_scope_key", (q) => q.eq("scope", FORK_SWEEP_SCOPE).eq("key", FORK_SWEEP_KEY))
            .first();
        const after = cursor !== null && cursor.expiresAt > now ? cursor.result : undefined;
        // One more than a pass looks at: whether it exists says that records are left past this pass's.
        const found = await ctx.db
            .query("idempotencyClaims")
            .withIndex("by_scope_key", (q) => (after === undefined ? q.eq("scope", FORK_CHILD_SCOPE) : q.eq("scope", FORK_CHILD_SCOPE).gt("key", after)))
            .take(FORK_CHILD_BATCH + 1);
        const records = found.slice(0, FORK_CHILD_BATCH);
        let scheduled = 0;

        for (const record of records) {
            // A record whose attempt still holds its claim is at work; the job would find the same, so it is not scheduled.
            const attemptClaim = record.userId === undefined ? null : await claimRow(ctx, "host-fork", claimKeyOf(record.key, record.claimedAt));

            if (record.userId === undefined || attemptClaim?.claimedAt === record.claimedAt) {
                continue;
            }

            await runAfterOnShard(
                ctx.scheduler,
                0,
                internal.acp.remote.reapAbandonedHostForkJob,
                { claimedAt: record.claimedAt, key: record.key },
                record.userId,
            );
            scheduled += 1;
        }

        const last = records.at(-1);
        const tag = records.findLast((record) => record.userId !== undefined)?.userId ?? cursor?.userId;

        if (found.length <= FORK_CHILD_BATCH || last === undefined || tag === undefined) {
            // The end of the records (or no user to tag a cursor with): the next pass starts from the first.
            if (cursor !== null) {
                await ctx.db.delete("idempotencyClaims", cursor._id);
            }

            return scheduled;
        }

        const fields = { claimedAt: now, expiresAt: now + FORK_SWEEP_CURSOR_TTL_MS, result: last.key, userId: tag };

        // Patched in place, an expired one included, so the key never holds two rows.
        await (cursor === null
            ? ctx.db.insert("idempotencyClaims", { ...fields, key: FORK_SWEEP_KEY, scope: FORK_SWEEP_SCOPE })
            : ctx.db.patch("idempotencyClaims", cursor._id, fields));

        return scheduled;
    });

/**
 * The fork's whole run, given the functions it calls (so a test can drive it without a deployment): the start in one transaction
 * (`beginHostFork`), then the source chat's settled history copied into the new chat as a side chat's is (`cloneThread`, up to the source's
 * last SETTLED message, so a reply still in flight is not copied, and refused for a trashed source), plus a newest reply that failed or was
 * interrupted, copied last with its status unchanged. A copy that fails takes the new chat back,
 * as a side chat does, so no empty chat is left for a person who never asked for one.
 */
export const forkHostThreadRun = async (
    ctx: Pick<ActionCtx, "log" | "runAction" | "runMutation" | "runQuery">,
    args: { clientId: string; threadId: Id<"threads">; userId: string },
): Promise<{ started: boolean; threadId?: string }> => {
    // An earlier attempt on this chat whose action stopped between its halves left a new chat with no session and no owner: it is taken
    // back before another attempt begins. Best effort, so a cleanup that fails never blocks the fork; the record stays for the sweep.
    try {
        const records = await ctx.runQuery(internal.acp.remote.listForkChildren, { threadId: args.threadId, userId: args.userId });

        for (const record of records) {
            await reapAbandonedHostFork(ctx, record);
        }
    } catch {
        ctx.log.event("acp.fork_host_thread_cleanup_failed", { sourceThreadId: args.threadId });
    }

    const begun = await ctx.runMutation(internal.acp.remote.beginHostFork, args);

    // A retry of a fork that went through: its history was copied and its session queued by the first try. An answer that is neither a
    // finished fork nor a new one names no chat to open, and is never handed back as a success.
    if (begun.threadId === undefined) {
        throw new LunoraError("CONFLICT", "This fork is still being made. Try again in a moment.");
    }

    if (!begun.started || begun.open === undefined) {
        // Logged on every way a fork succeeds, a replay included.
        ctx.log.event("acp.fork_host_thread", { started: begun.started });

        return { started: begun.started, threadId: begun.threadId };
    }

    const newThreadId = begun.threadId as Id<"threads">;
    // Set once the open is under way: an error from it may come after it committed (a lost answer), which no earlier step can.
    let opening = false;

    try {
        const settledId = await settledMessageIdByPaging(ctx, { threadId: args.threadId });
        const forkEnd = settledId === null ? null : await forkEndByPaging(ctx, { messageId: settledId, threadId: args.threadId });

        // No settled message to copy up to is an empty chat to fork only when it has no message at all: a chat with messages and no settled one
        // is still replying, or is longer than the scan for its last settled message reaches. Forking it would open a chat with none of its
        // history, so it is refused (nothing is queued, and the new chat is taken back).
        if (forkEnd === null && begun.sourceHasMessages === true) {
            throw new LunoraError("BAD_REQUEST", "This chat cannot be forked yet: wait for its reply to finish, or it is too long to fork.");
        }

        // The copy ends where the agent's session does: a message after it (a reply being written, a tool call with no result) is in the
        // session and not in the copied chat, so the fork waits for it. The one exception is a newest reply that failed or was interrupted,
        // which the copy takes as its last message, keeping its status (`copyEndAnyStatus`).
        let copyEndId: Id<"messages"> | null = forkEnd?.endId ?? null;
        let copyEndAnyStatus = false;

        if (forkEnd !== null) {
            const ends = await ctx.runQuery(internal.acp.remote.forkEndsPath, {
                endId: forkEnd.endId,
                sourceLeafId: begun.open.sourceLeafId,
                threadId: args.threadId,
            });

            if (ends === "branch") {
                throw new LunoraError("CONFLICT", "This chat switched branch while it was being forked. Fork it again.");
            }

            if (typeof ends === "object") {
                copyEndId = ends.failedEndId;
                copyEndAnyStatus = true;
            } else if (ends === "tail") {
                // No reply was streaming when the fork began: what follows the copy's end is a reply that began since, or one that stopped after
                // a tool call with no result. Waiting does not end the second, so the person is told to send another message.
                throw new LunoraError(
                    "BAD_REQUEST",
                    "This chat cannot be forked yet: its last reply did not finish, or is still being written. Send another message once it is done, then fork.",
                );
            }
        }

        // Before the copy: an edit of this reply from here to the open is what the open refuses (`openHostFork`).
        const copiedEndStamp =
            copyEndId === null ? null : await ctx.runQuery(internal.acp.remote.forkReplyStampOf, { messageId: copyEndId, threadId: args.threadId });

        if (copyEndId !== null) {
            await ctx.runAction(internal.agent.messages.cloneThread, {
                // One copy batch reads each source row and writes a copy of it in one mutation, against the 32 MiB read and write limits
                // of a transaction. A row holds at most 2 MB (a Durable Object's SQLite row, `MAX_LENGTH.document`), so the default 100 rows
                // could read 200 MB; 10 rows keep even a worst case of full rows at 20 MB. Ordinary rows are a few KB, so it only costs rounds. The files a batch links are bounded separately (`FORK_COPY_MAX_FILE_REFS`): `cloneThread` cuts a batch between messages.
                batchSize: 10,
                copyEndAnyStatus,
                copyUserIdForVectorSearch: true,
                refuseTrashedSource: true,
                sourceThreadId: args.threadId,
                statuses: ["success"],
                targetThreadId: newThreadId,
                upToAndIncludingMessageId: copyEndId,
            });
        }

        // The copy carries a context reset (`/clear`) and a handed-over conversation: the new chat is cut at the one and stays marked as the other.
        if (begun.hasContextReset === true) {
            await ctx.runMutation(internal.chat.context_reset.markForkedContextReset, { threadId: newThreadId });
        }

        if (begun.hasHandoff === true) {
            await ctx.runMutation(internal.chat.context_reset.markForkedHandoff, { threadId: newThreadId });
        }

        // Last: the agent's session is queued only once the chat holds its history, so a turn that starts at once cannot meet the copy
        // half done (and a copy that failed above queued nothing).
        opening = true;
        await ctx.runMutation(internal.acp.remote.openHostFork, {
            ...begun.open,
            clientId: args.clientId,
            ...(copyEndId !== null && copiedEndStamp !== null && { copiedEndId: copyEndId, copiedEndStamp }),
            forkOfThreadId: args.threadId,
            threadId: newThreadId,
            userId: args.userId,
        });
    } catch (error) {
        // An error from the open does not say it did not commit: the answer may have been lost after it did. Stored state decides: a committed
        // open is a finished fork, which a retry of this click is handed, so its chat is kept and the click is not given back. When that
        // cannot be read either, nothing is taken back (the chat is not deleted on a guess) and the click's claim lapses on its own.
        if (opening) {
            const opened = await ctx.runQuery(internal.acp.remote.hostForkOpened, { threadId: newThreadId, userId: args.userId }).catch(() => undefined);

            if (opened !== false) {
                if (opened === true) {
                    ctx.log.event("acp.fork_host_thread", { started: true });

                    return { started: true, threadId: begun.threadId };
                }

                throw error;
            }
        }

        // A failed discard never replaces the error that caused it. But it can leave part of the copy (messages, file references, the
        // chat, its branch link) behind, committed by separate mutations, so the click's claim is NOT given back then: it stays held for its
        // lease (`FORK_CLAIM_TTL_MS`), so no second fork starts for this click meanwhile (a retry is told the fork is still being made), and
        // the leftover chat has no session row, so a retry after the lease is never handed it as a fork (`beginHostFork`). Logged, metadata only.
        const discarded = await discardNewThread(ctx, newThreadId)
            .then(() => true)
            .catch(() => false);

        // `discardNewThread` can return after only scheduling its remaining deletion pages, and those can fail: the claim, and the record with
        // it, are given back only once the chat is verifiably gone. A cleanup that cannot be verified counts as incomplete.
        const gone =
            discarded &&
            (await ctx
                .runQuery(internal.acp.remote.isForkChildGone, {
                    claimedAt: begun.open.claimedAt,
                    key: forkChildKey(forkClaimKey(args.userId, args.threadId, args.clientId), begun.open.claimedAt),
                })
                .catch(() => false));

        if (!gone) {
            // The record of the attempt stays, so a later fork of this chat or the sweep retries the cleanup; this is the pointer to the chat.
            ctx.log.event("acp.fork_host_thread_cleanup_failed", { leftoverThreadId: newThreadId, sourceThreadId: args.threadId });

            throw error;
        }

        await ctx
            .runMutation(internal.acp.remote.releaseHostForkClaim, {
                claimedAt: begun.open.claimedAt,
                clientId: args.clientId,
                forkOfThreadId: args.threadId,
                userId: args.userId,
            })
            .catch(() => undefined);

        throw error;
    }

    ctx.log.event("acp.fork_host_thread", { started: true });

    return { started: true, threadId: begun.threadId };
};

/**
 * Forks a coding agent's chat: a new chat on the same computer, folder and agent whose session continues the agent's own session of
 * this one (`forkSessionId`, read here from the caller's own session row, never from the client). The source chat is left as it is
 * and the two share the folder. Owner only, and only an agent that said it forks sessions: one that did not would open an empty
 * session that only looks like a fork. A double tap forks once (`clientId`, as a start's).
 */
export const forkHostThread = authAction
    .use(rateLimit("hosts/start"))
    .input({ clientId: v.string().max(MAX_LENGTH.id), threadId: v.id("threads") })
    .output(v.object({ started: v.boolean(), threadId: v.optional(v.string()) }))
    .action(async ({ args, ctx }) => await forkHostThreadRun(ctx, { ...args, userId: ctx.user.userId }));

/**
 * The computer and agent a new thread in `projectId` starts on by default for the caller: the runner its last host
 * thread used, or null when there is none, or the computer no longer is the caller's or no longer offers that pair.
 */
export const getProjectRunnerDefault = authQuery
    .input({ projectId: v.id("projects") })
    .output(v.union(v.object({ agentKey: v.string(), deviceId: v.string(), folderId: v.string() }), v.null()))
    .query(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        // From the primary: a membership revoked a moment ago must not hand back the saved runner from a lagging replica.
        const project = await readableProject(ctx, args.projectId, userId, { primary: true });

        if (!project) {
            ctx.log.event("acp.get_project_runner_default", { found: false });

            return null;
        }

        const settings = project.organizationId ? await ctx.db.userSettings.findFirst({ where: { userId } }) : null;
        const runner = projectRunnerOf(project, settings);
        const deviceId = runner ? ctx.db.normalizeId("devices", runner.deviceId) : null;
        // From the primary too, as the start reads it: an unpaired computer or a narrowed project scope must not be preselected.
        const device = deviceId ? await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: deviceId, userId } }) : null;

        const offered = runner !== null && runnerStillOffered(device, runner, project._id);

        ctx.log.event("acp.get_project_runner_default", { found: offered });

        return offered ? runner : null;
    });

/** Said with a stop whose computer is not online now. */
const unreachableOf = async (ctx: Pick<MutationCtx, "db">, session: Doc<"acpSessions"> | null, now: number): Promise<{ unreachable?: true }> => {
    const device = session && (await ctx.db.devices.findFirst({ where: { _id: session.deviceId } }));

    return device && isDeviceOnline(device, now) ? {} : { unreachable: true };
};

/**
 * Stops the turn a host thread is running: what the host wrote is kept, the stream ends, and the computer is told
 * to cancel (`stopHostTurn`). A prompt it has not yet received is withdrawn, so it cannot start once the turn is over.
 */
export const cancelHostTurn = authMutation
    .use(rateLimit("hosts/answer"))
    // `streamId` names the turn the caller saw. When it is given and another turn is live now, nothing is stopped.
    // `start` stops an agent that has not opened its session yet instead (it may be loading a long one): the computer learns it from the answer
    // to its next question about the session (`lib/session-over.ts`), and the chat goes on with a fresh agent on the next message.
    .input({ start: v.optional(v.literal(true)), streamId: v.optional(v.id("persistentStreams")), threadId: v.id("threads") })
    // `reason` says why nothing was stopped: no turn was live, or another turn is live (`streamId` named a different one).
    // `delivered` says whether the computer was told to cancel. False means the stream ended but the stop did not reach the
    // computer, so the agent may still be running: the caller keeps its next message held instead of sending it.
    // `unreachable`: the computer is not online, so the stop waits for it and its agent may go on until then.
    .output(
        v.object({
            cancelled: v.boolean(),
            delivered: v.optional(v.boolean()),
            reason: v.optional(v.union(v.literal("no_turn"), v.literal("other_turn"))),
            unreachable: v.optional(v.literal(true)),
        }),
    )
    .mutation(async ({ args, ctx }) => {
        if (!(await ownHostThread(ctx, args.threadId, ctx.user.userId))) {
            throw new LunoraError("NOT_FOUND", "Thread not found");
        }

        if (args.start === true) {
            const session = await sessionOfThread(ctx, args.threadId);
            const isStarting = session?.status === "starting";

            if (isStarting) {
                await endStartingSession(ctx, session.deviceId, session.hostSessionId, ctx.now);
                // A chat that began to load because it was set to continue must not go on by itself after a Stop.
                await cancelLimitContinue(ctx, session);
            }

            ctx.log.event("acp.cancel_host_start", { cancelled: isStarting });

            return isStarting ? { cancelled: true, ...(await unreachableOf(ctx, session, ctx.now)) } : { cancelled: false, reason: "no_turn" as const };
        }

        // The turn the caller named is the one to stop when it is still a live host turn of this thread, even if a newer host
        // turn is live too. Otherwise the newest host turn is the candidate, and the check below refuses it when the caller named
        // another turn.
        const named = args.streamId === undefined ? null : await ctx.db.get("persistentStreams", args.streamId);
        const namedLive =
            named !== null && named.threadId === args.threadId && named.producer === "host" && (named.status === "pending" || named.status === "streaming");
        const stream = namedLive ? named : await liveHostStream(ctx, args.threadId);

        if (!stream) {
            // The turn ended (its `turn_end` landed first) while the person pressed Stop: words added to it that the computer has not taken must not start a prompt now.
            await withdrawSteersOfThread(ctx, args.threadId, ctx.now);
            ctx.log.event("acp.cancel_host_turn", { cancelled: false, reason: "no_turn", withdrewPrompt: false });

            return { cancelled: false, reason: "no_turn" as const };
        }

        if (args.streamId !== undefined && stream._id !== args.streamId) {
            ctx.log.event("acp.cancel_host_turn", { cancelled: false, reason: "other_turn", withdrewPrompt: false });

            return { cancelled: false, reason: "other_turn" as const };
        }

        const withdrewPrompt = stream.hostState === "accepted";

        const delivered = await stopHostTurn(ctx, stream, ctx.now);

        ctx.log.event("acp.cancel_host_turn", { cancelled: true, delivered, withdrewPrompt });

        return { cancelled: true, delivered, ...(await unreachableOf(ctx, await sessionOfThread(ctx, args.threadId), ctx.now)) };
    });

/** The requests the agent in this thread is waiting on, for the web and the phone to show. The owner's thread only. */
export const getHostPendingPermissions = authQuery
    .input({ threadId: v.id("threads") })
    .output(v.array(vPendingPermission))
    .query(async ({ args, ctx }) => {
        if (!(await ownHostThread(ctx, args.threadId, ctx.user.userId))) {
            return [];
        }

        const waiting = await hostRequestsNow(ctx, args.threadId);

        return waiting?.requests ?? [];
    });

/**
 * Whether the computer took the words a steer sent (`/hosts/send` with `steer`, answered with its call id), and, from a computer at protocol 16, what the agent did
 * with them: `applied` (they went into the turn), `handed_back` (the turn could not take them and they start as the next message) or `dropped` (they were not
 * applied: a Stop, or a turn that failed). Otherwise `delivered` once the call completed, `failed` when it
 * ended without the computer taking it (it never claimed it in time, the turn was stopped first) or answered that it refused or failed it, `unknown` when the
 * computer claimed it and then lost it (its lease or deadline lapsed) or said a restart cut it short, so the agent may have the words, `pending` until then. Only the
 * delivery and, from a computer that reports it, the agent's own word: a computer that says no more leaves `delivered`, and the composer gives the words back only on `failed`. The owner's own steer in the owner's own thread.
 */
export const getHostSteerDelivery = authQuery
    .input({ callId: v.string().max(MAX_LENGTH.id), threadId: v.id("threads") })
    .output(
        v.union(
            v.literal("applied"),
            v.literal("delivered"),
            v.literal("dropped"),
            v.literal("failed"),
            v.literal("handed_back"),
            v.literal("pending"),
            v.literal("unknown"),
        ),
    )
    .query(async ({ args, ctx }) => {
        const callId = ctx.db.normalizeId("deviceCalls", args.callId);
        const call = callId === null ? null : await ctx.db.deviceCalls.findFirst({ where: { _id: callId } });

        if (
            !call ||
            call.userId !== ctx.user.userId ||
            call.threadId !== args.threadId ||
            call.toolName !== "acp_send" ||
            !(await ownHostThread(ctx, args.threadId, ctx.user.userId))
        ) {
            return "failed" as const;
        }

        // What the computer said became of the words (a steer made at protocol 16 or more reports it): the truth beats the delivery, and is the owner's alone, like this read.
        if (call.steerOutcome !== undefined && call.steerOutcome !== "sent") {
            return call.steerOutcome;
        }

        if (call.status === "completed") {
            return "delivered" as const;
        }

        if (call.status === "pending" || call.status === "claimed") {
            return "pending" as const;
        }

        // The computer answered that it did not take the words (a signed refusal or failure): they are given back, unless it says a restart cut it short, when
        // the agent may have them. A call it claimed and then lost (the lease lapsed, the deadline passed) may have been applied there too.
        if (call.status === "failed" || call.status === "denied") {
            return (call.error ?? "").replace(REFUSAL_PREFIX, "").startsWith(STEER_INTERRUPTED_REASON) ? ("unknown" as const) : ("failed" as const);
        }

        return call.claimedAt === undefined ? ("failed" as const) : ("unknown" as const);
    });

/**
 * Whether the agent's reported state lists this value: for an option, one of its choices; with no option, a mode of the legacy
 * mode state, which only stands in when the agent sent no options at all.
 */
const isOfferedValue = (state: Doc<"acpSessions">["agentState"], optionId: string | undefined, valueId: string): boolean => {
    if (optionId !== undefined) {
        return state?.configOptions?.find((option) => option.id === optionId)?.choices.some((choice) => choice.value === valueId) === true;
    }

    return (state?.configOptions?.length ?? 0) === 0 && state?.modes?.available.some((mode) => mode.id === valueId) === true;
};

/**
 * Answers a permission request from the web or the phone: allow once or decline, with an option the agent offered, or
 * `decline: true`, a decline that names no option (the computer gives the agent its reject-once option, or cancels the request
 * when it offered none, as its own window's "no" does) and so can never select an allow. Exactly one of the two. Queues
 * `acp_permission_answer`; the computer's first answer, here or in its own window, wins, and the later one is `already_answered` there.
 */
export const answerHostPermission = authMutation
    .use(rateLimit("hosts/answer"))
    .input({
        // Set by the phone app's alert actions: such an answer never allows a request that runs a command.
        channel: v.optional(v.literal("push-action")),
        decline: v.optional(v.boolean()),
        optionId: v.optional(v.string().max(128)),
        // The client's word that it showed the request's plan whole. An app from before plans were shown cannot say so, and its allow is refused.
        planShown: v.optional(v.literal(true)),
        requestId: v.string().max(128),
        // The client's word that it said the session was resumed and may have read what Neore does not know of. An app from before such a request could be
        // allowed here cannot say so, and its allow is refused.
        resumedShown: v.optional(v.literal(true)),
        threadId: v.id("threads"),
    })
    .output(
        v.object({ reason: v.optional(v.union(v.literal("busy"), v.literal("not_waiting"), v.literal("offline"), v.literal("outdated"))), sent: v.boolean() }),
    )
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;

        const thread = await ownHostThread(ctx, args.threadId, userId);

        if (!thread) {
            throw new LunoraError("NOT_FOUND", "Thread not found");
        }

        // The alert went out while the chat was open; the phone sends no unlock proof, so a chat locked since refuses its answers, a decline
        // too, as the cloud chat's `claimToolApproval` does. The card and the computer's own window name no channel and are unchanged.
        if (args.channel === "push-action" && isThreadLocked(thread)) {
            throwThreadLocked();
        }

        const declining = args.decline === true;

        // A decline names no option, and an answer names exactly one.
        if (declining === (args.optionId !== undefined)) {
            throw new LunoraError("BAD_REQUEST", "Name an option, or decline.");
        }

        // A request the computer allows only in its own window lists no allow, so an allow is refused below as an option the agent did not offer.
        const waiting = await hostRequestsNow(ctx, args.threadId);
        const request = waiting?.requests.find((candidate) => candidate.requestId === args.requestId);
        const session = waiting?.session;

        if (!request || !session || session.status === "ended") {
            return { reason: "not_waiting" as const, sent: false };
        }

        // Only an option the agent offered, and only allow-once or reject-once: `waitingRequests` lists no other.
        if (!declining && request.options.every((option) => option.optionId !== args.optionId)) {
            if (request.planMissing === true) {
                throw new LunoraError("BAD_REQUEST", "This request proposes a plan that only your computer shows. Read it and allow it there.");
            }

            throw new LunoraError(
                "BAD_REQUEST",
                request.tainted === true || request.restored === true
                    ? "This request can only be allowed on your computer."
                    : "The agent did not offer that option.",
            );
        }

        // A request that runs a command or proposes a plan is not allowed from the phone's alert, which cannot show it; the card and the computer's window can.
        const allowing = request.options.some((option) => option.optionId === args.optionId && option.kind === "allow_once");

        // What an agent does on the person's computer, or with their accounts, is theirs to allow. A decline still goes on.
        if (allowing) {
            await refuseNotOwnSession(ctx, "Only the person can allow this, in their own sign-in.");
        }

        const channelProblem = hostChannelRefusal(args.channel, allowing, request);

        if (channelProblem !== undefined) {
            throw new LunoraError("BAD_REQUEST", channelProblem);
        }

        if (allowing && request.plan !== undefined && args.planShown !== true) {
            throw new LunoraError(
                "BAD_REQUEST",
                "This request proposes a plan that this version of the app does not show. Update or reload the app, or allow it on your computer.",
            );
        }

        if (allowing && request.resumed === true && args.resumedShown !== true) {
            throw new LunoraError(
                "BAD_REQUEST",
                "This session was resumed, and this version of the app does not say what that means. Update or reload the app, or allow the request on your computer.",
            );
        }

        // One answer per request: a second tap, or the phone and the web at once, finds the first still on its way.
        // A pending call past its claim window can no longer be claimed, so it does not count.
        let queuedPending = false;
        let queuedAllows = false;
        const queued = await countOpenCalls(
            ctx,
            session.deviceId,
            (open) => {
                const mine =
                    open.toolName === "acp_permission_answer" &&
                    open.threadId === args.threadId &&
                    !(open.status === "pending" && ctx.now - open.createdAt > ACP_CLAIM_WINDOW_MS) &&
                    requestOf(open.input) === args.requestId;

                queuedPending ||= mine && open.status === "pending";
                queuedAllows ||= mine && request.options.some((option) => option.optionId === optionOf(open.input) && option.kind === "allow_once");

                return mine;
            },
            1,
        );

        if (queued > 0) {
            // A still-pending answer would be failed at claim on a computer that has since gone outdated: not sent.
            const device = queuedPending ? await ctx.db.devices.findFirst({ where: { _id: session.deviceId, userId } }) : null;

            if (device && isDeviceOutdated(device)) {
                return { reason: "outdated" as const, sent: false };
            }

            // The other answer is the one on its way: this one was not taken, and must not be told as sent (a decline after an allow whose
            // reply was lost would read as declined while the agent goes ahead).
            return queuedAllows === allowing ? { sent: true } : { reason: "not_waiting" as const, sent: false };
        }

        const call = await createAcpCall(
            ctx,
            {
                deviceId: session.deviceId,
                input:
                    args.optionId === undefined
                        ? { decline: true, requestId: args.requestId, sessionId: session.hostSessionId }
                        : { optionId: args.optionId, requestId: args.requestId, sessionId: session.hostSessionId },
                kind: "acp_permission_answer",
                threadId: args.threadId,
                userId,
                // The computer writes the envelope to its audit log, and a chat can be locked before the answer is delivered: no title travels.
                withoutTitle: true,
            },
            ctx.now,
        );

        if ("error" in call) {
            return { reason: call.error === "offline" || call.error === "outdated" ? call.error : ("busy" as const), sent: false };
        }

        ctx.log.event("acp.answer_host_permission", { sent: true });

        return { sent: true };
    });

/**
 * Changes one of the agent's options (its model, reasoning effort, mode ...) from the web or the phone. The owner's
 * alone, and only for a value the agent itself listed in the state it reported (`acpSessions.agentState`): the option
 * and the value are read back from that state, so neither can be invented here. Queues `acp_set_config`; the computer
 * asks the agent and the session row records the answer (`optionResult`, `acp/lib/calls.ts`). A mode is never changed from here:
 * a call with no `optionId` (the legacy mode state) or naming a mode option is refused. `sessionId` is the session row the
 * person was choosing against: a change queued while that session was replaced by a newer one is not applied to the new one.
 */
export const setHostOption = authMutation
    .use(rateLimit("hosts/answer"))
    .input({
        optionId: v.optional(v.string().check(fitsIdBytes, { message: "An id is at most 128 bytes" })),
        sessionId: v.string().min(1).check(fitsIdBytes, { message: "An id is at most 128 bytes" }),
        threadId: v.id("threads"),
        valueId: v.string().min(1).check(fitsIdBytes, { message: "An id is at most 128 bytes" }),
    })
    .output(
        v.object({
            callId: v.optional(v.string()),
            reason: v.optional(v.union(v.literal("busy"), v.literal("ended"), v.literal("offline"), v.literal("outdated"), v.literal("unpaired"))),
            sent: v.boolean(),
        }),
    )
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;

        if (!(await ownHostThread(ctx, args.threadId, userId))) {
            throw new LunoraError("NOT_FOUND", "Thread not found");
        }

        const session = await sessionOfThread(ctx, args.threadId);

        if (!session || session.status === "ended" || String(session._id) !== args.sessionId) {
            return { reason: "ended" as const, sent: false };
        }

        if (!isOfferedValue(session.agentState, args.optionId, args.valueId)) {
            throw new LunoraError("BAD_REQUEST", "The agent did not offer that option.");
        }

        // A mode can grant standing permissions (edits, every tool, without asking), and a remote answer may only allow once or
        // decline: so a mode is changed on the computer, where the person sees what it grants. This is the set the desktop
        // refuses too (`setRemoteOption` in apps/desktop/src/acp/session.ts): a mode, an option filed under no category (it
        // cannot be shown not to be a mode), and an id the legacy mode state lists. Only other options change from here.
        const option = args.optionId === undefined ? undefined : session.agentState?.configOptions?.find((entry) => entry.id === args.optionId);
        const legacyMode = args.optionId !== undefined && session.agentState?.modes?.available.some((mode) => mode.id === args.optionId) === true;
        const isMode = option !== undefined && (option.category === undefined || option.category.toLowerCase() === "mode");

        if (args.optionId === undefined || legacyMode || isMode) {
            throw new LunoraError("BAD_REQUEST", "A mode is changed on the computer, not from here.");
        }

        // One change at a time: a double tap, or the phone and the web at once, finds the first still on its way.
        // Only a change to this session counts: an unanswered change to the agent the thread used before does not hold back this one.
        const queued = await countOpenCalls(
            ctx,
            session.deviceId,
            (open) =>
                open.toolName === "acp_set_config" &&
                open.threadId === args.threadId &&
                inputSessionOf(open.input) === session.hostSessionId &&
                !(open.status === "pending" && open.claimedAt === undefined && ctx.now - open.createdAt > ACP_CLAIM_WINDOW_MS),
            1,
        );

        if (queued > 0) {
            return { reason: "busy" as const, sent: false };
        }

        const call = await createAcpCall(
            ctx,
            {
                deviceId: session.deviceId,
                input: { sessionId: session.hostSessionId, valueId: args.valueId, ...(args.optionId !== undefined && { optionId: args.optionId }) },
                kind: "acp_set_config",
                threadId: args.threadId,
                userId,
            },
            ctx.now,
        );

        if ("error" in call) {
            const { error } = call;

            if (error === "offline" || error === "outdated") {
                return { reason: error, sent: false };
            }

            return { reason: error === "ineligible" ? ("unpaired" as const) : ("busy" as const), sent: false };
        }

        ctx.log.event("acp.set_host_option", { sent: true });

        return { callId: call.callId, sent: true };
    });

/**
 * The only reasons a clone shows: the fixed phrases the computer signs when it refuses or cannot make the clone (`acp_clone.rs`,
 * `acp_call.rs`, `apps/desktop/src/acp/clone.ts`). What else a failed call carries (git's own last lines, a relay's exception) can
 * quote the environment or a private address, so it is never shown, and neither is the call's input. What git said is read on the
 * computer into one of three of them (`apps/desktop/src/acp/clone.ts`, `gitFailure`).
 */
const CLONE_REASONS: ReadonlySet<string> = new Set([
    "a clone names a repository by its https address",
    "a clone runs on this computer, not on a server",
    "git did not finish the clone in time",
    "git is not installed on this computer",
    "git needs to be signed in on this computer, or the repository does not exist",
    "not approved on this computer",
    "that host is not one a clone may name",
    "the app's data folder is inside a shared folder, so the clone cannot be made safely",
    "the app's data folder is on another volume than the shared folder, so the clone cannot be moved in",
    "the app restarted before the clone finished, so the folder may or may not be there",
    "the clone's folder could not be created in the shared folder",
    "the clone's folder would not be inside the shared folder",
    "the clone's staging folder could not be made on this computer",
    "the clone could not be moved into the shared folder",
    "the clone was cancelled",
    "the repository was not found, or this computer's git may not read it",
    "the request was too close to its end to clone in time",
    "the shared folder changed while the clone ran",
    "the shared folder is not available on this computer",
    "this computer could not reach that host",
]);

/** The folder name is the repository's, which the parser limits to letters, digits and `-_.`. */
const FOLDER_EXISTS = /^a folder named [\w.-]{1,100} already exists in the shared folder$/u;

const OTHER_CLONE_REASON = "The computer could not clone that repository.";

const cloneReasonOf = (call: Pick<Doc<"deviceCalls">, "error" | "status">): string => {
    if (call.status === "expired") {
        return "The computer did not answer.";
    }

    const signed = (call.error ?? "").replace(REFUSAL_PREFIX, "").trim();

    if (signed.startsWith("git could not clone the repository")) {
        // Whatever follows the colon is git's own output.
        return "Git could not clone that repository.";
    }

    if (CLONE_REASONS.has(signed) || FOLDER_EXISTS.test(signed)) {
        return `${signed.charAt(0).toUpperCase()}${signed.slice(1)}.`;
    }

    return OTHER_CLONE_REASON;
};

/**
 * Asks the paired computer a thread's coding agent runs on to clone an https repository into a NEW folder inside the folder the
 * person already shared with that agent: the share is the consent, and the computer asks nothing more. The owner's own host thread
 * only, with its newest session open on this computer (a server reached over SSH is refused). `repo` is judged here
 * (`parseCloneRepo`) so a bad address costs no call, and the computer judges it again; the call carries the session's folder id and
 * the parsed address, nothing else. A clone does not start an agent or send it a turn, so the organization's cap is not checked: it
 * runs `git` on the owner's own computer, and no agent runs or approves anything. One at a time per thread (and per computer).
 */
// eslint-disable-next-line unicorn/name-replacements -- the name the web client calls (`api.acp.remote.cloneRepository`)
export const cloneRepository = authMutation
    .use(rateLimit("hosts/answer"))
    .input({ repo: v.string().check(fitsCloneUrlBytes, { message: "An address is at most 300 bytes" }), threadId: v.id("threads") })
    .output(
        v.object({
            callId: v.optional(v.string()),
            directory: v.optional(v.string()),
            reason: v.optional(
                v.union(
                    v.literal("busy"),
                    v.literal("ended"),
                    v.literal("invalid"),
                    v.literal("moving"),
                    v.literal("offline"),
                    v.literal("outdated"),
                    v.literal("unpaired"),
                ),
            ),
            sent: v.boolean(),
        }),
    )
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;

        const thread = await ownHostThread(ctx, args.threadId, userId);

        if (!thread) {
            throw new LunoraError("NOT_FOUND", "Thread not found");
        }

        // A locked chat takes no turn without its unlock proof, and a clone writes to the owner's computer from it just the same.
        if (isThreadLocked(thread)) {
            throw new LunoraError("FORBIDDEN", "Unlock this chat to clone a repository into it.");
        }

        const session = await sessionOfThread(ctx, args.threadId);

        if (!session || session.status === "ended") {
            return { reason: "ended" as const, sent: false };
        }

        // A chat that is being moved into its own worktree takes no clone: the folder it runs in is about to change.
        if (activeMove(session, ctx.now) !== undefined) {
            return { reason: "moving" as const, sent: false };
        }

        const repo = parseCloneRepo(args.repo);

        if (!repo) {
            return { reason: "invalid" as const, sent: false };
        }

        // From the primary: the pairing decides whether the computer is still the caller's and not a server.
        const device = await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: session.deviceId, userId } });

        if (!device || device.viaDeviceId !== undefined || device.transport === "ssh") {
            return { reason: "unpaired" as const, sent: false };
        }

        // One clone at a time in this thread: a double tap, or the phone and the web at once, finds the first still on its way.
        // A pending clone past its claim window can no longer be claimed, so it does not count.
        const queued = await countOpenCalls(
            ctx,
            session.deviceId,
            (open) =>
                open.toolName === "acp_clone" &&
                open.threadId === args.threadId &&
                !(open.status === "pending" && open.claimedAt === undefined && ctx.now - open.createdAt > ACP_CLAIM_WINDOW_MS) &&
                !(open.status === "pending" && ctx.now >= open.deadline),
            1,
        );

        if (queued > 0) {
            return { reason: "busy" as const, sent: false };
        }

        const call = await createAcpCall(
            ctx,
            { deviceId: session.deviceId, input: { folderId: session.folderId, repo: repo.url }, kind: "acp_clone", threadId: args.threadId, userId },
            ctx.now,
        );

        if ("error" in call) {
            const { error } = call;

            if (error === "offline" || error === "outdated") {
                return { reason: error, sent: false };
            }

            return { reason: error === "ineligible" ? ("unpaired" as const) : ("busy" as const), sent: false };
        }

        ctx.log.event("acp.clone_repository", { sent: true });

        return { callId: call.callId, directory: repo.directory, sent: true };
    });

/**
 * How a clone the caller asked for stands, for the web to show. Reads only the caller's own `acp_clone` call of this thread: any
 * other id, thread or kind, and a call already pruned, reads as `unknown`. A failed or unanswered clone carries a short phrase from
 * the fixed list the computer signs, never the call's input or git's own output.
 */
export const getHostClone = authQuery
    .input({ callId: v.string().max(MAX_LENGTH.id), threadId: v.id("threads") })
    .output(v.object({ reason: v.optional(v.string()), state: v.union(v.literal("done"), v.literal("failed"), v.literal("running"), v.literal("unknown")) }))
    .query(async ({ args, ctx }) => {
        const callId = ctx.db.normalizeId("deviceCalls", args.callId);
        const call = callId
            ? await ctx.db.deviceCalls.findFirst({ where: { _id: callId, threadId: args.threadId, toolName: "acp_clone", userId: ctx.user.userId } })
            : null;

        if (!call) {
            return { state: "unknown" as const };
        }

        if (call.status === "completed") {
            return { state: "done" as const };
        }

        if (call.status === "pending" || call.status === "claimed") {
            return { state: "running" as const };
        }

        return { reason: cloneReasonOf(call), state: "failed" as const };
    });

/** Whether this cancel call, still open, already names this clone: a second press does not queue a second one. */
const cancelsClone = (call: Doc<"deviceCalls">, cloneCallId: string): boolean => {
    try {
        return call.toolName === "acp_cancel" && (JSON.parse(call.input) as { turnId?: unknown }).turnId === cloneCallId;
    } catch {
        return false;
    }
};

/**
 * Asks the computer to stop a clone this caller started and that is still open. The computer finds the clone by its call id, which
 * rides in the stop command where a turn's id would (`acp/lib/finish.ts` sends the same command for a turn): a clone has no turn, so an
 * app that does not know this finds nothing by that id and does nothing, and the clone ends as it would have. This never says the clone
 * stopped: the answer of the clone itself, read through `getHostClone`, does. The owner's own host thread and own clone call only; one
 * already ended, another's or unknown reads as `done`. A cancel waits for no one, as Stop does, and a second press while the first is
 * on its way queues nothing.
 */
export const cancelHostClone = authMutation
    .use(rateLimit("hosts/answer"))
    .input({ callId: v.string().max(MAX_LENGTH.id), threadId: v.id("threads") })
    .output(v.object({ reason: v.optional(v.union(v.literal("busy"), v.literal("done"), v.literal("unpaired"))), sent: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const thread = await ownHostThread(ctx, args.threadId, userId);

        if (!thread) {
            throw new LunoraError("NOT_FOUND", "Thread not found");
        }

        const callId = ctx.db.normalizeId("deviceCalls", args.callId);
        const call = callId ? await ctx.db.deviceCalls.findFirst({ where: { _id: callId, threadId: args.threadId, toolName: "acp_clone", userId } }) : null;

        // A clone nobody claimed within the claim window can no longer start: only its expiry is left to run, as `cloneRepository` counts it.
        const lapsed = call?.status === "pending" && call.claimedAt === undefined && ctx.now - call.createdAt > ACP_CLAIM_WINDOW_MS;

        if (!call || (call.status !== "claimed" && call.status !== "pending") || ctx.now >= call.deadline || lapsed) {
            return { reason: "done" as const, sent: false };
        }

        // The stop names a session of the computer the clone is on: after a switch to another computer the newest session of the chat is not.
        const session = await ctx.db.acpSessions.findFirst({ where: { deviceId: call.deviceId, threadId: args.threadId } });

        if (!session) {
            return { reason: "unpaired" as const, sent: false };
        }

        // A stop nobody claimed within its claim window can no longer be claimed, so it does not stand in for a new one; one whose lease
        // lapsed (claimed once) is claimed again.
        const queued = await countOpenCalls(
            ctx,
            call.deviceId,
            (open) =>
                !(open.status === "pending" && open.claimedAt === undefined && ctx.now - open.createdAt > ACP_CLAIM_WINDOW_MS) &&
                cancelsClone(open, args.callId),
            1,
        );

        if (queued > 0) {
            return { sent: true };
        }

        const result = await createAcpCancelCall(
            ctx,
            // No title is signed into it: the computer writes the envelope to its audit log, and the chat may be locked by the time it arrives.
            { deviceId: call.deviceId, hostSessionId: session.hostSessionId, threadId: args.threadId, turnId: args.callId, userId, withoutTitle: true },
            ctx.now,
        );

        if ("error" in result) {
            return { reason: result.error === "busy" ? ("busy" as const) : ("unpaired" as const), sent: false };
        }

        ctx.log.event("acp.cancel_clone", { sent: true });

        return { sent: true };
    });
