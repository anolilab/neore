/**
 * `POST /hosts/send` — a message into a coding-agent thread from the web or the phone (acp-agent-host.md
 * §4.6). The caller's bearer token names the owner; the body is `{ requestId, threadId, text, unlockProof? }`.
 *
 * {@link sendToHost} stores everything in one mutation and returns before anything reaches the computer: the
 * prompt as the user's message, the stream the turn will write (`accepted`), and the signed `acp_send` call. If
 * the phone dies after its request, the rows exist and the computer still gets the call; on relaunch the phone
 * reads the stream's state and replays nothing. A retry of the same `requestId` finds the first try, not a second turn.
 *
 * Unlike a cloud turn there is no agent to schedule here: the computer runs it and posts its output to
 * `/hosts/ingest`. The reply is saved by the turn's end (`acp/lib/finish.ts`), not by a pending row written now.
 */
import type { HttpActionCtx, Infer } from "lunorash/server";
import { v } from "lunorash/server";

import { followUpControl } from "@neore/ai/capabilities";
import { stripHiddenText } from "@neore/ai/utils";

import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { isUnlockProofValid } from "../agent/thread-passcode";
import { getCurrentUserInternal } from "../auth/lib/helper";
import { requestSignIn, requestSignInIsGrant } from "../auth/lib/request-sign-in";
import { createStreamToken } from "../chat/streaming/persistent/stream-token";
import { extractText } from "../agent/shared";
import { isKeyPrompt, messageCarriesAppWrittenText, promptOriginOf } from "../chat/lib/attached-text";
import { type DeviceTaintSource, mergeTaint } from "../devices/lib/taint";
import { mergeNotTypedMarks, type NotTypedMarks, notTypedMarksOfDraftFrom, notTypedMarksOfMessage, parseNotTypedDraft } from "../lib/not-typed-text";
import { vNotTypedMarks } from "../lib/not-typed-text-validator";
import { claimedAtOf, claimOnce, claimRow, recordClaimResult } from "../lib/claim-once";
import { checkRateLimit, getUserTier } from "../lib/rate-limiter";
import { patchRow } from "../lib/patch";
import { isThreadLocked } from "../lib/thread-lock";
import { MAX_LENGTH } from "../lib/validators";
import { isWorkerThread } from "../sub-agents/worker-thread";
import { readCappedBody } from "./http";
import { isGivenUpNow } from "./lib/retire-marker";
import { liveHostStream } from "./lib/waiting-requests";
import { isHostRunThread } from "./lib/host-thread";
import { isCodex, ORIGIN_TAINT, type TurnOrigin } from "./lib/origin";
import { hostContextForTurn } from "./lib/host-context-send";
import { activeMove } from "./lib/move-marker";
import { hasOpenFileWork } from "./lib/open-calls";
import { RESTORE_NOTICE } from "./lib/restore-notice";
import { editTargetOf } from "./lib/edit-target";
import { rerunPromptOf } from "./lib/stopped-turn";
import { hostOrganizationOf, hostOrganizationRefusalCode } from "./lib/organization-cap";
import { awaitingReattach, owedHandoffOf } from "./lib/pending-handoff";
import { goesOnWithKeysPrompt, handsOverKeysPrompt } from "./lib/codex-keys";
import { queueHostTurn } from "./lib/send-turn";
import { queueHostSteer } from "./lib/steer-turn";
import { reopenableSession, sessionOfThread } from "./lib/sessions";
import { forkStartLapsed, hasUndecidedFork } from "./lib/undecided-fork";
import { FORK_CLAIM_TTL_MS, MAX_SEND_CHARS } from "./lib/constants";
import { settleForkFallback } from "./lib/fork-fallback";
import { reopenEndedSession } from "./lib/session-reopen";

/** How many of a thread's latest streams a retry looks through for its own; a turn is one stream, and a day holds few. */
const DUPLICATE_SCAN_STREAMS = 50;
/** A year, as a saved cloud send keeps its claim (`CHAT_START_SAVED_TTL_MS`): the phone holds a message whose answer was lost until its person resends it, however late. */
const SEND_CLAIM_TTL_MS = 365 * 24 * 60 * 60 * 1000;

/** A prompt of {@link MAX_SEND_CHARS} characters is at most four bytes each; the rest of the body is three short fields. */
const MAX_SEND_BODY_BYTES = 130_000;

/** What a send says when the prompt it goes back to may not be: a chat being copied is told as `busy`, which is what it is until the copy ends. */
const EDIT_REFUSALS = { earlier_session: "earlier_session", fork_copying: "busy", not_found: "not_found" } as const;

const vSendResult = v.union(
    v.object({ messageId: v.string(), outcome: v.literal("sent"), streamId: v.string() }),
    v.object({ callId: v.optional(v.string()), messageId: v.optional(v.string()), outcome: v.literal("duplicate"), streamId: v.optional(v.string()) }),
    // Words added to the turn that runs: a signed call went to the computer, and nothing else was written (`lib/steer-turn.ts`).
    v.object({ callId: v.string(), outcome: v.literal("steered") }),
    v.object({
        outcome: v.union(
            v.literal("busy"),
            v.literal("context_unsupported"),
            v.literal("earlier_session"),
            v.literal("fork_pending"),
            v.literal("key_codex_refused"),
            v.literal("left_organization"),
            v.literal("locked"),
            v.literal("moving"),
            v.literal("not_allowed"),
            v.literal("not_found"),
            v.literal("offline"),
            v.literal("outdated"),
            v.literal("rate_limited"),
            v.literal("session_ended"),
            v.literal("session_starting"),
            v.literal("too_large"),
            v.literal("turn_not_running"),
            v.literal("turn_running"),
            v.literal("worker_thread"),
        ),
    }),
);

export type SendResult = Infer<typeof vSendResult>;

export interface SendToHostInput {
    /** The app built the text (the pull-request guide's prompt): saved as no typing of the person's (`queueHostTurn`). */
    appWritten?: boolean;
    /** An edit or a resend of an earlier prompt of this thread: the new prompt is saved beside it, and becomes the leaf. */
    fromMessageId?: string;
    /** The turn may carry the person's account guidance (`lib/host-context-send.ts`): their own send, the pull-request guide's and the work on an issue, unless an admin is acting as them. */
    hostContext?: boolean;
    /** An admin acting as the person sends it: said here for a prompt the app wrote, which carries no mark. */
    impersonated?: boolean;
    /** A job sends the person's prompt again, with nobody there: still their words, but their Auto lifts nothing in its turn. */
    isUnwatched?: boolean;
    /** The marks of text the person did not type, saved on the prompt. */
    notTyped?: NotTypedMarks;
    /** The caller's verified active organization, unset in the personal space. A thread filed under one is capped by that one. */
    organizationId?: string;
    /** The API key that sends it, if one does (`lib/origin.ts`): said by every caller, since a key's prompt sent without it would be the person's. */
    origin: TurnOrigin | undefined;
    /** Nothing but what the owner typed, and commands they picked from the agent's list, is in the text (`lib/send-turn.ts`). */
    own?: boolean;
    plan: "free" | "premium";
    requestId: string;
    /** Add the text to the turn that runs instead of starting one (`lib/steer-turn.ts`): refused as `turn_not_running` when none does. */
    steer?: boolean;
    /** Untrusted content the text carries; signed into the call so the computer never offers "Always allow" for the turn. */
    taintedBy?: ReadonlyArray<DeviceTaintSource>;
    text: string;
    threadId: string;
    /** The owner typed the text and is sending it now. Never set by a job, a retry or anything the app wrote. */
    typed?: boolean;
    /** The owner's passcode proof for a locked chat. */
    unlockProof?: string;
    userId: string;
}

/**
 * The steer of {@link sendToHostFor}: the same guards as a send (the owner's, the worker thread's, the lock, the organization's cap, a fork still undecided, a move, the rate
 * limit), then one signed call that names the running turn. A retry of the same `requestId` finds the first try. Nothing about the thread changes here.
 */
const steerHostFor = async (
    ctx: MutationCtx,
    args: {
        key: string;
        organizationId?: string;
        plan: "free" | "premium";
        taintedBy?: ReadonlyArray<DeviceTaintSource>;
        text: string;
        thread: Doc<"threads">;
        threadId: Id<"threads">;
        unlockProof?: string;
        userId: string;
    },
): Promise<SendResult> => {
    const { key, text, thread, threadId, userId } = args;
    const { now } = ctx;

    // A retry after a lost answer finds the first call: its id is what the composer tracks, so a call that never reaches the computer still gives the words back.
    const taken = await claimRow(ctx, "host-send", key);

    if (taken !== null) {
        return { outcome: "duplicate" as const, ...(taken.result !== undefined && taken.result !== "" && { callId: taken.result }) };
    }

    if (await isWorkerThread(ctx, threadId)) {
        return { outcome: "worker_thread" as const };
    }

    if (isThreadLocked(thread) && !(await isUnlockProofValid(ctx.db, thread, userId, args.unlockProof, now))) {
        return { outcome: "locked" as const };
    }

    const refused = await hostOrganizationRefusalCode(ctx, hostOrganizationOf(thread, args.organizationId), userId);

    if (refused) {
        return { outcome: refused };
    }

    const session = await sessionOfThread(ctx, threadId);

    if (await hasUndecidedFork(ctx, threadId)) {
        return { outcome: "fork_pending" as const };
    }

    if (!session || session.status === "ended") {
        return { outcome: "session_ended" as const };
    }

    // Only an agent the computer reported as taking words into a turn (`followUp: steer`, which its own switch and arm decide): any other is sent the text the
    // ordinary way, since a steer it cannot take would be queued behind the turn, which `turn_running` exists to prevent.
    if (followUpControl(session.capabilities) !== "steer") {
        return { outcome: "turn_not_running" as const };
    }

    if (activeMove(session, now) !== undefined) {
        return { outcome: "moving" as const };
    }

    // Words about to be sent are not marked as typed here: the turn's own prompt carries the marks, and a steer saves no message.
    const limited = await checkRateLimit(ctx, `hosts/send:${args.plan}`, { key: userId });

    if (!limited.ok) {
        return { outcome: "rate_limited" as const };
    }

    const queued = await queueHostSteer(ctx, { session, taintedBy: args.taintedBy, text, threadId, userId }, now);

    if ("error" in queued) {
        const outcomes = {
            busy: "busy",
            context_unsupported: "context_unsupported",
            ineligible: "session_ended",
            input_too_large: "too_large",
            offline: "offline",
            outdated: "outdated",
            turn_not_running: "turn_not_running",
        } as const;

        return { outcome: outcomes[queued.error] };
    }

    await claimOnce(ctx, "host-send", key, SEND_CLAIM_TTL_MS, userId);

    const claimedAt = await claimedAtOf(ctx, "host-send", key);

    if (claimedAt !== null) {
        await recordClaimResult(ctx, "host-send", key, claimedAt, queued.callId);
    }

    return { callId: queued.callId, outcome: "steered" as const };
};

/** The body of {@link sendToHost}, callable from a mutation that sends a prompt as part of its own write. */
export const sendToHostFor = async (ctx: MutationCtx, args: SendToHostInput): Promise<SendResult> => {
    const { requestId, userId } = args;
    // Every caller passes through here (the HTTP action, and the pull-request guide, whose text carries third-party content),
    // so the hidden-character strip is applied once, here, for all of them.
    const { text } = stripHiddenText(args.text);
    const { now } = ctx;
    const key = `${userId}:${requestId}`;
    const threadId = ctx.db.normalizeId("threads", args.threadId);
    let thread = threadId ? await ctx.db.threads.findFirst({ where: { _id: threadId } }) : null;

    // A host thread is the owner's alone: anyone else's, a cloud thread and a missing one read the same.
    if (!threadId || !thread || thread.userId !== userId || thread.deleted === true || !isHostRunThread(thread)) {
        return { outcome: "not_found" as const };
    }

    if (args.steer === true) {
        return await steerHostFor(ctx, {
            key,
            organizationId: args.organizationId,
            plan: args.plan,
            taintedBy: args.taintedBy,
            text,
            thread,
            threadId,
            unlockProof: args.unlockProof,
            userId,
        });
    }

    const claimedAt = await claimedAtOf(ctx, "host-send", key);

    if (claimedAt !== null) {
        // The claim is taken last, in the transaction that made the stream: the newest stream at or before it is
        // this request's, however many turns the thread has had since.
        const { page } = await ctx.db.persistentStreams.findMany({
            limit: DUPLICATE_SCAN_STREAMS,
            orderBy: [{ _creationTime: "desc" }],
            where: { producer: "host", threadId },
        });
        const first = page.find((stream) => stream._creationTime <= claimedAt);

        return { outcome: "duplicate" as const, ...(first && { messageId: first.messageId, streamId: first._id as string }) };
    }

    // A worker's thread takes a turn only through `dispatchToWorker`: a prompt sent here would run with no run behind it.
    if (await isWorkerThread(ctx, threadId)) {
        return { outcome: "worker_thread" as const };
    }

    // A locked chat takes a new message only with a live proof of its passcode. This comes after the duplicate
    // check, so the retry of a message that went out before the lock is still told so.
    if (isThreadLocked(thread) && !(await isUnlockProofValid(ctx.db, thread, userId, args.unlockProof, now))) {
        return { outcome: "locked" as const };
    }

    // Read at every turn: the owner may have left the organization, or it may have tightened its cap, since the agent started.
    const refused = await hostOrganizationRefusalCode(ctx, hostOrganizationOf(thread, args.organizationId), userId);

    if (refused) {
        return { outcome: refused };
    }

    let session = await sessionOfThread(ctx, threadId);

    // A fork of this chat is waiting for its agent to say whether it forked its session: a turn sent here now would be in the source's
    // session before the fork is decided, and the fork would hold it while its chat does not show it.
    if (await hasUndecidedFork(ctx, threadId)) {
        return { outcome: "fork_pending" as const };
    }

    // A fork's chat exists before its session does (the history is copied in first): a prompt now would land among the copied rows. Only
    // while the fork can still be finished: `openHostFork` refuses once its claim lapsed, so a chat its action never gave a session to
    // (cut off between the two halves) answers as one with no session instead of waiting for good.
    if (
        !session &&
        now - thread._creationTime < FORK_CLAIM_TTL_MS &&
        (await ctx.db.threadRelationships.findFirst({ where: { branchType: "branch", threadId } })) !== null
    ) {
        return { outcome: "session_starting" as const };
    }

    // A session that ended with a mark that lets its chat go on (`sessions.ts#isReopenMarked`) leaves the chat with no live session, so this message opens a
    // fresh one (`reopenEndedSession`). A fork's chat holds none of the copied history in any session, so its new session carries it. That waits for the turn guards below, so a send
    // answered `turn_running` or `rate_limited` queues no start and settles nothing. A session whose computer was removed is not reopenable and is
    // refused below as ended.
    const reopens = await reopenableSession(ctx, session);

    // One whose folder is being removed, since another chat of its message was kept, takes none until that is over, whatever mark it carries.
    if (!session || (session.status === "ended" && !reopens) || isGivenUpNow(session, now)) {
        return { outcome: "session_ended" as const };
    }

    // The chat is being moved into a worktree of its own: a prompt now would be in the session that is about to end. Judged before anything that answers `busy`.
    if (activeMove(session, now) !== undefined) {
        return { outcome: "moving" as const };
    }

    // A fork's agent has not said yet whether it forked: if it did not, a summary of the copied history goes with the first prompt, and a
    // prompt taken before that report would be saved ahead of the divider that marks it (`acp/lib/fork-fallback.ts`).
    // A restored fork (`offline`) keeps the wait, but only while its start can still be answered: once that lapsed the agent will not open.
    if (!reopens && session.awaitingForkResult === true) {
        if (session.status === "starting" || !(await forkStartLapsed(ctx, session, now))) {
            return { outcome: "session_starting" as const };
        }

        // The start lapsed with no report: the agent never opened, so it holds none of the copied history, as one that did not fork. It is
        // settled as that (the divider, the handoff and the taint the first turn carries), and both rows are read again since the turn is
        // built from what the settlement wrote.
        await settleForkFallback(ctx, session, now);
        session = await sessionOfThread(ctx, threadId);
        thread = await ctx.db.threads.findFirst({ where: { _id: threadId } });

        if (!session || !thread) {
            return { outcome: "session_ended" as const };
        }
    }

    // The agent was asked to load its own saved session and has not said whether it did. If it fails, the conversation
    // has to go with the first prompt (`pendingHandoffOf`): a prompt saved before that would end the wait for it.
    if (session.status === "starting" && (await awaitingReattach(ctx, thread))) {
        return { outcome: "session_starting" as const };
    }

    // One turn at a time from here: a second prompt would queue on the computer behind a turn nobody can stop from the thread.
    if (await liveHostStream(ctx, threadId)) {
        return { outcome: "turn_running" as const };
    }

    // A commit or a restore of this chat's files is on its way on this computer: a turn that edits them meanwhile would be committed and pushed with the
    // commit, or read and write the files the restore replaces.
    if (await hasOpenFileWork(ctx, session.deviceId, threadId, now)) {
        return { outcome: "busy" as const };
    }

    // The chat goes on in a new session after the app stopped (`session-resume.ts`): every earlier prompt was sent to the one that is over, so none can be
    // changed in the new one. Said now, before a session is opened for it, not on the try after.
    if (reopens && session.stoppedBy !== undefined && args.fromMessageId !== undefined) {
        return { outcome: "earlier_session" as const };
    }

    // An edit or a resend goes back to an earlier prompt of the newest session; judged here, before the rate limit and before anything is written.
    const target = args.fromMessageId === undefined ? undefined : await editTargetOf(ctx, thread, session, args.fromMessageId);

    if (target !== undefined && target.outcome !== "ok") {
        return { outcome: EDIT_REFUSALS[target.outcome] };
    }

    // The prompt an edit, a resend or a "Run it again" begins from.
    const sentAgain = target?.outcome === "ok" ? target.row : await rerunPromptOf(ctx, requestId, userId);

    // Codex takes neither a key's own message nor the person's that brings a key's words back (`lib/codex-keys.ts`).
    const repeatsKeys =
        args.origin === undefined && (await goesOnWithKeysPrompt(ctx, { parentMessageId: target?.parentId, sentAgain, session, text, threadId }));

    // A new session with no saved one to load is handed the chat, so one with a key's prompt in it gets none started.
    const wouldBeHandedKeys = reopens && session.nativeSessionId === undefined;

    // Before the rate limit and any reopen: such a message starts no agent.
    if (
        isCodex(session.agentKey, session.agentLabel) &&
        (args.origin?.kind === "api_key" || repeatsKeys || (wouldBeHandedKeys && (await handsOverKeysPrompt(ctx, thread))))
    ) {
        return { outcome: "key_codex_refused" as const };
    }

    const limited = await checkRateLimit(ctx, `hosts/send:${args.plan}`, { key: userId });

    if (!limited.ok) {
        return { outcome: "rate_limited" as const };
    }

    // Every start refusal is judged here, with no write before it; the guards above already held, so a refused reopen costs only the send's
    // rate-limit slot, as a refused `queueHostTurn` does. A reopen that is accepted but whose turn `queueHostTurn` then refuses (`busy`) keeps the
    // new session and its queued start: the failed session's id is in the new session's key, so if that start fails too, a retry of the same request
    // opens another session instead of being told this one is still starting.
    if (reopens) {
        const reopened = await reopenEndedSession(ctx, { origin: args.origin, requestId, session, thread }, now);

        if ("outcome" in reopened) {
            return { outcome: reopened.outcome };
        }

        // The new session was asked to load the agent's saved one and has not said whether it did: a prompt saved now would end the wait for the handoff
        // a failed load needs. The reopen stays; the message waits in the client's queue as it does for any session that is opening, and goes once it has opened.
        if (reopened.awaitingLoad === true) {
            return { outcome: "session_starting" as const };
        }

        // Both rows are read again: the turn is built from the divider, handoff and taint the settlement wrote.
        session = reopened.session;
        thread = await ctx.db.threads.findFirst({ where: { _id: threadId } });

        if (!session || !thread) {
            return { outcome: "session_ended" as const };
        }
    }

    // The first prompt after a switch carries what the agent is taking over (harness-switch.md, S3); the saved
    // message is the user's own words alone. A prompt too long for the call with it is refused, never cut.
    // The handoff is earlier conversation, sent ahead of the prompt: it is cleaned the same way.
    const owed = await owedHandoffOf(ctx, thread);
    const handoff = owed === undefined ? undefined : stripHiddenText(owed.text).text;
    // Turns with a key's prompt among them go to no Codex, and a computer that knows one under another name is told (`keyWords`).
    const handsOverKeys = owed?.hasTurns === true && (await handsOverKeysPrompt(ctx, thread));

    if (handsOverKeys && isCodex(session.agentKey, session.agentLabel)) {
        return { outcome: "key_codex_refused" as const };
    }

    // Files were put back from a checkpoint since the agent's last turn: ONE fixed notice rides this prompt, joined after any handoff. Together they count
    // against the call's input cap, which refuses the send (`too_large`), never cuts either. It is cleared when the agent opens this turn (`ingest.ts`).
    const restoreNotice = session.restoreNoticePending === true ? RESTORE_NOTICE : undefined;
    // After every check above, and only now: the read is skipped for any computer that does not take guidance. A turn the guard refuses
    // below wrote nothing, so the session's stamp is not moved by it.
    const context = args.hostContext === true ? await hostContextForTurn(ctx, { session, thread, userId }, now) : undefined;
    // An edit, a resend or a "Run it again" of what an API key wrote: the person's own act, and still the key's words.
    const isEdit = target?.outcome === "ok";
    const sentAgainFrom = args.origin === undefined ? promptOriginOf(sentAgain?.message as Parameters<typeof promptOriginOf>[0]) : undefined;
    const wasOwn = sentAgain?.typedHere === true || sentAgain?.ownHere === true;
    const claimsOwn = args.own === true || args.typed === true;
    // An edit can keep any word of the prompt it replaces. A prompt sent again as it was says for itself whose it is.
    const isSameAgain = wasOwn && extractText(sentAgain?.message as Parameters<typeof extractText>[0]) === text;
    const own = isEdit ? claimsOwn && wasOwn : claimsOwn || isSameAgain;
    const queued = await queueHostTurn(
        ctx,
        {
            appWritten: args.appWritten,
            context,
            handoff,
            impersonated: args.impersonated,
            isUnwatched: args.isUnwatched,
            // Signed for the computer, which may know the agent as Codex where its name here does not.
            keyWords: repeatsKeys || (args.origin === undefined && handsOverKeys),
            // An edit keeps the marks of the prompt it replaces (`lib/not-typed-text.ts`).
            marks: mergeNotTypedMarks(
                args.notTyped ?? {},
                isEdit ? notTypedMarksOfMessage(target.row.message as { content?: unknown; role?: unknown }) : {},
                // A prompt the app wrote (an issue's, a pull request's) is not the person's once they changed a word of it, as on its re-run (`promptOfTurn`).
                isEdit && messageCarriesAppWrittenText(target.row.message as Parameters<typeof messageCarriesAppWrittenText>[0])
                    ? { draft: "assistantText" }
                    : {},
            ),
            // What a key wrote in a cloud chat, or a task it made, names no key (`sentAgainFrom`): the new prompt keeps the outside agent's mark instead.
            ofKey: sentAgainFrom === undefined && isKeyPrompt(sentAgain?.message as Parameters<typeof isKeyPrompt>[0]),
            origin: args.origin,
            own,
            parentMessageId: target?.outcome === "ok" ? target.parentId : undefined,
            restoreNotice,
            ...(sentAgainFrom !== undefined && { sentAgainFrom }),
            session,
            // Whoever sends it, the text is a stranger's.
            taintedBy: mergeTaint(args.taintedBy, sentAgainFrom === undefined ? undefined : ORIGIN_TAINT),
            text,
            threadId,
            // An edit of a prompt that was not typed can keep any of its words.
            typed: args.typed === true && (target?.outcome !== "ok" || target.row.typedHere === true),
            userId,
        },
        now,
    );

    if ("error" in queued) {
        const outcomes = {
            busy: "busy",
            context_unsupported: "context_unsupported",
            ineligible: "session_ended",
            input_too_large: "too_large",
            offline: "offline",
            outdated: "outdated",
        } as const;

        return { outcome: outcomes[queued.error] };
    }

    await claimOnce(ctx, "host-send", key, SEND_CLAIM_TTL_MS, userId);

    // The note of a move that did not happen is kept until the next turn.
    if (session.move?.state === "failed") {
        // Read again: the turn's own writes touched the row, and removing a field replaces it from what is passed.
        const fresh = await ctx.db.get("acpSessions", session._id);

        if (fresh) {
            await patchRow(ctx.db, "acpSessions", fresh, { move: undefined });
        }
    }

    return { messageId: queued.messageId, outcome: "sent" as const, streamId: queued.streamId as string };
};

export const sendToHost = internalMutation
    .input({
        // An edit or a resend of an earlier prompt of this thread (`editTargetOf`): the new prompt is saved beside it.
        fromMessageId: v.optional(v.string().max(MAX_LENGTH.id)),
        // An admin acting as the person (the verified sign-in's mark, `getSessionOrganizationForCap`): their send carries no account guidance.
        impersonated: v.optional(v.boolean()),
        // The marks of text the person did not type: they only mark the saved prompt (`lib/not-typed-text.ts`).
        notTyped: v.optional(vNotTypedMarks),
        // The caller's verified active organization (`getSessionOrganizationForCap`).
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        // The client says so of text that holds a command they picked besides; the marks above still win.
        own: v.optional(v.boolean()),
        // The caller's tier, as `/chat/start` takes it: the limit a paying account has is its own.
        plan: v.union(v.literal("free"), v.literal("premium")),
        requestId: v.string().max(MAX_LENGTH.id),
        // Add the text to the turn that runs instead of starting one (`lib/steer-turn.ts`).
        steer: v.optional(v.boolean()),
        // The text holds what strangers wrote (lines of a pull request): only ever adds to what the session was handed.
        taint: v.optional(v.literal("web")),
        text: v.string().max(100_000),
        threadId: v.string().max(MAX_LENGTH.id),
        // The client says the person typed all of the text; the marks above still win.
        typed: v.optional(v.boolean()),
        // The owner's passcode proof for a locked chat, as every other write into a thread takes it.
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(vSendResult)
    // This is the person's own send, from `/hosts/send`: it carries their account guidance, unless an admin is acting as them.
    .mutation(async ({ args: { impersonated, own, taint, typed, ...args }, ctx }) => {
        // Words added to a running turn save no message, so no mark of an admin acting as the person or of text the person did not type can be kept
        // on them: such a steer is refused, never sent unmarked.
        if (args.steer === true && (impersonated === true || Object.keys(args.notTyped ?? {}).length > 0)) {
            return { outcome: "not_allowed" as const };
        }

        return await sendToHostFor(ctx, {
            ...args,
            hostContext: impersonated !== true,
            origin: undefined,
            // Text with strangers' words in it is not the person's own, whatever else their client says of it.
            ...(taint === undefined ? { own, typed } : { taintedBy: [taint] }),
        });
    });

const json = (body: unknown, status: number): Response => Response.json(body, { status });

const STATUS: Record<string, number> = {
    busy: 429,
    context_unsupported: 409,
    earlier_session: 409,
    fork_pending: 409,
    key_codex_refused: 403,
    left_organization: 403,
    locked: 403,
    moving: 409,
    not_allowed: 403,
    not_found: 404,
    offline: 409,
    outdated: 409,
    rate_limited: 429,
    session_ended: 409,
    session_starting: 409,
    too_large: 413,
    turn_not_running: 409,
    turn_running: 409,
    worker_thread: 409,
};

export const hostSendHttpAction = async (context: HttpActionCtx, request: Request): Promise<Response> => {
    const signingSecret = process.env.LLM_GATEWAY_SIGNING_SECRET;

    if (!signingSecret) {
        return json({ error: "not_configured" }, 500);
    }

    // Capped before it is parsed: the prompt limit is characters, the body a few times that in bytes.
    const raw = await readCappedBody(request, MAX_SEND_BODY_BYTES);

    if (raw === null) {
        return json({ error: "too_large" }, 413);
    }

    let body: unknown;

    try {
        body = JSON.parse(raw);
    } catch {
        return json({ error: "malformed" }, 400);
    }

    const {
        draftFrom: rawDraftFrom,
        fromMessageId,
        own,
        requestId,
        steer,
        taint,
        text: rawText,
        threadId,
        typed,
        unlockProof,
    } = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
    // Hidden characters go before the cap and the empty check, so both apply to the text sent. No client can skip this.
    const text = typeof rawText === "string" ? stripHiddenText(rawText).text : rawText;

    const draftFrom = parseNotTypedDraft(rawDraftFrom);

    if (
        draftFrom === null ||
        typeof requestId !== "string" ||
        typeof threadId !== "string" ||
        typeof text !== "string" ||
        requestId.length === 0 ||
        requestId.length > MAX_LENGTH.id ||
        threadId.length > MAX_LENGTH.id ||
        (fromMessageId !== undefined && (typeof fromMessageId !== "string" || fromMessageId.length === 0 || fromMessageId.length > MAX_LENGTH.id)) ||
        (steer !== undefined && (steer !== true || fromMessageId !== undefined)) ||
        (own !== undefined && typeof own !== "boolean") ||
        (taint !== undefined && taint !== "web") ||
        (typed !== undefined && typeof typed !== "boolean") ||
        text.trim() === "" ||
        text.length > MAX_SEND_CHARS ||
        (unlockProof !== undefined && (typeof unlockProof !== "string" || unlockProof.length > MAX_LENGTH.short))
    ) {
        return json({ error: "malformed" }, 400);
    }

    let user: Awaited<ReturnType<typeof getCurrentUserInternal>>;

    try {
        user = await getCurrentUserInternal(context);
    } catch {
        return json({ error: "not_authenticated" }, 401);
    }

    const userId = user?._id;

    if (!userId) {
        return json({ error: "not_authenticated" }, 401);
    }

    // The caller's space, as `/chat/start` reads it: a sign-in whose session cannot be validated is refused, not read as personal.
    const identity = await context.auth.getIdentity();
    const signIn = requestSignIn(identity);
    const placed =
        signIn === undefined
            ? null
            : await context.runQuery(internal.auth.session_organization.getSessionOrganizationForCap, {
                  sessionId: signIn,
                  userId,
                  viaGrant: requestSignInIsGrant(identity),
              });

    if (!placed) {
        return json({ error: "not_authenticated" }, 401);
    }

    const plan = getUserTier({ plan: user?.plan ?? null }) === "premium" ? "premium" : "free";
    const organizationId = placed.organizationId ?? undefined;

    // Marked as `/chat/start` marks it: the draft's source, and what only the server knows (an admin acting as the owner, an extension's grant).
    const notTyped = mergeNotTypedMarks(
        placed.extension === true ? { draft: "extension" } : {},
        notTypedMarksOfDraftFrom(draftFrom),
        placed.impersonating === true ? { impersonated: true } : {},
    );

    const result = await context.runMutation(internal.acp.send.sendToHost, {
        fromMessageId,
        impersonated: placed.impersonating === true,
        notTyped,
        organizationId,
        ...(own === true && { own }),
        plan,
        requestId,
        ...(steer === true && { steer }),
        ...(taint === "web" && { taint }),
        text,
        threadId,
        ...(typed === true && { typed }),
        unlockProof,
        userId,
    });

    if (result.outcome === "steered") {
        // The call id lets the composer ask whether the computer took the call (`getHostSteerDelivery`) and give the words back when it did not.
        return json({ callId: result.callId, steered: true }, 200);
    }

    if (result.outcome === "sent") {
        const streamToken = await createStreamToken(result.streamId, userId, threadId, signingSecret);

        return json({ messageId: result.messageId, streamId: result.streamId, streamToken }, 200);
    }

    if (result.outcome === "duplicate") {
        return json(
            {
                duplicate: true,
                ...(result.callId !== undefined && { callId: result.callId }),
                ...(result.messageId !== undefined && { messageId: result.messageId }),
                ...(result.streamId !== undefined && {
                    streamId: result.streamId,
                    streamToken: await createStreamToken(result.streamId, userId, threadId, signingSecret),
                }),
            },
            200,
        );
    }

    return json({ error: result.outcome }, STATUS[result.outcome] ?? 400);
};
