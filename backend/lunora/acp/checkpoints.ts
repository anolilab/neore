/**
 * Putting a host chat's files back to before an earlier prompt, from the app (the web, the phone, the desktop), and taking the conversation back with them.
 *
 * The computer records the files of a session root around each turn when its owner switched checkpoints on for the folder (`apps/desktop/src/acp/checkpoints/`),
 * and posts only an id and a status per state (`checkpoint` events, `lib/checkpoint-rows.ts`). Everything here asks it, by signed `acp_restore` calls that
 * carry ids and the rows the person ticked, never a path:
 *
 * - `planHostRestore` is the dry run. The computer answers with the list of relative paths a restore would change; that list is the call's output and
 *   nothing else keeps it. `getRestorePlan` (a query, so nothing stores its result) hands it to the person's client, which calls `acknowledgeRestorePlan`
 *   once it has shown it. The list is blanked then, and at the latest `RESTORE_PLAN_KEEP_MS` after the answer (`clearRestorePlan`); a dry run that did not
 *   complete cleanly keeps none. It is a query and a separate acknowledgement, not one mutation that returns and clears, because the runtime keeps a
 *   mutation's result for a day (`docs/agents/acp-context.md`), which would leave the paths behind the cleared output.
 * - `applyHostRestore` names the plan's token and the ticked rows. Its answer is reduced to a phrase and two counts on the checkpoint (`lastRestore`).
 * - `undoHostBlock` names one block of the turn's diff by fingerprint, to undo it or put it back, with no dry run: the computer finds the block in its
 *   own recorded states and writes only if the file is exactly what it knows. The checkpoint keeps which fingerprints are undone, for the page.
 * - The conversation goes back through the send path, not through a procedure here: `sendToHost` takes `fromMessageId` and saves the new prompt beside the
 *   chosen one (`lib/edit-target.ts`), so it becomes the thread's leaf and the later turns stay on their own branch. A stored leaf cannot be pointed at an
 *   earlier message to hide what follows, because every read descends from it by latest child (`agent/branch-rows.ts#resolveLeafRow`).
 *   Switching branches never touches files.
 *
 * Nothing starts while a turn is live, a commit is open or another restore is open (the same exclusions, read in the same mutation), and a send and a commit
 * answer `busy` while a restore is open. Files only: the agent keeps its memory, which the next prompt says once (`restore-notice.ts`).
 */
import { LunoraError, v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import { internalMutation } from "../_generated/server";
import type { MutationCtx } from "../_generated/server";
import { createAcpCall } from "../devices/lib/acp-call";
import { isDeviceInScope, resolveThreadProject } from "../devices/lib/scope";
import { isBlockUndoCapable, isCheckpointCapable } from "../devices/lib/state";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { isThreadLocked } from "../lib/thread-lock";
import { MAX_LENGTH } from "../lib/validators";
import { isWorkerThread } from "../sub-agents/worker-thread";
import { clearRestorePlanOutput, sweepOldCheckpoints } from "./lib/checkpoint-rows";
import { CHECKPOINT_KEEP_MS } from "./lib/constants";
import { REFUSAL_PREFIX } from "./lib/calls";
import { ownHostThread } from "./lib/host-thread";
import { dropWorkCheckpoint } from "./lib/drop-work-checkpoint";
import { activeMove } from "./lib/move-marker";
import { hasOpenFileWork } from "./lib/open-calls";
import { phraseOfRefusal } from "./lib/restore-reasons";
import { isAnswer, parseRestoreOutput, RESTORE_PLAN_MAX_ROWS, restoredFiles } from "./lib/restore-result";
import { sessionOfThread } from "./lib/sessions";
import { HOST_START_OUT_OF_SCOPE } from "./lib/start";
import { liveHostStream } from "./lib/waiting-requests";
import { vCheckpointStateRecord, vLastRestore, vRestoreEndPhrase } from "./validators";

/** Newest checkpoints a thread lists: the computer keeps 100 per root, so a thread never shows more. */
const LISTED_CHECKPOINTS = 100;

/** A plan's token and a block's fingerprint: a SHA-256 in lower-case hex. */
const HEX_256 = /^[0-9a-f]{64}$/u;

/** Why a restore was not started. Fixed tokens the web matches. */
const vStartReason = v.union(
    v.literal("busy"),
    v.literal("ended"),
    v.literal("expired"),
    v.literal("invalid"),
    v.literal("moved"),
    v.literal("moving"),
    v.literal("no_checkpoint"),
    v.literal("not_recorded"),
    v.literal("offline"),
    v.literal("outdated"),
    v.literal("unpaired"),
);

type StartReason = "busy" | "ended" | "expired" | "invalid" | "moved" | "moving" | "no_checkpoint" | "not_recorded" | "offline" | "outdated" | "unpaired";

const vStartResult = v.object({ callId: v.optional(v.string()), reason: v.optional(vStartReason), sent: v.boolean() });

/** Who is asking, as the procedure's `ctx.user` names them. */
interface Caller {
    impersonatedBy?: string | null;
    userId: string;
}

/** The owner's own host thread for a change of its files or its path, or the refusal the procedure throws. An admin acting as the person is refused. */
const ownThreadForChange = async (ctx: MutationCtx, caller: Caller, threadId: Parameters<typeof ownHostThread>[1], what: string) => {
    const { impersonatedBy, userId } = caller;

    if (impersonatedBy) {
        throw new LunoraError("FORBIDDEN", `Files cannot be ${what} while impersonating`);
    }

    const thread = await ownHostThread(ctx, threadId, userId);

    if (!thread) {
        throw new LunoraError("NOT_FOUND", "Thread not found");
    }

    // A locked chat takes no turn without its unlock proof, and a restore writes the owner's files from it just the same.
    if (isThreadLocked(thread)) {
        throw new LunoraError("FORBIDDEN", "Unlock this chat to change its files.");
    }

    // A worker's thread takes a turn only through its lead: nobody restores into it from here.
    if (await isWorkerThread(ctx, threadId)) {
        throw new LunoraError("NOT_FOUND", "Thread not found");
    }

    return thread;
};

/** Why a call the backend could not queue is told as one of the reasons the web matches: what is no state of the computer is `invalid`. */
const startReasonOf = (error: "busy" | "context_unsupported" | "ineligible" | "input_too_large" | "offline" | "outdated"): StartReason => {
    if (error === "ineligible") {
        return "unpaired";
    }

    return error === "input_too_large" || error === "context_unsupported" ? "invalid" : error;
};

/** The queued restore call, or why not. Everything the person's click depends on is read in this one mutation. */
const startRestore = async (
    ctx: MutationCtx,
    caller: Caller,
    args: {
        apply?: { planToken: string; selected: ReadonlyArray<number> };
        block?: { id: string; redo: boolean };
        messageId: string;
        threadId: Parameters<typeof ownHostThread>[1];
    },
): Promise<{ callId: string; sent: true } | { reason: StartReason; sent: false }> => {
    const { userId } = caller;
    const { now } = ctx;
    const thread = await ownThreadForChange(ctx, caller, args.threadId, "restored");
    const session = await sessionOfThread(ctx, args.threadId);

    if (!session || session.status === "ended") {
        return { reason: "ended", sent: false };
    }

    // Its agent has not opened yet (a switch or a restart): the folder it will run in is not settled.
    if (session.status === "starting") {
        return { reason: "busy", sent: false };
    }

    // A chat that is being moved into its own worktree restores once the move has ended: the folder it restores into is about to change.
    if (activeMove(session, now) !== undefined) {
        return { reason: "moving", sent: false };
    }

    const row = await ctx.db.acpCheckpoints.findFirst({ where: { messageId: args.messageId, threadId: args.threadId, userId } });

    if (!row) {
        return { reason: "no_checkpoint", sent: false };
    }

    if (row.before.status !== "recorded") {
        return { reason: "not_recorded", sent: false };
    }

    if (row.state === "expired" || now - row.capturedAt > CHECKPOINT_KEEP_MS) {
        return { reason: "expired", sent: false };
    }

    // The checkpoint is of the folder (and worktree) this thread runs in on this computer now: another one, or a chat moved since, is not restored from here.
    if (row.deviceId !== session.deviceId || row.folderId !== session.folderId || row.worktreeId !== session.worktreeId) {
        return { reason: "moved", sent: false };
    }

    if (args.apply !== undefined && row.planCallId === undefined) {
        return { reason: "invalid", sent: false };
    }

    // A block of a turn's diff is made of both its states.
    if (args.block !== undefined && row.after?.status !== "recorded") {
        return { reason: "not_recorded", sent: false };
    }

    // From the primary: the pairing decides whether the computer is still the caller's and is the desktop app itself.
    const device = await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: session.deviceId, userId } });

    if (!device || device.viaDeviceId !== undefined || device.transport !== undefined) {
        return { reason: "unpaired", sent: false };
    }

    if (!isCheckpointCapable(device) || (args.block !== undefined && !isBlockUndoCapable(device))) {
        return { reason: "outdated", sent: false };
    }

    // A computer limited to some projects is not asked to write in a chat outside them, the rule a send, a switch and a commit follow.
    if (!isDeviceInScope(device, await resolveThreadProject(ctx, thread, userId, [device], { primary: true }))) {
        throw new LunoraError("BAD_REQUEST", "That computer is not allowed in this project. Change which projects it may be used in, in its settings.", {
            data: { code: HOST_START_OUT_OF_SCOPE },
        });
    }

    // The agent may be writing the files, a commit stages them, another restore replaces them: none of the three runs beside this one.
    if ((await liveHostStream(ctx, args.threadId)) || (await hasOpenFileWork(ctx, session.deviceId, args.threadId, now))) {
        return { reason: "busy", sent: false };
    }

    const call = await createAcpCall(
        ctx,
        {
            deviceId: session.deviceId,
            input: {
                ...(args.block !== undefined && { block: args.block.id }),
                ...(args.block?.redo === true && { redo: true }),
                checkpointId: row.checkpointId,
                dryRun: args.apply === undefined && args.block === undefined,
                folderId: row.folderId,
                ...(args.apply !== undefined && { planToken: args.apply.planToken, selected: args.apply.selected }),
                ...(row.worktreeId !== undefined && { worktreeId: row.worktreeId }),
            },
            kind: "acp_restore",
            threadId: args.threadId,
            // The computer writes the envelope to its audit log: no chat title goes into it, so a chat locked later never has its title there.
            userId,
            withoutTitle: true,
        },
        now,
    );

    if ("error" in call) {
        return { reason: startReasonOf(call.error), sent: false };
    }

    // The latest dry run is the one whose list this row can still hold: an earlier one is blanked now.
    if (args.apply === undefined && args.block === undefined) {
        if (row.planCallId !== undefined) {
            await clearRestorePlanOutput(ctx, row.planCallId);
        }

        await ctx.db.patch("acpCheckpoints", row._id, { planCallId: call.callId as never });
    } else {
        // Files are about to be put back, which can undo what the agent's plan says is done: dropped now, however the restore ends.
        await dropWorkCheckpoint(ctx, session);
    }

    return { callId: call.callId, sent: true };
};

/**
 * Asks the computer what a restore to before this prompt would change (a dry run). Nothing is changed. The answer is read with `getRestorePlan` and
 * acknowledged with `acknowledgeRestorePlan`.
 */
export const planHostRestore = authMutation
    .use(rateLimit("hosts/answer"))
    .input({ messageId: v.string().max(MAX_LENGTH.id), threadId: v.id("threads") })
    .output(vStartResult)
    .mutation(async ({ args, ctx }) => {
        const result = await startRestore(ctx, ctx.user, args);

        ctx.log.event("acp.plan_host_restore", { sent: result.sent });

        return result;
    });

/**
 * Asks the computer to put the files back as the plan said, with the rows the person ticked (as indexes into the plan's list, never paths) and the plan's
 * token. The computer checks the token against the folder as it is now and refuses if the folder moved. The answer ends up on the checkpoint's `lastRestore`.
 */
export const applyHostRestore = authMutation
    .use(rateLimit("hosts/answer"))
    .input({
        messageId: v.string().max(MAX_LENGTH.id),
        // repo-rule-disable-next-line unmasked-token-argument -- the token of the dry run this caller just read (`getRestorePlan`); it names that plan and opens nothing else
        planToken: v.string().max(64),
        selected: v.array(v.number()).check((rows) => rows.length <= RESTORE_PLAN_MAX_ROWS, { message: "Too many rows" }),
        threadId: v.id("threads"),
    })
    .output(vStartResult)
    .mutation(async ({ args, ctx }) => {
        const rows = [...new Set(args.selected)].toSorted((a, b) => a - b);

        if (
            !HEX_256.test(args.planToken) ||
            rows.length !== args.selected.length ||
            rows.some((row) => !Number.isSafeInteger(row) || row < 0 || row >= RESTORE_PLAN_MAX_ROWS)
        ) {
            return { reason: "invalid" as const, sent: false };
        }

        const result = await startRestore(ctx, ctx.user, {
            apply: { planToken: args.planToken, selected: rows },
            messageId: args.messageId,
            threadId: args.threadId,
        });

        ctx.log.event("acp.apply_host_restore", { rows: rows.length, sent: result.sent });

        return result;
    });

/**
 * Asks the computer to undo one block of what a prompt's turn changed, or with `redo` to put it back. `block` is the block's fingerprint
 * (`@neore/ai/utils/diff-blocks`): no path and no line of a file goes through here. How it ended is read with `getRestorePlan`.
 */
export const undoHostBlock = authMutation
    .use(rateLimit("hosts/answer"))
    .input({ block: v.string().max(64), messageId: v.string().max(MAX_LENGTH.id), redo: v.boolean(), threadId: v.id("threads") })
    .output(vStartResult)
    .mutation(async ({ args, ctx }) => {
        if (!HEX_256.test(args.block)) {
            return { reason: "invalid" as const, sent: false };
        }

        const result = await startRestore(ctx, ctx.user, { block: { id: args.block, redo: args.redo }, messageId: args.messageId, threadId: args.threadId });

        ctx.log.event("acp.undo_host_block", { redo: args.redo, sent: result.sent });

        return result;
    });

const vPlanRow = v.object({
    conflict: v.boolean(),
    edited: v.boolean(),
    op: v.union(v.literal("delete"), v.literal("recreate"), v.literal("restore")),
    path: v.string(),
});

/**
 * How a restore the caller asked for stands, and, for a dry run that answered, its list. Reads only the caller's own `acp_restore` call of this thread; any
 * other id, thread or kind, a chat locked or deleted since, and a session an admin is impersonating read as `unknown`. A query, so nothing keeps its result:
 * the list is held by the call only until `acknowledgeRestorePlan`, or ten minutes after the answer.
 */
export const getRestorePlan = authQuery
    .input({ callId: v.string().max(MAX_LENGTH.id), threadId: v.id("threads") })
    .output(
        v.object({
            counts: v.optional(v.object({ restored: v.number(), skipped: v.number() })),
            paths: v.optional(v.array(vPlanRow)),
            phrase: v.optional(vRestoreEndPhrase),
            state: v.union(
                v.literal("cleared"),
                v.literal("done"),
                v.literal("failed"),
                v.literal("planned"),
                v.literal("refused"),
                v.literal("running"),
                v.literal("unknown"),
            ),
            token: v.optional(v.string()),
        }),
    )
    .query(async ({ args, ctx }) => {
        const { impersonatedBy, userId } = ctx.user;
        const callId = ctx.db.normalizeId("deviceCalls", args.callId);
        const call = callId ? await ctx.db.deviceCalls.findFirst({ where: { _id: callId, threadId: args.threadId, toolName: "acp_restore", userId } }) : null;
        const thread = call && !impersonatedBy ? await ownHostThread(ctx, args.threadId, userId) : null;
        const result = !call || !thread || thread.deletingAt !== undefined || isThreadLocked(thread) ? { state: "unknown" as const } : restoreReadOf(call);

        ctx.log.event("acp.get_restore_plan", { state: result.state });

        return result;
    });

/** What a restore call the caller owns reads as: running, its dry run's list, how an apply ended, or the fixed phrase it was refused or failed with. */
const restoreReadOf = (call: Doc<"deviceCalls">) => {
    if (call.status === "pending" || call.status === "claimed") {
        return { state: "running" as const };
    }

    if (call.status === "completed") {
        const document = parseRestoreOutput(call.output);

        if (document?.phrase === "planned" && document.paths !== undefined && document.token !== undefined) {
            return { paths: document.paths, state: "planned" as const, token: document.token };
        }

        if (!isAnswer(document)) {
            return { state: "cleared" as const };
        }

        // An apply that put files back reads as done, with its counts: the answer is kept against its own call, so a client that asked reads its own result
        // however many restores of the checkpoint came after it.
        return restoredFiles(document.phrase) && document.counts !== undefined
            ? { counts: document.counts, phrase: document.phrase, state: "done" as const }
            : { phrase: document.phrase, state: "refused" as const };
    }

    return {
        phrase: call.status === "expired" ? ("no_answer" as const) : phraseOfRefusal((call.error ?? "").replace(REFUSAL_PREFIX, "")),
        state: "failed" as const,
    };
};

/**
 * The person's client has shown the list `getRestorePlan` gave it: it is blanked now. Idempotent, and answers nothing, so no result of it can hold a path.
 * Only the caller's own restore call of this thread; any other is ignored.
 */
export const acknowledgeRestorePlan = authMutation
    .use(rateLimit("hosts/answer"))
    .input({ callId: v.string().max(MAX_LENGTH.id), threadId: v.id("threads") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const callId = ctx.db.normalizeId("deviceCalls", args.callId);
        const call = callId ? await ctx.db.deviceCalls.findFirst({ where: { _id: callId, threadId: args.threadId, toolName: "acp_restore", userId } }) : null;

        if (call) {
            await clearRestorePlanOutput(ctx, call._id);
        }

        ctx.log.event("acp.acknowledge_restore_plan", { found: call !== null });

        return null;
    });

/** The ten-minute backstop (`restore-end.ts` schedules it when a dry run answers): blanks the list if nobody acknowledged it. A call that is gone or already blank is left. */
export const clearRestorePlan = internalMutation
    .input({ callId: v.id("deviceCalls") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await clearRestorePlanOutput(ctx, args.callId);

        return null;
    });

/**
 * The shard sweep (`lib/shard-housekeeping.ts`): checkpoint rows past their retention go, with any list of paths still on their dry-run call. The shard tick
 * runs it for a shard the daily visit no longer reaches, and arms the shard for `nextWakeAt` (the earliest row left), or for now while `hasMore`.
 */
export const sweepCheckpoints = internalMutation
    .input({})
    .output(v.object({ hasMore: v.boolean(), nextWakeAt: v.optional(v.number()) }))
    .mutation(async ({ ctx }) => await sweepOldCheckpoints(ctx, ctx.now));

const vListedCheckpoint = v.object({
    after: v.optional(vCheckpointStateRecord),
    before: vCheckpointStateRecord,
    // One block of this prompt's diff may be undone on the thread's computer, with the fingerprints of those that are. Absent: not offered.
    blocks: v.optional(v.object({ undone: v.array(v.string()) })),
    // Editing and resending this prompt is offered: it was sent to the thread's newest agent session (`editTargetOf`).
    canEdit: v.boolean(),
    capturedAt: v.number(),
    lastRestore: v.optional(vLastRestore),
    messageId: v.string(),
    // Putting the files back to before this prompt is offered: a recorded state of this thread's own folder, on a computer that can do it, not expired.
    restorable: v.boolean(),
    state: v.union(v.literal("expired"), v.literal("ready"), v.literal("restored")),
    turnId: v.string(),
});

/**
 * The checkpoints of the caller's own host thread, newest first: which prompts have one, how each state was recorded (a status and a count, never a
 * path), and what the controls may offer. The id the computer names a checkpoint by never leaves: a restore names the prompt, and the row is read here.
 * `capable` is whether the thread's computer is one that can restore at all (an older desktop, a server and a machine paired by code cannot).
 */
export const listHostCheckpoints = authQuery
    .input({ threadId: v.id("threads") })
    .output(v.object({ capable: v.boolean(), checkpoints: v.array(vListedCheckpoint) }))
    .query(async ({ args, ctx }) => {
        const { impersonatedBy, userId } = ctx.user;
        const thread = impersonatedBy ? null : await ownHostThread(ctx, args.threadId, userId);

        if (!thread || thread.deletingAt !== undefined || isThreadLocked(thread)) {
            ctx.log.event("acp.list_host_checkpoints", { capable: false, count: 0 });

            return { capable: false, checkpoints: [] };
        }

        const session = await sessionOfThread(ctx, args.threadId);
        const device = session ? await ctx.db.devices.findFirst({ where: { _id: session.deviceId, userId } }) : null;
        const capable = session !== null && session.status !== "ended" && device !== null && isCheckpointCapable(device);
        const undoes = capable && device !== null && isBlockUndoCapable(device);
        const { page } = await ctx.db.acpCheckpoints.findMany({
            limit: LISTED_CHECKPOINTS,
            orderBy: [{ capturedAt: "desc" }],
            where: { threadId: args.threadId, userId },
        });
        const { now } = ctx;

        ctx.log.event("acp.list_host_checkpoints", { capable, count: page.length });

        return {
            capable,
            checkpoints: page.map((row) => {
                const live = row.state !== "expired" && now - row.capturedAt <= CHECKPOINT_KEEP_MS;
                const here =
                    session !== null && row.deviceId === session.deviceId && row.folderId === session.folderId && row.worktreeId === session.worktreeId;

                return {
                    before: row.before,
                    canEdit: session !== null && row.sessionId === session._id,
                    capturedAt: row.capturedAt,
                    messageId: row.messageId,
                    restorable: capable && live && here && row.before.status === "recorded",
                    // Not once the folder's files were put back: every block of the turn is undone then, and none can be.
                    ...(undoes &&
                        live &&
                        row.state === "ready" &&
                        here &&
                        row.before.status === "recorded" &&
                        row.after?.status === "recorded" && {
                            blocks: { undone: row.undoneBlocks ?? [] },
                        }),
                    state: live ? row.state : ("expired" as const),
                    turnId: row.turnId,
                    ...(row.after !== undefined && { after: row.after }),
                    ...(row.lastRestore !== undefined && { lastRestore: row.lastRestore }),
                };
            }),
        };
    });
