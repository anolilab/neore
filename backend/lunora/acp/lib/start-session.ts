import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { setThreadHost } from "../../agent/table-writes";
import { createAcpCall, type AcpCallResult } from "../../devices/lib/acp-call";
import { type DeviceTaintSource, mergeTaint } from "../../devices/lib/taint";
import { isAskingStartCapable, isStartModelCapable } from "../../devices/lib/state";
import { TAINT_VERSION } from "../../devices/lib/taint-version";
import { ORIGIN_TAINT, type TurnOrigin } from "./origin";
import { sessionOfThread } from "./sessions";
import { carriedModel, type StartModel } from "./start-model";
import { type WorktreeAsk, worktreeStartFor } from "./worktree";

/**
 * Opens a session for a host thread on a computer that offered the (agent, folder) pair: the `starting` session row and
 * the signed `acp_start` (acp-agent-host.md §3, §4.1). The caller has checked the offer; Rust checks it again.
 * Shared by `startHostSession` and the creation of a host worker, so there is one way to start an agent on a host.
 * A refusal can leave the session row written: the caller throws to roll it back, or ends the session itself.
 */
export const openHostSession = async (
    ctx: MutationCtx,
    args: {
        /** An agent asked for the session, not the person: it opens in the mode in which its agent asks them. Every later session of the thread does too, whatever is passed here. */
        asks?: boolean;
        device: Doc<"devices">;
        /** The send to several agents this chat is one of (`acpSessions.fanOutId`). A later session of the thread keeps it, whatever is passed here. */
        fanOutId?: string;
        /** The chat the fork is of, recorded on the session until its agent says whether it forked (`acpSessions.forkSourceThreadId`). */
        forkOfThreadId?: Id<"threads">;
        /** The agent's own session id this session asks the computer to fork (a new session that continues it); the source is left as it is. */
        forkSessionId?: string;
        hostSessionId: string;
        /** The model the chat is started for. A later session of the agent in this chat is on the one it was on last, whatever is passed here. */
        model?: StartModel;
        /** The agent's own session id this one asks the computer to load again (harness switch S4). */
        nativeSessionId?: string;
        offer: NonNullable<Doc<"devices">["acpOffers"]>[number];
        /** With `worktree`: the session runs there or not at all, as each of several agents with one message does. */
        onlyInWorktree?: boolean;
        /** The API key that asked for the start, if one did (`origin.ts`). */
        origin: TurnOrigin | undefined;
        /** What the session is handed, or forks, holds what an API key wrote. What the session before it in the chat holds is read off that one, whatever is passed here. */
        originPrompted: boolean;
        /** With `nativeSessionId`: the session to load is the one Neore itself had open when the app stopped (`session-resume.ts`), on a computer that knows the key. */
        resumed?: boolean;
        /** What the agent is handed when it takes over, kept on the session for every prompt it is sent. */
        taintedBy?: ReadonlyArray<DeviceTaintSource>;
        threadId: Id<"threads">;
        userId: string;
        /**
         * The session asks for a worktree of its own (a start the project asked for, a fork of a thread that has one). A thread that already had one asks again
         * whatever is passed here, so this is only how a thread GETS one. A computer that cannot make it refuses the start before anything is written.
         */
        worktree?: WorktreeAsk;
    },
    now: number,
): Promise<AcpCallResult> => {
    const { device, forkOfThreadId, forkSessionId, hostSessionId, nativeSessionId, offer, threadId, userId } = args;
    const resumed = args.resumed === true && nativeSessionId !== undefined && forkSessionId === undefined;
    const handed = mergeTaint(args.taintedBy);
    const previous = await sessionOfThread(ctx, threadId);
    const fanOutId = previous?.fanOutId ?? args.fanOutId;
    const model = (await carriedModel(ctx, threadId, offer.agentKey)) ?? args.model;

    const asks = args.asks === true || previous?.asks === true;

    // An older app would open the agent in a mode of its own, which can decide by itself.
    if (asks && !isAskingStartCapable(device)) {
        return { error: "outdated" };
    }

    // An older app would start the agent on its default model without a word.
    if (model !== undefined && !isStartModelCapable(device)) {
        return { error: "outdated" };
    }

    // Before the row: a refusal leaves nothing behind, and a start that needs a worktree is never sent without its key.
    const worktree = await worktreeStartFor(ctx, {
        ...(args.worktree !== undefined && { ask: args.worktree }),
        device,
        folderId: offer.folderId,
        only: fanOutId !== undefined || args.onlyInWorktree === true,
        ...(fanOutId !== undefined && { run: fanOutId }),
        threadId,
    });

    // The thread's files were restored since its agent last took a prompt: the next session of the same thread (a switch of agent, a clear) is owed the notice too.
    const restoreNoticeOwed = previous?.restoreNoticePending === true;

    // Goes where the taint goes: a session that is handed nothing of the one before it (`/clear`) holds nothing a key sent. A start by a key holds nothing of it
    // yet either: its prompt says so (`queueHostTurn`).
    const originPrompted = args.originPrompted || (previous?.originPrompted === true && handed.length > 0);
    // Signed into the start too: the computer knows a session of its own that a key wrote to, and nothing of a conversation that comes from elsewhere.
    const taintedBy = mergeTaint(handed, originPrompted ? ORIGIN_TAINT : undefined);

    // lunora-advisor-exempt owner_field_from_args_not_auth -- a helper, not a procedure: `userId` is the owner each caller checked the device and thread against (`startHostSessionFor` takes `ctx.user.userId`)
    await ctx.db.insert("acpSessions", {
        agentKey: offer.agentKey,
        agentLabel: offer.agentLabel,
        ...(asks && { asks: true }),
        // A fork's session says in its first open whether the agent forked: turns wait for it (`sendToHostFor`).
        ...(forkSessionId !== undefined && { awaitingForkResult: true }),
        createdAt: now,
        deviceId: device._id,
        ...(fanOutId !== undefined && { fanOutId }),
        folderId: offer.folderId,
        folderLabel: offer.folderLabel,
        ...(forkSessionId !== undefined && forkOfThreadId !== undefined && { forkSourceThreadId: forkOfThreadId }),
        hostSessionId,
        ...(originPrompted && { originPrompted: true }),
        ...(model !== undefined && { model }),
        // Kept on the row so the agent's `session_open` can be checked against it: a session that opens under another id did
        // not load this one.
        ...(nativeSessionId !== undefined && { nativeSessionId }),
        // The computer marks a session it restores or forks as one whose requests only its own window may allow (`device-core`
        // `acp_prepare`): the row says so too, so the web and the phone are not offered an allow it would refuse.
        // A chat that goes on in its own session is told apart, on both sides: its requests may be allowed from another device too.
        ...((forkSessionId !== undefined || nativeSessionId !== undefined) && (resumed ? { resumed: true } : { restored: true })),
        ...(restoreNoticeOwed && { restoreNoticePending: true }),
        ...(args.origin !== undefined && { startedForOrigin: true }),
        status: "starting",
        ...(taintedBy.length > 0 && { taintedBy }),
        taintVersion: TAINT_VERSION,
        threadId,
        updatedAt: now,
        userId,
        ...(worktree !== undefined && { worktreeId: worktree.id }),
    });

    const call = await createAcpCall(
        ctx,
        {
            deviceId: device._id,
            input: {
                agentKey: offer.agentKey,
                ...(asks && { asks: true }),
                folderId: offer.folderId,
                // Not kept on the row: a fork opens under an id of its own, and the row's `nativeSessionId` is the id a load must come back as.
                ...(forkSessionId !== undefined && { forkSessionId }),
                ...(model !== undefined && { model: { optionId: model.optionId, valueId: model.valueId } }),
                ...(nativeSessionId !== undefined && { nativeSessionId }),
                ...(resumed && { resumed: true }),
                sessionId: hostSessionId,
                threadId: threadId as string,
                ...(worktree !== undefined && { worktree }),
            },
            kind: "acp_start",
            origin: args.origin,
            // The computer marks the session at its start, so a prompt typed there before the first send is judged as the session is.
            taintedBy,
            threadId,
            userId,
        },
        now,
    );

    // Only a start that was sent: the row of a refused one may be taken back (`openHostSessionOrNone`), and the chat stays where it was.
    if (!("error" in call)) {
        await setThreadHost(ctx.db, threadId, { agentKey: offer.agentKey, agentLabel: offer.agentLabel, deviceId: device._id });
    }

    return call;
};

/** Opens a session as {@link openHostSession} does, for a caller that goes on after a refusal: the row of a refused start is taken back, or it would stand as the chat's newest session. */
export const openHostSessionOrNone = async (ctx: MutationCtx, args: Parameters<typeof openHostSession>[1], now: number): Promise<AcpCallResult> => {
    const call = await openHostSession(ctx, args, now);

    if ("error" in call) {
        const refused = await ctx.db.acpSessions.findFirst({ where: { deviceId: args.device._id, hostSessionId: args.hostSessionId } });

        if (refused) {
            await ctx.db.delete("acpSessions", refused._id);
        }
    }

    return call;
};
