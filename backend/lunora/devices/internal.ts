/**
 * Device execution — the server side of the relay: which devices a run may
 * reach, creating and signing a call, the state the waiting tool polls, and
 * the housekeeping sweep. Called by the tool proxy (`chat/lib/device-tools.ts`).
 */
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { internalMutation, internalQuery } from "../_generated/server";
import { ACP_CLEARED } from "../acp/lib/constants";
import { HOST_DID_NOT_ANSWER, onAcpCallEnded } from "../acp/lib/calls";
import { internal } from "../_generated/internal";
import { isSignInLive } from "../auth/lib/caller-session";
import { isAccountDeletionUnderway } from "../gdpr/deletion-guard";
import { isAccountClosed } from "../organization-security/access-rows";
import { threadHandoffTaint, threadSummaryTaint, threadUnattendedTaint } from "../agent/thread-summary-taint";
import { activeGoalsOf } from "../chat/goals/rows";
import { checkRateLimit } from "../lib/rate-limiter";
import { MAX_LENGTH } from "../lib/validators";
import {
    DEVICE_CALL_RETENTION_MS,
    ENDED_APPROVAL_MESSAGE,
    isSettingsTool,
    MAX_DEVICE_INPUT_BYTES,
    MAX_DEVICES_PER_USER,
    MAX_OPEN_CALLS_PER_DEVICE,
    MAX_WAKES_PER_THREAD,
    PAIRING_REVOCATION_RETENTION_MS,
    PAIRING_REVOKED_CODE,
    SHELL_JOB_STOP_TOOL,
    USAGE_ANSWER_KEPT_MS,
} from "./lib/constants";
import { isDeviceInScope, resolveThreadProject } from "./lib/scope";
import { recordFirstSignedUse } from "./lib/state";
import { utf8Length } from "./lib/signing";
import { isOwnBrowser } from "./lib/extension";
import { asksWake, insertSignedCall, offersWake, wakeReportDeadlineMs, wakingCalls } from "./lib/jobs";
import { wakePayer } from "./lib/wake-payer";
import { decryptKey } from "../lib/encryption";
import { announceNewDevice, assertRoomForDevice, insertDevice, sendDevicePairedAlert } from "./lib/register";
import { readRemovalNotice } from "./lib/removal-notice";
import { mergeTaint } from "./lib/taint";
import { clearMachineFromProjects } from "../projects/machine-location";
import { noteShardActivity } from "../lib/shard-housekeeping";
import { type RunAfter, runAfterWithRetry } from "../lib/shard-scheduler";
import { isSimulatorTool, parseSimulatorOutput } from "./lib/simulator-output";
import { countOpenCalls, isAcpTool, isDeviceOnline, isDeviceOutdated, isTerminalCallStatus, OPEN_CALL_STATUSES, usesActionBudget } from "./lib/state";
import { vDeviceCallStatus, vDeviceManifestTool, vDevicePlatform, vDeviceTaintSource } from "./validators";
import { threadIsShared } from "../agent/live-grant";

type ThreadRow = Pick<Doc<"threads">, "deleted" | "externalThreadId" | "groupChat" | "isPublic" | "orgSharedWith" | "userId">;

/**
 * Whether a thread may reach its owner's devices at all: the run's user owns it
 * and nobody else's text can be in its context — not shared (with a person or
 * an organization), not public, not a group chat, not a messenger conversation. Pure; pinned by `internal.test.ts`.
 */
export const isDeviceEligibleThread = (thread: ThreadRow | null, userId: string, hasGrants: boolean): boolean =>
    thread !== null &&
    thread.deleted !== true &&
    thread.userId === userId &&
    thread.isPublic !== true &&
    thread.orgSharedWith === undefined &&
    thread.groupChat === undefined &&
    thread.externalThreadId === undefined &&
    !hasGrants;

/** The thread when {@link isDeviceEligibleThread} admits it for this user (a grant is looked up here), else null. */
export const loadEligibleThread = async (ctx: Pick<QueryCtx, "db">, threadId: Doc<"threads">["_id"], userId: string): Promise<Doc<"threads"> | null> => {
    const thread = await ctx.db.get("threads", threadId);

    return isDeviceEligibleThread(thread, userId, thread !== null && (await threadIsShared(ctx, thread))) ? thread : null;
};

/**
 * Whether a run may use this device at all, by who started it. Nobody approves a call at a machine paired by code, so only the
 * owner's own turn reaches one: a run that an admin acting as them or their browser extension started, or that does not say, gets none.
 * At a desktop the person decides on each call.
 */
const mayRunReach = (device: Pick<Doc<"devices">, "transport">, impersonated: boolean | undefined): boolean =>
    device.transport !== "headless" || impersonated === false;

/**
 * The devices an interactive run in this thread may call, with their verified
 * manifests — or `null` when the thread is not eligible. Offline devices,
 * unpaired rows, empty manifests and devices whose project scope leaves this
 * thread out are left out, so the model never sees a tool it cannot reach.
 */
export const getDeviceToolContext = internalQuery
    // `now` from the caller (an action), so the query stays deterministic. `impersonated` as the run recorded it: absent is not known.
    .input({ impersonated: v.optional(v.boolean()), now: v.number(), threadId: v.id("threads"), userId: v.string() })
    .output(
        v.union(
            v.null(),
            v.object({
                devices: v.array(
                    v.object({
                        deviceId: v.string(),
                        name: v.string(),
                        // The browser the person is signed in with: offered only while its flag is on, which the caller asks (`lib/extension.ts`).
                        ownBrowser: v.boolean(),
                        tools: v.array(vDeviceManifestTool),
                        // A machine paired by code: nobody is asked there, its owner's local rules decide.
                        unattended: v.boolean(),
                    }),
                ),
                // What the thread's summaries and takeover already carried when the run's context was built.
                taintedBy: v.array(vDeviceTaintSource),
            }),
        ),
    )
    .query(async ({ args, ctx }) => {
        const thread = await loadEligibleThread(ctx, args.threadId, args.userId);

        if (!thread) {
            return null;
        }

        const { now } = args;
        const { page } = await ctx.db.devices.findMany({ orderBy: [{ createdAt: "asc" }], where: { userId: args.userId } });
        const projectId = await resolveThreadProject(ctx, thread, args.userId, page);

        return {
            devices: page
                .filter(
                    (device) =>
                        device.encryptedSecret !== undefined &&
                        mayRunReach(device, args.impersonated) &&
                        (device.manifest?.length ?? 0) > 0 &&
                        isDeviceOnline(device, now) &&
                        isDeviceInScope(device, projectId),
                )
                .map((device) => {
                    return {
                        deviceId: device._id as string,
                        name: device.name,
                        ownBrowser: isOwnBrowser(device),
                        tools: device.manifest ?? [],
                        unattended: device.transport === "headless",
                    };
                }),
            taintedBy: mergeTaint(await threadSummaryTaint(ctx, args.threadId), await threadHandoffTaint(ctx, args.threadId)),
        };
    });

const vCreateResult = v.union(
    v.object({ callId: v.string() }),
    v.object({
        error: v.union(
            v.literal("busy"),
            v.literal("ineligible"),
            v.literal("input_too_large"),
            v.literal("offline"),
            v.literal("outdated"),
            v.literal("rate_limited"),
            v.literal("wake_limit"),
        ),
    }),
);

const hasGoalAtWork = async (ctx: Pick<QueryCtx, "db">, threadId: Doc<"threads">["_id"]): Promise<boolean> => {
    const goals = await activeGoalsOf(ctx, threadId);

    return goals.length > 0;
};

/**
 * Creates and signs one call. Every gate the tool set was built under is
 * re-checked here, at call time: the thread is still eligible, the device is
 * still paired, online, advertising the tool and in scope for the thread's
 * project as it is now, it holds fewer than
 * {@link MAX_OPEN_CALLS_PER_DEVICE} open calls, and the user is under the
 * `devices/call` rate limit.
 */
export const createDeviceCall = internalMutation
    .input({
        deviceId: v.id("devices"),
        // As the run recorded it (`mayRunReach`): absent is not known.
        impersonated: v.optional(v.boolean()),
        input: v.string(),
        taintedBy: v.array(vDeviceTaintSource),
        threadId: v.id("threads"),
        toolCallId: v.optional(v.string().max(MAX_LENGTH.short)),
        toolName: v.string(),
        userId: v.string(),
    })
    .output(vCreateResult)
    .mutation(async ({ args, ctx }) => {
        const { deviceId, threadId, toolName, userId } = args;

        // Started only from the settings (`global-instructions.ts`, `computer-skills.ts`), whose prompt says the agent did not ask: a chat never signs one.
        if (isSettingsTool(toolName)) {
            return { error: "ineligible" as const };
        }

        if (utf8Length(args.input) > MAX_DEVICE_INPUT_BYTES) {
            return { error: "input_too_large" as const };
        }

        // `all` is the backend's own stop of a run (`lib/jobs.ts`), never the model's.
        if (toolName === SHELL_JOB_STOP_TOOL && Object.hasOwn(JSON.parse(args.input) as object, "all")) {
            return { error: "ineligible" as const };
        }

        const thread = await loadEligibleThread(ctx, threadId, userId);
        const device = await ctx.db.devices.findFirst({ where: { _id: deviceId, userId } });

        if (!thread || !device?.encryptedSecret || !device.manifest?.some((tool) => tool.name === toolName)) {
            return { error: "ineligible" as const };
        }

        if (!mayRunReach(device, args.impersonated) || !isDeviceInScope(device, await resolveThreadProject(ctx, thread, userId, [device]))) {
            return { error: "ineligible" as const };
        }

        if (isDeviceOutdated(device)) {
            return { error: "outdated" as const };
        }

        const { now } = ctx;

        if (!isDeviceOnline(device, now)) {
            return { error: "offline" as const };
        }

        // Coding-agent calls have a budget of their own (`lib/acp-call.ts`).
        const open = await countOpenCalls(ctx, deviceId, usesActionBudget, MAX_OPEN_CALLS_PER_DEVICE);

        if (open >= MAX_OPEN_CALLS_PER_DEVICE) {
            return { error: "busy" as const };
        }

        // A woken turn is one nobody typed: only a run known to be the person's own arranges one.
        const wake =
            toolName === "shell_run" &&
            args.impersonated === false &&
            offersWake(device) &&
            asksWake(args.input) &&
            // Nobody types a goal's rounds, and a goal at work keeps the chat busy when the command ends.
            !(await hasGoalAtWork(ctx, threadId)) &&
            (await wakePayer(ctx, thread, userId)) !== undefined;

        const owed = wake ? await wakingCalls(ctx, threadId, now) : [];

        if (owed.length >= MAX_WAKES_PER_THREAD) {
            return { error: "wake_limit" as const };
        }

        const limited = await checkRateLimit(ctx, "devices/call:free", { key: userId });

        if (!limited.ok) {
            return { error: "rate_limited" as const };
        }

        // Taint only grows. `args.taintedBy` is what the run saw when its context was built plus its messages for this step,
        // but the queries that load the summary and takeover into the prompt run after that snapshot, so a summary committed
        // in between reaches the model unseen by it. The fresh read is unioned in; a row the model never saw only over-asks.
        const taintedBy = mergeTaint(
            args.taintedBy,
            await threadSummaryTaint(ctx, threadId),
            await threadHandoffTaint(ctx, threadId),
            device.transport === "headless" || isOwnBrowser(device) ? await threadUnattendedTaint(ctx, thread) : undefined,
            // A site the person allowed is read there without a question. For a run that is not known to be their own it asks, as after outside text.
            isOwnBrowser(device) && args.impersonated !== false ? ["web"] : undefined,
        );
        // Each agent has a browser profile of its own on the computer. Read here and not taken from the run: a call must not name another's.
        const isBrowserCall = device.manifest?.some((tool) => tool.name === toolName && tool.kind === "browser") === true;
        const bot = isBrowserCall && thread.botId ? await ctx.db.get("bots", thread.botId as Id<"bots">) : null;
        const callId = await insertSignedCall(ctx, {
            ...(bot?.userId === userId && { agent: { id: bot._id as string, name: bot.name } }),
            device,
            input: args.input,
            now,
            taintedBy,
            threadId,
            threadTitle: (thread.title ?? "").slice(0, 200),
            toolName,
            wake,
            ...(args.toolCallId !== undefined && { toolCallId: args.toolCallId }),
        });

        if (wake) {
            await ctx.scheduler.runAfter(wakeReportDeadlineMs(args.input), internal.devices.wake.expireCommandWake, { callId });
        }

        return { callId: callId as string };
    });

const vCallState = v.union(
    v.null(),
    v.object({
        createdAt: v.number(),
        deadline: v.number(),
        error: v.optional(v.string()),
        exitCode: v.optional(v.number()),
        jobId: v.optional(v.string()),
        output: v.optional(v.string()),
        status: vDeviceCallStatus,
        truncated: v.optional(v.boolean()),
    }),
);

const toCallState = (call: Doc<"deviceCalls">) => {
    return {
        createdAt: call.createdAt,
        deadline: call.deadline,
        status: call.status,
        ...(call.jobId !== undefined && { jobId: call.jobId }),
        ...(call.error !== undefined && { error: call.error }),
        ...(call.exitCode !== undefined && { exitCode: call.exitCode }),
        ...(call.output !== undefined && { output: call.output }),
        ...(call.truncated !== undefined && { truncated: call.truncated }),
    };
};

/** What the waiting tool polls. */
export const getDeviceCallState = internalQuery
    .input({ callId: v.id("deviceCalls") })
    .output(vCallState)
    .query(async ({ args, ctx }) => {
        const call = await ctx.db.deviceCalls.findFirst({ where: { _id: args.callId } });

        return call ? toCallState(call) : null;
    });

/**
 * Takes the picture out of a simulator call's row: by the run once it has it, from where it belongs to the chat's message and goes with it, and
 * {@link DEVICE_PICTURE_KEPT_MS} after it came in for a run that died or a chat that is gone. The words stay for the audit list.
 */
export const dropDeviceCallPicture = internalMutation
    .input({ callId: v.id("deviceCalls") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const call = await ctx.db.deviceCalls.findFirst({ where: { _id: args.callId } });

        const { screenshot, text } = parseSimulatorOutput(call?.output ?? "");

        // A row that has only its words left is none to read again.
        if (call && screenshot !== undefined && isSimulatorTool(call.toolName)) {
            await ctx.db.patch("deviceCalls", call._id, { output: text });
        }

        return null;
    });

/**
 * The tool gave up (offline, deadline, the user pressed Stop). Only an OPEN call
 * moves; one the device finished in the meantime is returned as it is, so the
 * caller always acts on the final state.
 */
export const expireDeviceCall = internalMutation
    .input({ callId: v.id("deviceCalls"), reason: v.string() })
    .output(vCallState)
    .mutation(async ({ args, ctx }) => {
        const call = await ctx.db.deviceCalls.findFirst({ where: { _id: args.callId } });

        if (!call) {
            return null;
        }

        if (isTerminalCallStatus(call.status)) {
            return toCallState(call);
        }

        const changes = { completedAt: ctx.now, error: args.reason.slice(0, 500), status: "expired" as const };

        await ctx.db.patch("deviceCalls", call._id, changes);

        return toCallState({ ...call, ...changes });
    });

const SWEEP_BATCH = 200;

/**
 * Owner alerts retry until they are written or there is nothing left to tell: a job whose device is gone finds nothing and ends.
 * Each alert is its own job, so one that keeps failing waits alone and cannot hold back another device's alert.
 */
const ALERT_RETRY = { backoff: "exponential", baseMs: 5000, forever: true, maxMs: 300_000 } as const;

/**
 * The sweep's retry is bounded: a pass that finds a device still pending queues it again, so a write that keeps failing must not
 * leave one forever-retrying job per pass behind it. Roughly half an hour of retries at the cap above.
 */
const SWEEP_ALERT_RETRY = { backoff: "exponential", baseMs: 5000, maxAttempts: 12, maxMs: 300_000 } as const;

/**
 * Per-shard housekeeping (`lib/shard-housekeeping.ts`): expires open calls a
 * killed run left past their deadline, and prunes audit rows older than 30 days.
 */
export const sweepDeviceCalls = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        const { now } = ctx;

        for (const status of OPEN_CALL_STATUSES) {
            const { page } = await ctx.db.deviceCalls.findMany({ limit: SWEEP_BATCH, where: { deadline: { lt: now }, status } });

            // One at a time: an expiring coding-agent call also ends its turn, which writes the thread.
            for (const call of page) {
                await ctx.db.patch("deviceCalls", call._id, {
                    completedAt: now,
                    error: "Timed out",
                    status: "expired",
                    ...(isAcpTool(call.toolName) && ACP_CLEARED),
                });
                await onAcpCallEnded(ctx, call, { error: HOST_DID_NOT_ANSWER, status: "expired" }, now);
            }
        }

        const { page: old } = await ctx.db.deviceCalls.findMany({
            limit: SWEEP_BATCH,
            orderBy: [{ createdAt: "asc" }],
            where: { createdAt: { lt: now - DEVICE_CALL_RETENTION_MS } },
        });

        await Promise.all(old.map(async (call) => await ctx.db.delete("deviceCalls", call._id)));

        // Each has a job of its own that deletes it after a minute: what is left here is of one that was lost.
        const { page: answers } = await ctx.db.deviceUsageAnswers.findMany({ limit: SWEEP_BATCH, where: { answeredAt: { lt: now - USAGE_ANSWER_KEPT_MS } } });

        await Promise.all(answers.map(async (row) => await ctx.db.delete("deviceUsageAnswers", row._id)));

        // A revoked pairing code is remembered only while a machine could still present it.
        const { page: lapsed } = await ctx.db.devicePairingRevocations.findMany({
            limit: SWEEP_BATCH,
            where: { revokedAt: { lt: now - PAIRING_REVOCATION_RETENTION_MS } },
        });

        await Promise.all(lapsed.map(async (row) => await ctx.db.delete("devicePairingRevocations", row._id)));

        return null;
    });

/** Refuses a pairing code whose device was revoked: final, so the machine stops and the code never pairs again. */
const assertPairingNotRevoked = async (ctx: Pick<QueryCtx, "db">, userId: string, codeId: string): Promise<void> => {
    const revoked = await ctx.db.devicePairingRevocations.findFirst({ where: { codeId, userId } });

    if (revoked) {
        throw new LunoraError("FORBIDDEN", "This machine's pairing was revoked in Settings. Pair it again with a new code.", {
            data: { code: PAIRING_REVOKED_CODE },
        });
    }
};

/** The device already registered for this redeemed code, if any. */
const findDeviceForCode = async (ctx: Pick<QueryCtx, "db">, userId: string, codeId: string) => {
    const { page } = await ctx.db.devices.findMany({ limit: MAX_DEVICES_PER_USER + 1, where: { userId } });

    return page.find((device) => device.pairedByCode === codeId && device.encryptedSecret !== undefined);
};

/** The account must be a real one that may act, and not being deleted: checked before anything is handed out, a retry included. */
const assertAccountMayPair = async (ctx: QueryCtx, userId: string): Promise<void> => {
    const account = await ctx.db.user.findFirst({ consistency: "primary", where: { _id: ctx.db.asId("user", userId) } });

    if (!account || account.isAnonymous === true) {
        throw new LunoraError("FORBIDDEN", "Pairing a device requires an account");
    }

    if (await isAccountClosed(ctx, userId)) {
        throw new LunoraError("FORBIDDEN", "This account cannot be used now");
    }

    if (await isAccountDeletionUnderway(ctx, userId)) {
        throw new LunoraError("FORBIDDEN", "This account is being deleted");
    }
};

/** Cleanup retries until it succeeds: a dead-lettered run would leave its projects pointing at a deleted device, with nothing left to queue it again. */
const CLEAR_PROJECTS_RETRY = { forever: true } as const;

/** Queues a `clearDeviceProjects` run for the machine, retried forever. Shared by the revoke and by a run that cleared a full batch. */
export const scheduleClearDeviceProjects = async (scheduler: RunAfter, args: { machineId: Id<"devices">; userId: string }): Promise<void> => {
    await runAfterWithRetry(scheduler, 0, internal.devices.internal.clearDeviceProjects, args, CLEAR_PROJECTS_RETRY);
};

/**
 * Clears a revoked device's machine and folder from the owner's projects (scheduled by `revokeDevice`): one batch per
 * run, and a run that cleared a full batch schedules the next. Needs no device row, which the revoke has already
 * deleted. Running it again, or a second run for the same machine, is harmless: a run finds fewer rows or none.
 */
export const clearDeviceProjects = internalMutation
    .input({ machineId: v.id("devices"), userId: v.string() })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        if (await clearMachineFromProjects(ctx, args.userId, args.machineId)) {
            await scheduleClearDeviceProjects(ctx.scheduler, args);
        }

        return null;
    });

/**
 * Before a pairing code is spent (`auth/cli-device-auth.ts`, `POST /device/host`): refuses an account that could not
 * take the device, so the code stays unclaimed and the person can free a slot first. Runs on the account's shard.
 */
export const checkHeadlessPairing = internalQuery
    .input({ codeId: v.optional(v.string().max(MAX_LENGTH.id)), userId: v.string().max(MAX_LENGTH.short) })
    .output(v.null())
    .query(async ({ args, ctx }) => {
        // The account checks come first, always: a retry must not be handed a secret after deletion began.
        await assertAccountMayPair(ctx, args.userId);

        if (args.codeId !== undefined) {
            // Refused before the code is spent, so a machine whose device was revoked stops instead of waiting.
            await assertPairingNotRevoked(ctx, args.userId, args.codeId);

            // A retried poll of a code whose device already exists is finishing that pairing: its own device must not
            // count against the cap (`registerHeadlessDevice` hands it back).
            if (await findDeviceForCode(ctx, args.userId, args.codeId)) {
                return null;
            }
        }

        await assertRoomForDevice(ctx, args.userId);

        return null;
    });

/**
 * Registers the machine that redeemed an approved pairing code as a device of the approving account. The secret is
 * returned to the code redemption, which hands it to that machine in its response. Idempotent per redeemed code: the
 * redemption puts the code back after every answer it could not be sure arrived (and after a success, for a reply lost
 * on the way to the machine), and a poll with the same `codeId` gets the device and secret already made, not a second
 * device. A code whose device was revoked is refused for good. Only the redemption route calls this, after the
 * plugin's one-time claim of the code.
 */
export const registerHeadlessDevice = internalMutation
    .input({
        approvedSessionId: v.string().max(MAX_LENGTH.id),
        codeId: v.string().max(MAX_LENGTH.id),
        name: v.string().max(MAX_LENGTH.short),
        platform: vDevicePlatform,
        userId: v.string().max(MAX_LENGTH.short),
    })
    .output(v.object({ deviceId: v.string(), secret: v.string() }))
    .mutation(async ({ args, ctx }) => {
        await assertAccountMayPair(ctx, args.userId);

        // Asked again here, after the redemption's own check: nothing comes between this read and the device.
        if (!(await isSignInLive(ctx, { signIn: args.approvedSessionId, userId: args.userId }))) {
            throw new LunoraError("FORBIDDEN", ENDED_APPROVAL_MESSAGE);
        }

        // Checked in this mutation, on the shard `revokeDevice` writes to: a revocation and a registration of the same
        // code cannot interleave, so a revoked device is never made again under its code.
        await assertPairingNotRevoked(ctx, args.userId, args.codeId);

        const existing = await findDeviceForCode(ctx, args.userId, args.codeId);

        if (existing?.encryptedSecret) {
            return { deviceId: existing._id as string, secret: await decryptKey(existing.encryptedSecret, "device-secrets") };
        }

        await assertRoomForDevice(ctx, args.userId);

        const registered = await insertDevice(ctx, {
            alertPending: true,
            name: args.name,
            pairedByCode: args.codeId,
            platform: args.platform,
            // A new machine starts with no chats: the person picks its projects in Settings. Only a first registration
            // sets this; a retry returns the device above untouched, so a scope the person has changed since stays.
            projectIds: [],
            transport: "headless",
            userId: args.userId,
        });

        // The owner's alert is queued in this same commit, so the device and its alert cannot part. Nothing is sent from a
        // floating call after the response, which a Worker may cancel. A retried redemption returns the device made here, and
        // this job is already queued with it.
        await runAfterWithRetry(
            ctx.scheduler,
            0,
            internal.devices.internal.announceDeviceAlert,
            { deviceId: registered.deviceId, userId: args.userId },
            ALERT_RETRY,
        );

        // Makes the owner's shard eligible for the pending-alert sweep even if it has been dormant for a while. Best-effort.
        await noteShardActivity(ctx, args.userId);

        ctx.log.event("devices.register_headless_device", { platform: args.platform });

        return registered;
    });

/** The signed notice of a computer that was removed, for its next post (`acp/http.ts`): `null` for one that is still paired, or was never known here. */
export const removalNoticeOf = internalQuery
    .input({ deviceId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(v.null(), v.object({ payload: v.string(), signature: v.string() })))
    .query(async ({ args, ctx }) => await readRemovalNotice(ctx, args.deviceId));

/**
 * The owner's alert for one device that is still pending, run as its own job (`registerHeadlessDevice`, and the sweep below).
 * Idempotent: an alert already sent, or a device already gone, does nothing.
 */
export const announceDeviceAlert = internalMutation
    .input({ deviceId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.short) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const device = await ctx.db.devices.findFirst({ where: { _id: ctx.db.asId("devices", args.deviceId), userId: args.userId } });

        if (device) {
            await announceNewDevice(ctx, device);
        }

        return null;
    });

/**
 * Records the first signed request of a device whose owner has not seen one yet (`lib/state.ts`). Run by the upload route after it
 * verified the request's signature on this shard. Does nothing once the device has signed in.
 */
export const recordDeviceSignedUse = internalMutation
    .input({ deviceId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.short) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const device = await ctx.db.devices.findFirst({ where: { _id: ctx.db.asId("devices", args.deviceId), userId: args.userId } });

        if (device) {
            await recordFirstSignedUse(ctx, device, ctx.now);
        }

        return null;
    });

/**
 * The alert for a signed-in device that `revokeDevice` is removing. Its row is gone by the time this runs, so the job carries
 * the name. Queued by `scheduleRemovedDeviceAlert`, which the revoke commits with the deletion.
 */
export const sendRemovedDeviceAlert = internalMutation
    .input({ deviceId: v.string().max(MAX_LENGTH.id), name: v.string().max(MAX_LENGTH.short), userId: v.string().max(MAX_LENGTH.short) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await sendDevicePairedAlert(ctx, { _id: args.deviceId, name: args.name, userId: args.userId });

        return null;
    });

/**
 * Queues the alert for a signed-in device that is about to be removed. Written in the revoke's own transaction: a revoke
 * that fails queues nothing, and one that commits always leaves its alert queued. The alert is never written inline, so a
 * failing notification write cannot keep the device from being removed.
 */
export const scheduleRemovedDeviceAlert = async (scheduler: RunAfter, args: { deviceId: string; name: string; userId: string }): Promise<void> => {
    await runAfterWithRetry(scheduler, 0, internal.devices.internal.sendRemovedDeviceAlert, args, ALERT_RETRY);
};

/**
 * Housekeeping (`lib/shard-housekeeping.ts`): queues the owner's alert for each device that has signed in but whose owner has
 * not been told yet, so a pairing whose announcing call never came (a closed tab, a dropped connection) still reaches its owner.
 * A device that never signed in was cancelled on the computer, or never confirmed there: it stays unannounced, whatever its row
 * says. A device already queued is queued again, with a bounded retry (`SWEEP_ALERT_RETRY`); its alert's dedupe key keeps it to one
 * notification. Bounded per pass.
 */
export const sweepPendingDeviceAlerts = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        // Only devices that have signed in: a cancelled pairing that never did must not take a slot of the page.
        const { page } = await ctx.db.devices.findMany({ limit: SWEEP_BATCH, where: { alertPending: true, lastSeenAt: { gt: 0 } } });

        for (const device of page) {
            await runAfterWithRetry(
                ctx.scheduler,
                0,
                internal.devices.internal.announceDeviceAlert,
                { deviceId: device._id as string, userId: device.userId },
                SWEEP_ALERT_RETRY,
            );
        }

        return null;
    });
