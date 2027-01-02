/**
 * Carrying the uncommitted work of a host chat to another computer of the person's, through the repository's own remote. The computer the chat runs on
 * commits what the person confirmed on one branch (`neore/handoff/<id>`) and pushes it with their own git (`apps/desktop/src/acp/handoff/`); the chat
 * then switches to the other computer, whose agent starts in a new worktree made from that branch. No content, path, address or commit id is kept here:
 *
 * - `planHandoffWork` is the dry run: a signed `acp_handoff` that reads. Its list of paths is the call's output and nothing else keeps it: `getHandoffPlan` (a
 *   query) hands it to the owner's client, `acknowledgeHandoffPlan` blanks it, and so do ten minutes, as for a move's plan (`acp/move.ts`).
 * - `applyHandoffWork` names the plan's token, the target and a request id. In ONE transaction it queues the capture, writes the row (`acpHandoffWork`) and
 *   puts the marker on the session that holds every other action of the chat, as a move does.
 * - `runHandoffSwitch`, scheduled by the computer's answer, has `switchHandoff` judge everything again and switch through `writeSwitch`, or give up and leave the
 *   chat where it was. The row is what it decides on, so the first computer may be gone by then.
 * - `deleteHandoffBranch` asks either computer to take the branch off the remote again. Nothing deletes it by itself.
 */
import type { Infer } from "lunorash/server";
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { loadEligibleThread } from "../devices/internal";
import { createAcpCall } from "../devices/lib/acp-call";
import { isDeviceInScope, resolveThreadProject } from "../devices/lib/scope";
import { folderFactsOf, isDesktopApp, isDeviceOnline, isHandoffCapable, isStartModelCapable } from "../devices/lib/state";
import { claimedAtOf, claimOnce } from "../lib/claim-once";
import type { SessionUser } from "../lib/auth-types";
import { authAction, authMutation, authQuery, rateLimit } from "../lib/crpc";
import { sha256Hex } from "../lib/crypto";
import { logger } from "../lib/logger";
import { patchRow } from "../lib/patch";
import { checkRateLimit } from "../lib/rate-limiter";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { isThreadLocked } from "../lib/thread-lock";
import { MAX_LENGTH } from "../lib/validators";
import type { Caller } from "./lib/carry-judge";
import { judgeCarry, reasonOfCallError } from "./lib/carry-judge";
import { freeHandoffSession, reasonOfHandoffCall } from "./lib/handoff-end";
import { isHandoffOn } from "./lib/handoff-flag";
import { wouldBringCodexAKeysPrompt } from "./lib/codex-keys";
import type { HandoffReason } from "./lib/handoff-result";
import { parseHandoffOutput } from "./lib/handoff-result";
import type { HandoffWork } from "./lib/handoff-work";
import { failHandoff, handoffsOfThread } from "./lib/handoff-work";
import { ownHostThread } from "./lib/host-thread";
import { dropMovePlan } from "./lib/move-end";
import type { MoveReason } from "./lib/move-marker";
import { activeMove, MOVE_COPY_BOUND_MS, MOVE_READY_BOUND_MS, MOVE_SWITCH_RETRY_MS, MOVE_SWITCH_STEP_MS } from "./lib/move-marker";
import { clearMovePlanOutput } from "./lib/move-plan";
import { isPlanToken } from "./lib/move-result";
import { hostOrganizationOf, hostOrganizationRefusalCode } from "./lib/organization-cap";
import { sessionOfThread } from "./lib/sessions";
import { offerOf } from "./lib/start";
import { liveHostStream } from "./lib/waiting-requests";
import { carriedModel, reportedModels } from "./lib/start-model";
import { HostStartRefused, switchForHandoff } from "./switch";
import { vHandoffReason, vHandoffState } from "./validators";

/** How long a request id is remembered: the same request replayed after a lost answer is the same handoff. */
const HANDOFF_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;
const HANDOFF_CLAIM_SCOPE = "host-handoff";

type Device = Doc<"devices">;
type Offer = NonNullable<Device["acpOffers"]>[number];

/** The pair on another computer the chat is to go to, by the ids its offer names. */
const vTarget = v.object({ agentKey: v.string().max(128), folderId: v.string().max(128), hostId: v.id("devices") });

type Target = Infer<typeof vTarget>;

const vCounts = v.object({ changed: v.number(), deleted: v.number(), new: v.number() });

/** What a plan read hands the client: the closed document the computer signed, minus its phrase. */
const vReadPlan = v.object({
    commits: v.number(),
    more: v.boolean(),
    rows: v.array(
        v.object({
            change: v.union(v.literal("changed"), v.literal("deleted"), v.literal("new")),
            fate: v.union(v.literal("copied"), v.literal("stays")),
            path: v.string(),
            why: v.optional(
                v.union(
                    v.literal("filtered"),
                    v.literal("hard_linked"),
                    v.literal("hidden"),
                    v.literal("ignored"),
                    v.literal("large_file"),
                    v.literal("looks_secret"),
                    v.literal("nested_repository"),
                    v.literal("not_a_file"),
                    v.literal("secret"),
                    v.literal("submodule"),
                    v.literal("too_large"),
                ),
            ),
        }),
    ),
    token: v.string(),
    totals: v.object({ copied: vCounts, stays: vCounts }),
    unnamed: v.number(),
});

/** `isUnnamed`: the folder names no repository at the moment, which its computer may still do (its app just started, or the backend did not answer it). */
type JudgedTarget = { device: Device; offer: Offer; reason?: undefined } | { isUnnamed?: boolean; reason: HandoffReason };

/**
 * Whether the chat may go to this pair with its work: one of the caller's own desktop apps that knows how to fetch it, in the chat's project, with the folder's
 * worktrees switch on, and a folder of the very repository the work is in (`repoKey`, which the computer judges again from its own remote).
 */
const judgeTarget = async (
    ctx: MutationCtx,
    args: { repoKey: string | undefined; session: Doc<"acpSessions">; sourceDeviceId: Id<"devices">; target: Target; thread: Doc<"threads">; userId: string },
): Promise<JudgedTarget> => {
    const { repoKey, session, sourceDeviceId, target, thread, userId } = args;
    // From the primary: the device's pairing and project scope decide the switch, and a replica can still show them as they were.
    const device = await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: target.hostId, userId } });
    const offer = offerOf(device, target.agentKey, target.folderId);

    // The same computer has the work already: a chat goes into a worktree there by a move.
    if (!device?.encryptedSecret || device.revokedAt !== undefined || !offer || device._id === sourceDeviceId) {
        return { reason: "target_unavailable" };
    }

    // Judged before the work is pushed: the switch would refuse the conversation for it (`switch.ts#handoffFor`).
    if (await wouldBringCodexAKeysPrompt(ctx, { agent: offer, from: session, thread })) {
        return { reason: "key_codex_refused" };
    }

    // The model the chat's next session of that agent starts on, there as here (`openHostSession`).
    const model = await carriedModel(ctx, thread._id, offer.agentKey);

    if (!isHandoffCapable(device) || device.platform === "windows" || (model !== undefined && !isStartModelCapable(device))) {
        return { reason: "target_outdated" };
    }

    if (!isDeviceInScope(device, await resolveThreadProject(ctx, thread, userId, [device], { primary: true }))) {
        return { reason: "target_unavailable" };
    }

    const folder = folderFactsOf(device, offer.folderId);

    if (repoKey === undefined || folder.repoKey !== repoKey) {
        return { isUnnamed: folder.repoKey === undefined, reason: "different_repository" };
    }

    if (!folder.worktrees) {
        return { reason: "worktrees_off" };
    }

    // An agent that has reported no such model there would not be started: told before the work is pushed, not after.
    if (model !== undefined) {
        const reported = await reportedModels(ctx, { agentKey: offer.agentKey, deviceId: device._id, userId });

        if (reported?.optionId !== model.optionId || reported.models.every(({ value }) => value !== model.valueId)) {
            return { reason: "target_model" };
        }
    }

    return isDeviceOnline(device, ctx.now) ? { device, offer } : { reason: "target_offline" };
};

/** A reason of the checks shared with a move. The ones only a worktree of the same folder has are never given for a handoff. */
const handoffReasonOf = (reason: MoveReason): HandoffReason => {
    const known = vHandoffReason.safeParse(reason);

    return known.ok ? known.value : "failed";
};

interface CarryAllowed {
    device: Device;
    organizationId: string | undefined;
    reason?: undefined;
    repoKey: string;
    session: Doc<"acpSessions">;
}

/** Both ends, read in the one mutation that queues the call. */
const judgeHandoff = async (ctx: MutationCtx, caller: Caller, threadId: Id<"threads">, target: Target): Promise<CarryAllowed | { reason: HandoffReason }> => {
    const judged = await judgeCarry(ctx, caller, threadId, "acp_handoff");

    if (judged.reason !== undefined) {
        return { reason: handoffReasonOf(judged.reason) };
    }

    const { device, organizationId, session, thread } = judged;
    const { repoKey } = folderFactsOf(device, session.folderId);

    if (repoKey === undefined) {
        return { reason: "no_remote" };
    }

    const { reason } = await judgeTarget(ctx, { repoKey, session, sourceDeviceId: device._id, target, thread, userId: caller.userId });

    return reason === undefined ? { device, organizationId, repoKey, session } : { reason };
};

/** What a call that could not be queued is told as. */
const callReason = (error: Parameters<typeof reasonOfCallError>[0]): HandoffReason => handoffReasonOf(reasonOfCallError(error));

/** What the checks need of the person, resolved from their session by the action that read the flag. */
const vCaller = v.object({
    activeOrganization: v.optional(v.object({ id: v.string() })),
    impersonatedBy: v.optional(v.string()),
    userId: v.string(),
});

const callerOf = (user: SessionUser): Infer<typeof vCaller> => {
    return {
        userId: user.userId,
        ...(user.activeOrganization && { activeOrganization: { id: user.activeOrganization.id } }),
        ...(user.impersonatedBy && { impersonatedBy: user.impersonatedBy }),
    };
};

const vPlanInput = { target: vTarget, threadId: v.id("threads") };
const vPlanStart = v.union(v.object({ callId: v.string() }), v.object({ reason: vHandoffReason }));

/** Asks the computer what of this chat's work would go to the target (a dry run): nothing is changed, pushed or held. An action, for the flag. */
export const planHandoffWork = authAction
    .use(rateLimit("hosts/answer"))
    .input(vPlanInput)
    .output(vPlanStart)
    .action(async ({ args, ctx }): Promise<Infer<typeof vPlanStart>> => {
        if (!(await isHandoffOn(ctx.user.userId))) {
            ctx.log.event("acp.plan_handoff_work", { reason: "switched_off", sent: false });

            return { reason: "switched_off" };
        }

        return await ctx.runMutation(internal.acp.handoff.queueHandoffPlan, { ...args, caller: callerOf(ctx.user) });
    });

export const queueHandoffPlan = internalMutation
    .input({ ...vPlanInput, caller: vCaller })
    .output(vPlanStart)
    .mutation(async ({ args, ctx }) => {
        const { caller } = args;
        const judged = await judgeHandoff(ctx, caller, args.threadId, args.target);

        if (judged.reason !== undefined) {
            ctx.log.event("acp.plan_handoff_work", { reason: judged.reason, sent: false });

            return { reason: judged.reason };
        }

        const { device, repoKey, session } = judged;
        const call = await createAcpCall(
            ctx,
            {
                deviceId: device._id,
                input: { mode: "plan", repoKey, sessionId: session.hostSessionId },
                kind: "acp_handoff",
                threadId: args.threadId,
                userId: caller.userId,
                withoutTitle: true,
            },
            ctx.now,
        );

        if ("error" in call) {
            ctx.log.event("acp.plan_handoff_work", { reason: callReason(call.error), sent: false });

            return { reason: callReason(call.error) };
        }

        // The session holds its latest dry run, a move's or a handoff's: an earlier list is blanked now, and a removed computer or chat blanks this one.
        await dropMovePlan(ctx, session);
        await patchRow(ctx.db, "acpSessions", session, { movePlanCallId: call.callId as Id<"deviceCalls"> });

        ctx.log.event("acp.plan_handoff_work", { sent: true });

        return { callId: call.callId };
    });

const planReadOf = (
    call: Doc<"deviceCalls">,
): { plan: Infer<typeof vReadPlan>; state: "ready" } | { reason: HandoffReason; state: "failed" } | { state: "cleared" } | { state: "waiting" } => {
    if (call.status === "pending" || call.status === "claimed") {
        return { state: "waiting" };
    }

    if (call.status !== "completed") {
        return { reason: reasonOfHandoffCall(call), state: "failed" };
    }

    const document = parseHandoffOutput(call.output);

    if (document?.phrase !== "planned") {
        return { state: "cleared" };
    }

    const { commits, more, rows, token, totals, unnamed } = document;

    return { plan: { commits, more, rows, token, totals, unnamed }, state: "ready" };
};

/**
 * How a plan the caller asked for stands, and, once it answered, its list. Reads only the caller's own `acp_handoff` call of this thread; any other id, thread
 * or kind, a chat locked or deleted since, and a session an admin is impersonating read as `cleared`. A query, so nothing keeps its result.
 */
export const getHandoffPlan = authQuery
    .input({ callId: v.string().max(MAX_LENGTH.id), threadId: v.id("threads") })
    .output(
        v.union(
            v.object({ state: v.literal("waiting") }),
            v.object({ plan: vReadPlan, state: v.literal("ready") }),
            v.object({ reason: vHandoffReason, state: v.literal("failed") }),
            v.object({ state: v.literal("cleared") }),
        ),
    )
    .query(async ({ args, ctx }) => {
        const { impersonatedBy, userId } = ctx.user;
        const callId = ctx.db.normalizeId("deviceCalls", args.callId);
        const call = callId ? await ctx.db.deviceCalls.findFirst({ where: { _id: callId, threadId: args.threadId, toolName: "acp_handoff", userId } }) : null;
        const thread = call && !impersonatedBy ? await ownHostThread(ctx, args.threadId, userId) : null;
        const result = !call || !thread || thread.deletingAt !== undefined || isThreadLocked(thread) ? ({ state: "cleared" } as const) : planReadOf(call);

        ctx.log.event("acp.get_handoff_plan", { state: result.state });

        return result;
    });

/** The owner's client has the list `getHandoffPlan` gave it: it is blanked now. Idempotent, and answers nothing. */
export const acknowledgeHandoffPlan = authMutation
    .use(rateLimit("hosts/answer"))
    .input({ callId: v.string().max(MAX_LENGTH.id), threadId: v.id("threads") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const callId = ctx.db.normalizeId("deviceCalls", args.callId);
        const call = callId
            ? await ctx.db.deviceCalls.findFirst({ where: { _id: callId, threadId: args.threadId, toolName: "acp_handoff", userId: ctx.user.userId } })
            : null;

        if (call) {
            await clearMovePlanOutput(ctx, call._id);
        }

        ctx.log.event("acp.acknowledge_handoff_plan", { found: call !== null });

        return null;
    });

/** Whether a computer whose signature was verified may be given its account's key (`acp/http.ts#hostRepoKeyHttpAction`): the desktop app itself, within the budget of its posts. */
export const admitRepoKeyRequest = internalMutation
    .input({ deviceId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(v.literal("admitted"), v.literal("limited"), v.literal("refused")))
    .mutation(async ({ args, ctx }) => {
        const limited = await checkRateLimit(ctx, "hosts/ingest:free", { key: args.deviceId });

        if (!limited.ok) {
            return "limited";
        }

        const deviceId = ctx.db.normalizeId("devices", args.deviceId);
        const device = deviceId ? await ctx.db.devices.findFirst({ where: { _id: deviceId } }) : null;

        return device?.encryptedSecret && device.revokedAt === undefined && isDesktopApp(device) ? "admitted" : "refused";
    });

/** The ids of one handoff: eight hex digits each for the branch and for the worktree, made here from the thread and the request and never taken from a client. */
const handoffIdsOf = async (threadId: Id<"threads">, requestId: string): Promise<{ handoffId: string; worktreeId: string }> => {
    const digest = await sha256Hex(`handoff:${threadId}:${requestId}`);

    return { handoffId: digest.slice(0, 8), worktreeId: digest.slice(8, 16) };
};

const vApplyInput = { ...vPlanInput, requestId: v.string().max(MAX_LENGTH.id), token: v.string().max(64) };
const vStarted = v.union(v.object({ started: v.literal(true) }), v.object({ reason: vHandoffReason }));

/** Starts the handoff the plan described: the push the person confirmed, then the switch. An action, for the flag. How it goes is read with `getHandoffWork`. */
export const applyHandoffWork = authAction
    .use(rateLimit("hosts/start"))
    .input(vApplyInput)
    .output(vStarted)
    .action(async ({ args, ctx }): Promise<Infer<typeof vStarted>> => {
        if (!(await isHandoffOn(ctx.user.userId))) {
            ctx.log.event("acp.apply_handoff_work", { reason: "switched_off", sent: false });

            return { reason: "switched_off" };
        }

        return await ctx.runMutation(internal.acp.handoff.queueHandoffCapture, { ...args, caller: callerOf(ctx.user) });
    });

/**
 * Queues the signed capture and, in the same transaction, writes its row and the marker on the chat's session. A request id replayed after a lost answer is the
 * same handoff.
 */
export const queueHandoffCapture = internalMutation
    .input({ ...vApplyInput, caller: vCaller })
    .output(vStarted)
    .mutation(async ({ args, ctx }) => {
        const { caller } = args;
        const { userId } = caller;
        const { now } = ctx;

        if (args.requestId.length === 0 || !isPlanToken(args.token)) {
            return { reason: "failed" as const };
        }

        const key = `${userId}:${args.threadId}:${args.requestId}`;

        if ((await claimedAtOf(ctx, HANDOFF_CLAIM_SCOPE, key)) !== null) {
            ctx.log.event("acp.apply_handoff_work", { replay: true, sent: true });

            return { started: true as const };
        }

        const judged = await judgeHandoff(ctx, caller, args.threadId, args.target);

        if (judged.reason !== undefined) {
            ctx.log.event("acp.apply_handoff_work", { reason: judged.reason, sent: false });

            return { reason: judged.reason };
        }

        const { device, organizationId, repoKey, session } = judged;
        const { handoffId, worktreeId } = await handoffIdsOf(args.threadId, args.requestId);
        const call = await createAcpCall(
            ctx,
            {
                deviceId: device._id,
                input: { handoffId, mode: "capture", repoKey, sessionId: session.hostSessionId, token: args.token },
                kind: "acp_handoff",
                threadId: args.threadId,
                userId,
                withoutTitle: true,
            },
            now,
        );

        if ("error" in call) {
            ctx.log.event("acp.apply_handoff_work", { reason: callReason(call.error), sent: false });

            return { reason: callReason(call.error) };
        }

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
            moveKind: "handoff",
            movePlanCallId: undefined,
        });

        const workId = await ctx.db.insert("acpHandoffWork", {
            branch: `neore/handoff/${handoffId}`,
            callId: call.callId,
            createdAt: now,
            handoffId,
            ...(organizationId !== undefined && { organizationId }),
            repoKey,
            requestId: args.requestId,
            sessionId: session._id,
            sourceDeviceId: device._id,
            sourceFolderId: session.folderId,
            state: "planned",
            targetAgentKey: args.target.agentKey,
            targetDeviceId: args.target.hostId,
            targetFolderId: args.target.folderId,
            threadId: args.threadId,
            updatedAt: now,
            userId,
            worktreeId,
        });

        await claimOnce(ctx, HANDOFF_CLAIM_SCOPE, key, HANDOFF_CLAIM_TTL_MS, userId);
        await runAfterOnShard(ctx.scheduler, MOVE_COPY_BOUND_MS + 1000, internal.acp.handoff.expireHandoff, { workId }, userId);

        ctx.log.event("acp.apply_handoff_work", { sent: true });

        return { started: true as const };
    });

/** Whether the switch of a captured handoff has been made: its worktree is the one the chat's newest session asked for. */
const isSwitched = async (ctx: Pick<MutationCtx, "db">, row: HandoffWork): Promise<boolean> => {
    const newest = await sessionOfThread(ctx, row.threadId);

    return newest?.worktreeId === row.worktreeId;
};

/** Turns a handoff that nothing ended into `failed` once its bound passed, and frees the chat. One that switched, or ended, is left. */
export const expireHandoff = internalMutation
    .input({ workId: v.id("acpHandoffWork") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const { now } = ctx;
        const row = await ctx.db.get("acpHandoffWork", args.workId);
        const bound = row?.state === "planned" ? MOVE_COPY_BOUND_MS : MOVE_READY_BOUND_MS;

        if (!row || (row.state !== "planned" && row.state !== "captured") || now < row.updatedAt + bound || (await isSwitched(ctx, row))) {
            return null;
        }

        // The capture's own call ends first (`MOVE_COPY_BOUND_MS`), so one that is still open here was lost: whether the computer had it says whether it may have pushed.
        const callId = row.state === "planned" ? ctx.db.normalizeId("deviceCalls", row.callId) : null;
        const call = callId ? await ctx.db.get("deviceCalls", callId) : null;

        await failHandoff(ctx, row, "timed_out", now, { maybeOnRemote: call?.claimedAt !== undefined });
        await freeHandoffSession(ctx, row);

        return null;
    });

type SwitchJudgement =
    | { fail: HandoffReason }
    | { retry: HandoffReason }
    | { device: Device; offer: Offer; session: Doc<"acpSessions">; thread: Doc<"threads"> };

/** Everything the switch depends on, read again. The computer the work came from is not asked: it has done its part, and may have been closed. */
const judgeSwitch = async (ctx: MutationCtx, row: HandoffWork): Promise<SwitchJudgement> => {
    const { userId } = row;
    const thread = await ctx.db.threads.findFirst({ consistency: "primary", where: { _id: row.threadId, userId } });

    if (!thread || thread.deleted === true || thread.deletingAt !== undefined) {
        return { fail: "not_found" };
    }

    if (thread.status === "archived") {
        return { fail: "archived" };
    }

    if (isThreadLocked(thread)) {
        return { fail: "locked" };
    }

    // Made public, shared or a group chat since the confirmation: nobody else's text goes to a computer, the rule every start is held to.
    if (!(await loadEligibleThread(ctx, row.threadId, userId))) {
        return { fail: "unsupported" };
    }

    const session = await sessionOfThread(ctx, row.threadId);

    // The chat went on in another session meanwhile (a switch, a `/clear`): its work is no longer what was captured.
    if (session?._id !== row.sessionId) {
        return { fail: "session_not_open" };
    }

    if ((await hostOrganizationRefusalCode(ctx, hostOrganizationOf(thread, row.organizationId), userId)) !== null) {
        return { fail: "organization" };
    }

    const target = await judgeTarget(ctx, {
        repoKey: row.repoKey,
        session,
        sourceDeviceId: row.sourceDeviceId,
        target: { agentKey: row.targetAgentKey, folderId: row.targetFolderId, hostId: row.targetDeviceId },
        thread,
        userId,
    });

    if (target.reason !== undefined) {
        return target.reason === "target_offline" || target.isUnnamed === true ? { retry: target.reason } : { fail: target.reason };
    }

    if (session.status === "starting" || session.status === "busy" || (await liveHostStream(ctx, row.threadId))) {
        return { retry: "busy" };
    }

    return { device: target.device, offer: target.offer, session, thread };
};

/** Scheduled by the computer's answer on the owner's shard: reads the flag, and has the switch made (`switchHandoff`). */
export const runHandoffSwitch = internalAction
    .input({ workId: v.id("acpHandoffWork") })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        const userId = await ctx.runQuery(internal.acp.handoff.getHandoffOwner, args);

        if (userId !== null) {
            await ctx.runMutation(internal.acp.handoff.switchHandoff, { ...args, isOn: await isHandoffOn(userId) });
        }

        return null;
    });

export const getHandoffOwner = internalQuery
    .input({ workId: v.id("acpHandoffWork") })
    .output(v.union(v.null(), v.string()))
    .query(async ({ args, ctx }) => {
        const row = await ctx.db.get("acpHandoffWork", args.workId);

        return row?.state === "captured" ? row.userId : null;
    });

/**
 * The switch of a captured handoff. A busy chat, a target that is offline or names no repository at the moment, and a flag that is off (as it reads when PostHog
 * does not answer) are tried again every `MOVE_SWITCH_STEP_MS` for at most `MOVE_SWITCH_RETRY_MS`; then, or for a reason that will not pass, the row turns
 * `failed` and the chat is where it was, its folder untouched and the branch on the remote for the person to keep or delete. Idempotent: it decides on the
 * row and the chat's newest session.
 */
export const switchHandoff = internalMutation
    .input({ isOn: v.boolean(), workId: v.id("acpHandoffWork") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const { now } = ctx;
        const row = await ctx.db.get("acpHandoffWork", args.workId);

        if (row?.state !== "captured" || row.seal === undefined || (await isSwitched(ctx, row))) {
            return null;
        }

        const fail = async (reason: HandoffReason): Promise<void> => {
            await failHandoff(ctx, row, reason, now);
            await freeHandoffSession(ctx, row);
            ctx.log.event("acp.run_handoff_switch", { reason, switched: false });
        };
        const tryAgain = async (reason: HandoffReason): Promise<void> => {
            if (now + MOVE_SWITCH_STEP_MS <= row.updatedAt + MOVE_SWITCH_RETRY_MS) {
                await runAfterOnShard(ctx.scheduler, MOVE_SWITCH_STEP_MS, internal.acp.handoff.runHandoffSwitch, { workId: args.workId }, row.userId);

                return;
            }

            await fail(reason);
        };
        const judged = await judgeSwitch(ctx, row);

        if (!args.isOn && !("fail" in judged)) {
            await tryAgain("switched_off");

            return null;
        }

        if ("fail" in judged) {
            await fail(judged.fail);

            return null;
        }

        if ("retry" in judged) {
            await tryAgain(judged.retry);

            return null;
        }

        const { device, offer, session, thread } = judged;
        const marker = session.move;

        // The marker has done its work: the switch ends this session, and an ending session's marker would be told as interrupted.
        await freeHandoffSession(ctx, row);

        try {
            await switchForHandoff(ctx, { device, now, offer, seal: row.seal, session, thread, work: row });
            ctx.log.event("acp.run_handoff_switch", { switched: true });
        } catch (error) {
            // Only the refusal of the start is tried again; anything else is a bug, logged by its class, and rolls the transaction back.
            if (!(error instanceof HostStartRefused)) {
                logger.error("acp: the switch of a handoff failed", {
                    errorClass: error instanceof Error ? error.constructor.name : typeof error,
                    threadId: thread._id,
                });

                throw error;
            }

            // A refused start took its own row back (`startOn`): the chat is as it was, but for the marker.
            const fresh = await ctx.db.get("acpSessions", session._id);

            if (fresh && marker) {
                await patchRow(ctx.db, "acpSessions", fresh, { move: marker, moveKind: "handoff" });
            }

            await tryAgain("failed");
        }

        return null;
    });

/** The computers of a handoff that can be asked to delete its branch now, by the folder each has of the repository. */
const deletersOf = async (ctx: Pick<QueryCtx, "db">, row: HandoffWork, now: number): Promise<{ device: Device; folderId: string }[]> => {
    const source = { deviceId: row.sourceDeviceId, folderId: row.sourceFolderId };
    // Without a seal only the computer that pushed knows which commit to look for.
    const ends = row.seal === undefined ? [source] : [{ deviceId: row.targetDeviceId, folderId: row.targetFolderId }, source];
    const found: { device: Device; folderId: string }[] = [];

    for (const { deviceId, folderId } of ends) {
        const device = await ctx.db.devices.findFirst({ where: { _id: deviceId, userId: row.userId } });

        if (
            device?.encryptedSecret &&
            device.revokedAt === undefined &&
            isHandoffCapable(device) &&
            device.platform !== "windows" &&
            isDeviceOnline(device, now) &&
            device.acpOffers?.some((offer) => offer.folderId === folderId) &&
            // One that names no repository (the flag is off for the account) is asked all the same: it judges its own remote before it deletes.
            [row.repoKey, undefined].includes(folderFactsOf(device, folderId).repoKey)
        ) {
            found.push({ device, folderId });
        }
    }

    return found;
};

/** The branch was pushed, or its push was under way when the computer was last heard of. */
const isKnownToRemote = (row: HandoffWork): boolean => row.seal !== undefined || row.maybeOnRemote === true;

/** Whether the branch is on the remote as far as the row knows, or may be, and nothing is still to be fetched from it. */
const isDeletable = async (ctx: Pick<QueryCtx, "db">, row: HandoffWork, now: number): Promise<boolean> => {
    if (!isKnownToRemote(row) || (row.state !== "captured" && row.state !== "failed" && row.state !== "fetched")) {
        return false;
    }

    if (row.state !== "captured") {
        return true;
    }

    // Captured and not fetched: only once the session that was to fetch it is over.
    const newest = await sessionOfThread(ctx, row.threadId);

    return newest?.worktreeId === row.worktreeId && newest.status === "ended" && activeMove(newest, now) === undefined;
};

/**
 * Where the newest handoff of this chat stands, for its owner: the branch's name, counts, a state and a fixed reason, and the computers that can be asked to
 * delete the branch now. `null` for a chat that has none left to tell of, that is not the caller's own, or that is locked, and under impersonation.
 */
export const getHandoffWork = authQuery
    .input({ threadId: v.id("threads") })
    .output(
        v.union(
            v.null(),
            v.object({
                branch: v.string(),
                commitsAhead: v.number(),
                deleteFrom: v.array(v.object({ deviceId: v.string(), name: v.string() })),
                deleteReason: v.optional(vHandoffReason),
                deleting: v.boolean(),
                fileCount: v.number(),
                id: v.string(),
                /** With `onRemote`: nobody heard how the push ended, so the branch may be there or not. */
                maybe: v.boolean(),
                /** The branch is on the remote, or may be, and can be deleted. */
                onRemote: v.boolean(),
                reason: v.optional(vHandoffReason),
                requestId: v.string(),
                state: vHandoffState,
            }),
        ),
    )
    .query(async ({ args, ctx }) => {
        const { impersonatedBy, userId } = ctx.user;
        const thread = impersonatedBy ? null : await ownHostThread(ctx, args.threadId, userId);

        if (!thread || thread.deletingAt !== undefined || isThreadLocked(thread)) {
            return null;
        }

        const rows = await handoffsOfThread(ctx, args.threadId);
        // The newest one; once its branch is gone, an older one whose branch is still there.
        const row = rows.find((candidate, index) => candidate.state !== "deleted" && (index === 0 || isKnownToRemote(candidate)));

        if (!row) {
            return null;
        }

        const deletable = await isDeletable(ctx, row, ctx.now);
        const deleters = deletable ? await deletersOf(ctx, row, ctx.now) : [];

        ctx.log.event("acp.get_handoff_work", { state: row.state });

        return {
            branch: row.branch,
            commitsAhead: row.commitsAhead ?? 0,
            deleteFrom: deleters.map(({ device }) => {
                return { deviceId: device._id as string, name: device.name };
            }),
            deleting: row.deletingUntil !== undefined && ctx.now < row.deletingUntil,
            fileCount: row.fileCount ?? 0,
            id: row._id as string,
            maybe: row.seal === undefined,
            onRemote: deletable,
            requestId: row.requestId,
            state: row.state,
            ...(row.deleteReason !== undefined && { deleteReason: row.deleteReason }),
            ...(row.reason !== undefined && { reason: row.reason }),
        };
    });

/** Asks one of the two computers to take the branch off the remote: the one thing that ever does. The computer deletes it only while it holds the commit that was pushed. */
export const deleteHandoffBranch = authMutation
    .use(rateLimit("hosts/answer"))
    .input({ deviceId: v.id("devices"), threadId: v.id("threads"), workId: v.id("acpHandoffWork") })
    .output(v.union(v.object({ started: v.literal(true) }), v.object({ reason: vHandoffReason })))
    .mutation(async ({ args, ctx }) => {
        const { impersonatedBy, userId } = ctx.user;
        const { now } = ctx;

        if (impersonatedBy) {
            throw new LunoraError("FORBIDDEN", "A branch cannot be deleted while impersonating");
        }

        const thread = await ownHostThread(ctx, args.threadId, userId);
        const row = await ctx.db.get("acpHandoffWork", args.workId);

        if (!thread || thread.deletingAt !== undefined || !row || row.userId !== userId || row.threadId !== args.threadId) {
            return { reason: "not_found" as const };
        }

        if (isThreadLocked(thread)) {
            return { reason: "locked" as const };
        }

        if (!(await isDeletable(ctx, row, now)) || (row.deletingUntil !== undefined && now < row.deletingUntil)) {
            return { reason: "busy" as const };
        }

        const deleters = await deletersOf(ctx, row, now);
        const chosen = deleters.find(({ device }) => device._id === args.deviceId);

        if (!chosen) {
            return { reason: "offline" as const };
        }

        const call = await createAcpCall(
            ctx,
            {
                deviceId: chosen.device._id,
                input: {
                    folderId: chosen.folderId,
                    handoffId: row.handoffId,
                    mode: "delete",
                    repoKey: row.repoKey,
                    ...(row.seal !== undefined && { seal: row.seal }),
                },
                kind: "acp_handoff",
                threadId: args.threadId,
                userId,
                withoutTitle: true,
            },
            now,
        );

        if ("error" in call) {
            return { reason: callReason(call.error) };
        }

        await patchRow(ctx.db, "acpHandoffWork", row, {
            deleteCallId: call.callId,
            deleteReason: undefined,
            deletingUntil: now + MOVE_COPY_BOUND_MS,
            updatedAt: now,
        });

        ctx.log.event("acp.delete_handoff_branch", { sent: true });

        return { started: true as const };
    });
