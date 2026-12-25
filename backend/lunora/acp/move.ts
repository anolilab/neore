/**
 * Moving a running host chat into a git worktree of its own, from the app (the web, the phone). The computer copies the uncommitted work into a new worktree
 * of the chat's folder and never writes the folder (`apps/desktop/src/acp/move/`); the chat stays the same chat and its agent starts a fresh session there,
 * with a summary of the conversation (the handoff a host to host switch gives).
 *
 * - `planHostMove` is the dry run: a signed `acp_move` that reads. The list of paths is the call's output and nothing else keeps it: `getMovePlan` (a query,
 *   so nothing stores its result) hands it to the owner's client, which calls `acknowledgeMovePlan`; it is blanked then and `MOVE_PLAN_KEEP_MS` after the
 *   answer at the latest (`clearMovePlan`). It is a query and a separate acknowledgement because the runtime keeps a mutation's result for a day.
 * - `applyHostMove` names the plan's token and a request id. In ONE transaction it queues the call and writes the marker on the chat's newest session
 *   (`lib/move-marker.ts`), which holds every other action of the chat (`moving`) until the move ends or its bound passes.
 * - The computer's answer only records and schedules (`lib/move-end.ts#onMoveEnded`). `runMoveSwitch` runs on the owner's shard, judges everything
 *   again, retries a busy or offline chat for at most ten minutes and switches through `writeSwitch`, or gives up and leaves the chat usable.
 *
 * The worktree's id is eight hex digits of the thread's id AND the request's id, so a second try never meets the first one's folder.
 */
import { taintOfSession } from "./lib/session-taint";
import { LunoraError, v } from "lunorash/server";
import type { Infer } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import { internalMutation } from "../_generated/server";
import type { MutationCtx } from "../_generated/server";
import { createAcpCall } from "../devices/lib/acp-call";
import { isDeviceInScope, resolveThreadProject } from "../devices/lib/scope";
import { isDeviceOnline, isMoveCapable } from "../devices/lib/state";
import { loadEligibleThread } from "../devices/internal";
import { claimedAtOf, claimOnce } from "../lib/claim-once";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { logger } from "../lib/logger";
import { sha256Hex } from "../lib/crypto";
import { omit } from "../lib/collections";
import { patchRow } from "../lib/patch";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { isThreadLocked } from "../lib/thread-lock";
import { MAX_LENGTH } from "../lib/validators";
import { isWorkerThread } from "../sub-agents/worker-thread";
import { HostStartRefused, switchForMove } from "./switch";
import { clearMovePlanOutput } from "./lib/move-plan";
import { dropMovePlan, reasonOfMoveCall } from "./lib/move-end";
import { hasForkReservation } from "./lib/fork-reservation";
import { activeMove, failedMarker, MOVE_COPY_BOUND_MS, MOVE_READY_BOUND_MS, MOVE_SWITCH_RETRY_MS, MOVE_SWITCH_STEP_MS } from "./lib/move-marker";
import type { MoveReason } from "./lib/move-marker";
import { carriesConversation } from "./lib/move-carry";
import { parseMoveOutput } from "./lib/move-result";
import { hostOrganizationOf, hostOrganizationRefusalCode } from "./lib/organization-cap";
import { hasOpenThreadCall } from "./lib/open-calls";
import { ownHostThread } from "./lib/host-thread";
import { sessionOfThread } from "./lib/sessions";
import { HOST_START_OUT_OF_SCOPE, isWebSessionId, offerOf, webSessionId } from "./lib/start";
import { hasUndecidedFork } from "./lib/undecided-fork";
import { liveHostStream } from "./lib/waiting-requests";
import { vMoveReason } from "./validators";

const PLAN_TOKEN = /^[0-9a-f]{64}$/u;

/** How long a request id is remembered: the same request replayed after a lost answer is the same move. */
const MOVE_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;
const MOVE_CLAIM_SCOPE = "host-move";

type Session = Doc<"acpSessions">;
type Device = Doc<"devices">;

const vCounts = v.object({ changed: v.number(), deleted: v.number(), new: v.number() });
const vTotals = v.object({ copied: vCounts, stays: vCounts });
const vPlanRow = v.object({
    change: v.union(v.literal("changed"), v.literal("deleted"), v.literal("new")),
    fate: v.union(v.literal("copied"), v.literal("stays")),
    path: v.string(),
    why: v.optional(
        v.union(
            v.literal("hard_linked"),
            v.literal("hidden"),
            v.literal("ignored"),
            v.literal("nested_repository"),
            v.literal("not_a_file"),
            v.literal("secret"),
            v.literal("submodule"),
        ),
    ),
});

/** What a plan read hands the client: the closed document the computer signed, minus its phrase. */
const vReadPlan = v.object({
    hooks: v.boolean(),
    more: v.boolean(),
    rows: v.array(vPlanRow),
    terminals: v.number(),
    token: v.string(),
    totals: vTotals,
    unnamed: v.number(),
});

interface Caller {
    activeOrganization?: { id: string } | null;
    impersonatedBy?: string | null;
    userId: string;
}

type Judged = { device: Device; organizationId: string | undefined; reason?: undefined; session: Session; thread: Doc<"threads"> } | { reason: MoveReason };

/** The worktree's id for this thread and request: eight hex digits, made here and never taken from a client. */
export const moveWorktreeIdOf = async (threadId: Id<"threads">, requestId: string): Promise<string> => {
    const digest = await sha256Hex(`${threadId}:${requestId}`);

    return digest.slice(0, 8);
};

/**
 * Everything a plan or an apply depends on, read in the one mutation that queues the call (a reason, or the rows). The cheap refusals come first. A
 * computer limited to some projects that this chat is outside of is refused with the same error a restore throws.
 */
const judgeMove = async (ctx: MutationCtx, caller: Caller, threadId: Id<"threads">): Promise<Judged> => {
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

    if (session.worktreeId !== undefined) {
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

    if (!isMoveCapable(device)) {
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

    if (await hasOpenThreadCall(ctx, session.deviceId, threadId, ["acp_move"], now)) {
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
const reasonOfCallError = (error: "busy" | "context_unsupported" | "ineligible" | "input_too_large" | "offline" | "outdated"): MoveReason => {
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

/**
 * Asks the computer what moving this chat would carry (a dry run): nothing is changed and no marker is written. A send, a commit or a checkpoint is not
 * held while it runs (`hasOpenFileWork` leaves a plan out; only an apply holds them), though a turn that begins meanwhile makes the computer be handed the
 * plan no more (`moveRefusalNow`). The answer is read with `getMovePlan` and acknowledged with `acknowledgeMovePlan`.
 */
export const planHostMove = authMutation
    .use(rateLimit("hosts/answer"))
    .input({ threadId: v.id("threads") })
    .output(v.union(v.object({ callId: v.string() }), v.object({ reason: vMoveReason })))
    .mutation(async ({ args, ctx }) => {
        const judged = await judgeMove(ctx, ctx.user, args.threadId);

        if (judged.reason !== undefined) {
            ctx.log.event("acp.plan_host_move", { reason: judged.reason, sent: false });

            return { reason: judged.reason };
        }

        const { device, session } = judged;
        const call = await createAcpCall(
            ctx,
            {
                deviceId: device._id,
                input: { mode: "plan", sessionId: session.hostSessionId },
                kind: "acp_move",
                threadId: args.threadId,
                userId: ctx.user.userId,
                // The computer writes the envelope to its audit log: no chat title goes into it.
                withoutTitle: true,
            },
            ctx.now,
        );

        if ("error" in call) {
            ctx.log.event("acp.plan_host_move", { reason: reasonOfCallError(call.error), sent: false });

            return { reason: reasonOfCallError(call.error) };
        }

        // The latest dry run is the one whose list this session can still hold: an earlier one is blanked now, and a failed move's note is read.
        await dropMovePlan(ctx, session);
        await patchRow(ctx.db, "acpSessions", session, { move: undefined, movePlanCallId: call.callId as Id<"deviceCalls"> });

        ctx.log.event("acp.plan_host_move", { sent: true });

        return { callId: call.callId };
    });

/** What a move the caller asked for reads as: still on its way, the plan's list, the closed reason it did not happen, or nothing (blanked or gone). */
const moveReadOf = (
    call: Doc<"deviceCalls">,
): { plan: Infer<typeof vReadPlan>; state: "ready" } | { reason: MoveReason; state: "failed" } | { state: "cleared" } | { state: "waiting" } => {
    if (call.status === "pending" || call.status === "claimed") {
        return { state: "waiting" };
    }

    if (call.status === "completed") {
        const document = parseMoveOutput(call.output);

        if (document?.phrase !== "planned") {
            return { state: "cleared" };
        }

        const { hooks, more, rows, terminals, token, totals, unnamed } = document;

        return { plan: { hooks, more, rows, terminals, token, totals, unnamed }, state: "ready" };
    }

    return { reason: reasonOfMoveCall(call), state: "failed" };
};

/**
 * How a plan the caller asked for stands, and, once it answered, its list. Reads only the caller's own `acp_move` call of this thread; any other id,
 * thread or kind, a chat locked or deleted since, and a session an admin is impersonating read as `cleared`. A query, so nothing keeps its result.
 */
export const getMovePlan = authQuery
    .input({ callId: v.string().max(MAX_LENGTH.id), threadId: v.id("threads") })
    .output(
        v.union(
            v.object({ state: v.literal("waiting") }),
            v.object({ plan: vReadPlan, state: v.literal("ready") }),
            v.object({ reason: vMoveReason, state: v.literal("failed") }),
            v.object({ state: v.literal("cleared") }),
        ),
    )
    .query(async ({ args, ctx }) => {
        const { impersonatedBy, userId } = ctx.user;
        const callId = ctx.db.normalizeId("deviceCalls", args.callId);
        const call = callId ? await ctx.db.deviceCalls.findFirst({ where: { _id: callId, threadId: args.threadId, toolName: "acp_move", userId } }) : null;
        const thread = call && !impersonatedBy ? await ownHostThread(ctx, args.threadId, userId) : null;
        const result = !call || !thread || thread.deletingAt !== undefined || isThreadLocked(thread) ? ({ state: "cleared" } as const) : moveReadOf(call);

        ctx.log.event("acp.get_move_plan", { state: result.state });

        return result;
    });

/**
 * The owner's client has shown the list `getMovePlan` gave it: it is blanked now. Idempotent, and answers nothing, so no result of it can hold a path.
 * Only the caller's own move call of this thread; any other is ignored.
 */
export const acknowledgeMovePlan = authMutation
    .use(rateLimit("hosts/answer"))
    .input({ callId: v.string().max(MAX_LENGTH.id), threadId: v.id("threads") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const callId = ctx.db.normalizeId("deviceCalls", args.callId);
        const call = callId
            ? await ctx.db.deviceCalls.findFirst({ where: { _id: callId, threadId: args.threadId, toolName: "acp_move", userId: ctx.user.userId } })
            : null;

        if (call) {
            await clearMovePlanOutput(ctx, call._id);
        }

        ctx.log.event("acp.acknowledge_move_plan", { found: call !== null });

        return null;
    });

/** The ten-minute backstop (`lib/move-end.ts` schedules it when a plan answers): blanks the list if nobody acknowledged it. A call that is gone or already blank is left. */
export const clearMovePlan = internalMutation
    .input({ callId: v.id("deviceCalls") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await clearMovePlanOutput(ctx, args.callId);

        return null;
    });

/**
 * Starts the move the plan described: queues the signed apply and, in the same transaction, writes the marker on the chat's newest session. A request id
 * replayed after a lost answer is the same move (answered `started`, nothing more is done). The caller reads how it goes from `getHostSession().move`.
 */
export const applyHostMove = authMutation
    .use(rateLimit("hosts/start"))
    .input({ requestId: v.string().max(MAX_LENGTH.id), threadId: v.id("threads"), token: v.string().max(64) })
    .output(v.union(v.object({ started: v.literal(true) }), v.object({ reason: vMoveReason })))
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const { now } = ctx;

        if (args.requestId.length === 0 || !PLAN_TOKEN.test(args.token)) {
            return { reason: "failed" as const };
        }

        const key = `${userId}:${args.threadId}:${args.requestId}`;

        // The same request again: its first try's answer was lost. Nothing is judged or queued twice, and the state is read from the session.
        if ((await claimedAtOf(ctx, MOVE_CLAIM_SCOPE, key)) !== null) {
            ctx.log.event("acp.apply_host_move", { replay: true, sent: true });

            return { started: true as const };
        }

        const judged = await judgeMove(ctx, ctx.user, args.threadId);

        if (judged.reason !== undefined) {
            ctx.log.event("acp.apply_host_move", { reason: judged.reason, sent: false });

            return { reason: judged.reason };
        }

        const { device, organizationId, session } = judged;
        const worktreeId = await moveWorktreeIdOf(args.threadId, args.requestId);
        const call = await createAcpCall(
            ctx,
            {
                deviceId: device._id,
                input: { mode: "apply", sessionId: session.hostSessionId, token: args.token, worktree: { id: worktreeId } },
                kind: "acp_move",
                threadId: args.threadId,
                userId,
                withoutTitle: true,
            },
            now,
        );

        if ("error" in call) {
            ctx.log.event("acp.apply_host_move", { reason: reasonOfCallError(call.error), sent: false });

            return { reason: reasonOfCallError(call.error) };
        }

        // Same transaction as the call: no instant where the call is queued and the chat is free. A plan the person has not left is blanked with it.
        await dropMovePlan(ctx, session);
        await patchRow(ctx.db, "acpSessions", session, {
            move: {
                at: now,
                callId: call.callId,
                ...(organizationId !== undefined && { organizationId }),
                requestId: args.requestId,
                state: "copying",
                until: now + MOVE_COPY_BOUND_MS,
                worktreeId,
            },
            movePlanCallId: undefined,
        });
        await claimOnce(ctx, MOVE_CLAIM_SCOPE, key, MOVE_CLAIM_TTL_MS, userId);
        await runAfterOnShard(ctx.scheduler, MOVE_COPY_BOUND_MS + 1000, internal.acp.move.expireMove, { callId: call.callId, sessionId: session._id }, userId);

        ctx.log.event("acp.apply_host_move", { sent: true });

        return { started: true as const };
    });

/** Turns a marker that nothing ended into `failed` once its bound passed (the readers already ignore it past `until`; this makes it durable). One of another call, or one already settled, is left. */
export const expireMove = internalMutation
    .input({ callId: v.string().max(MAX_LENGTH.id), sessionId: v.id("acpSessions") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const session = await ctx.db.get("acpSessions", args.sessionId);
        const marker = session?.move;

        if (session && marker?.callId === args.callId && marker.state !== "failed" && marker.until !== undefined && ctx.now >= marker.until) {
            await patchRow(ctx.db, "acpSessions", session, { move: failedMarker(marker, "timed_out") });
        }

        return null;
    });

/** Why the switch-over cannot run now: a try later may succeed (`busy`, `offline`), or never will (any other reason). */
type Judgement =
    | { retry: "busy" | "offline" }
    | { fail: MoveReason }
    | { device: Device; offer: NonNullable<ReturnType<typeof offerOf>>; thread: Doc<"threads"> };

/** Everything the job depends on, read again: the chat, its newest session and its computer as they stand now. */
const judgeSwitch = async (ctx: MutationCtx, session: Session, organizationId: string | undefined): Promise<Judgement> => {
    const { now } = ctx;
    const { userId } = session;
    const thread = await ctx.db.threads.findFirst({ consistency: "primary", where: { _id: session.threadId, userId } });

    if (!thread || thread.deleted === true || thread.deletingAt !== undefined) {
        return { fail: "not_found" };
    }

    // The chat was archived while it waited: a new session would run for a chat the person put away.
    if (thread.status === "archived") {
        return { fail: "archived" };
    }

    // The chat was locked while it waited: its conversation goes to no new session.
    if (isThreadLocked(thread)) {
        return { fail: "locked" };
    }

    const newest = await sessionOfThread(ctx, session.threadId);

    if (newest?._id !== session._id || session.status === "ended" || session.worktreeId !== undefined) {
        return { fail: "session_not_open" };
    }

    const device = await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: session.deviceId, userId } });

    if (!device?.encryptedSecret || device.revokedAt !== undefined || device.viaDeviceId !== undefined || device.transport !== undefined) {
        return { fail: "unsupported" };
    }

    if (!isMoveCapable(device)) {
        return { fail: "outdated" };
    }

    const offer = offerOf(device, session.agentKey, session.folderId);

    if (!offer || !isDeviceInScope(device, await resolveThreadProject(ctx, thread, userId, [device], { primary: true }))) {
        return { fail: "unsupported" };
    }

    if ((await hostOrganizationRefusalCode(ctx, hostOrganizationOf(thread, organizationId), userId)) !== null) {
        return { fail: "organization" };
    }

    if (!isDeviceOnline(device, now)) {
        return { retry: "offline" };
    }

    if (
        session.status === "starting" ||
        session.status === "busy" ||
        (await liveHostStream(ctx, session.threadId)) ||
        (await hasOpenThreadCall(ctx, session.deviceId, session.threadId, ["acp_clone", "acp_commit", "acp_restore"], now)) ||
        (await hasUndecidedFork(ctx, session.threadId)) ||
        (await hasForkReservation(ctx, session.threadId))
    ) {
        return { retry: "busy" };
    }

    return { device, offer, thread };
};

/**
 * The switch-over of a move, scheduled by the computer's `ready` answer on the owner's shard. It judges everything again (the chat, its newest session, the
 * computer, the cap), retries a busy chat or an offline computer every `MOVE_SWITCH_STEP_MS` for at most `MOVE_SWITCH_RETRY_MS` from the answer, then switches
 * through the same function an agent switch uses (same agent, the worktree the computer made, no native plan) or gives up: the marker turns `failed` with its
 * reason and the chat is usable in the project folder. Idempotent: the marker is what it decides on, so a second or a late run finds it settled and does
 * nothing. A start the computer refuses leaves no row behind and the chat as it was.
 */
export const runMoveSwitch = internalMutation
    .input({ callId: v.string().max(MAX_LENGTH.id), sessionId: v.id("acpSessions") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const { now } = ctx;
        const session = await ctx.db.get("acpSessions", args.sessionId);
        const marker = session?.move;

        if (!session || marker?.callId !== args.callId || marker.state !== "ready" || marker.until === undefined || marker.branch === undefined) {
            return null;
        }

        // Only while another try still fits inside the ten minutes.
        const retries = now + MOVE_SWITCH_STEP_MS <= marker.until - MOVE_READY_BOUND_MS + MOVE_SWITCH_RETRY_MS;
        const tryAgain = async () => {
            await runAfterOnShard(ctx.scheduler, MOVE_SWITCH_STEP_MS, internal.acp.move.runMoveSwitch, args, session.userId);
        };
        const fail = async (reason: MoveReason) => {
            await patchRow(ctx.db, "acpSessions", session, { move: failedMarker(marker, reason) });
            ctx.log.event("acp.run_move_switch", { reason, switched: false });
        };

        if (now >= marker.until) {
            await fail("timed_out");

            return null;
        }

        const judged = await judgeSwitch(ctx, session, marker.organizationId);

        if ("fail" in judged) {
            await fail(judged.fail);

            return null;
        }

        if ("retry" in judged) {
            if (!retries) {
                await fail(judged.retry);

                return null;
            }

            await tryAgain();

            return null;
        }

        const { device, offer, thread } = judged;

        // The marker has done its work: the chat's own switch is the next write, and the old row is ended by it. Cleared first, in this transaction, so the
        // ending finds nothing to settle.
        await patchRow(ctx.db, "acpSessions", session, { move: undefined });

        const leaving = omit(session, ["move"]);
        const clientKey = `${marker.requestId}:${marker.callId}`;
        const hostSessionId = await webSessionId(session.userId, `move:${clientKey}`, { kind: "switch", threadId: thread._id });

        try {
            const result = await switchForMove(ctx, {
                branch: marker.branch,
                copied: marker.copied ?? 0,
                device,
                now,
                offer,
                requestKey: clientKey,
                session: leaving,
                thread,
                worktreeId: marker.worktreeId,
            });
            const opened = await ctx.db.acpSessions.findFirst({ where: { deviceId: device._id, hostSessionId } });

            if (opened && result.messageId !== null) {
                await ctx.db.patch("acpSessions", opened._id, { moveNoteId: result.messageId });
            }

            ctx.log.event("acp.run_move_switch", { switched: true });
        } catch (error) {
            // Only the refusal of the start is given up on or tried again; anything else is a bug, logged by its class, and rolls the transaction back (the
            // marker is then as it was, and its bound ends the move).
            if (!(error instanceof HostStartRefused)) {
                logger.error("acp: the switch-over of a move failed", {
                    errorClass: error instanceof Error ? error.constructor.name : typeof error,
                    threadId: thread._id,
                });

                throw error;
            }

            // A refused start throws after `openHostSession` wrote its row: the row goes, the chat stays as it was and says why.
            const orphan = await ctx.db.acpSessions.findFirst({ where: { deviceId: device._id, hostSessionId } });

            if (orphan) {
                await ctx.db.delete("acpSessions", orphan._id);
            }

            // A refused start is most often a full budget of the computer's calls or a computer that went away between the checks and the start: a
            // try later may succeed, so it is tried again for as long as the ten minutes allow, and gives the chat up after.
            const fresh = await ctx.db.get("acpSessions", session._id);

            if (fresh) {
                await patchRow(ctx.db, "acpSessions", fresh, { move: retries ? marker : failedMarker(marker, "failed") });

                if (retries) {
                    await tryAgain();
                }
            }

            ctx.log.event("acp.run_move_switch", { reason: "start_refused", switched: false });
        }

        return null;
    });

/** The marker's part of `getHostSession`: the move under way or the one that ended without a switch. Reads nothing beyond the row. */
interface MoveView {
    move?: { branch?: string; reason?: MoveReason; state: "copying" | "failed" | "switching" };
}

export const moveViewOf = (row: Session, now: number): MoveView => {
    const marker = row.move;

    if (marker === undefined) {
        return {};
    }

    // A marker past its bound reads as timed out, whether or not the scheduled write has run.
    if (marker.state === "failed") {
        return { move: { ...(marker.branch !== undefined && { branch: marker.branch }), reason: marker.reason ?? "failed", state: "failed" } };
    }

    return activeMove(row, now) === undefined
        ? { move: { reason: "timed_out", state: "failed" } }
        : { move: { state: marker.state === "copying" ? "copying" : "switching" } };
};

/** `true` when the action may be tried now, else the closed reason it is shown disabled with (the order `judgeMove` judges in). */
const canMoveReasonOf = (row: Session, device: Device, thread: Doc<"threads">, now: number): true | MoveReason => {
    if (activeMove(row, now) !== undefined) {
        return "moving";
    }

    if (isThreadLocked(thread)) {
        return "locked";
    }

    if (thread.status === "archived") {
        return "archived";
    }

    if (thread.isTemporary === true) {
        return "temporary";
    }

    if (row.status === "starting" || row.status === "offline") {
        return "session_not_open";
    }

    if (!isMoveCapable(device)) {
        return "outdated";
    }

    if (device.platform === "windows") {
        return "unsupported_platform";
    }

    if (!isDeviceOnline(device, now)) {
        return "offline";
    }

    return row.status === "busy" ? "turn_running" : true;
};

const vMoveOption = v.object({ canMove: v.union(v.literal(true), vMoveReason), remoteAllowEnds: v.boolean() });

/**
 * Whether the menu offers moving this chat, read when it opens (`{ live: false }`): `null` when the action is not shown at all (not the owner's own host
 * chat, an admin acting as the owner, a worker's chat, a session that ended or is in a worktree already, a server or a machine paired by code, a chat the
 * computer's own window started); else `canMove`, `true` or the closed reason it is shown disabled with, and `remoteAllowEnds`: the move would newly mark the
 * session (the conversation it carries, which the agent being left wrote on the computer), so that its permission requests can be allowed only on the
 * computer from then on. The mutation judges everything again; this only decides what the control shows.
 */
export const getMoveOption = authQuery
    .input({ threadId: v.id("threads") })
    .output(v.union(vMoveOption, v.null()))
    .query(async ({ args, ctx }) => {
        const { impersonatedBy, userId } = ctx.user;
        const thread = impersonatedBy ? null : await ownHostThread(ctx, args.threadId, userId);
        const row = thread && thread.deletingAt === undefined ? await sessionOfThread(ctx, args.threadId) : null;

        if (!thread || !row || row.userId !== userId || row.worktreeId !== undefined || row.status === "ended" || !isWebSessionId(row.hostSessionId)) {
            return null;
        }

        const device = await ctx.db.devices.findFirst({ where: { _id: row.deviceId, userId } });

        // Not a computer of the desktop app itself (a server, a machine paired by code), or a worker's chat: the action is not shown at all.
        if (!device || device.viaDeviceId !== undefined || device.transport !== undefined || (await isWorkerThread(ctx, args.threadId))) {
            return null;
        }

        const canMove = canMoveReasonOf(row, device, thread, ctx.now);
        const remoteAllowEnds = canMove === true && taintOfSession(row).length === 0 && (await carriesConversation(ctx, thread));

        ctx.log.event("acp.get_move_option", { canMove: canMove === true ? "yes" : canMove, remoteAllowEnds });

        return { canMove, remoteAllowEnds };
    });
