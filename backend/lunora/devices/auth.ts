/**
 * Signing in to a coding agent on the person's paired computer from another device (the web, the phone): see whether each agent is signed in,
 * start a sign-in whose method the agent itself says sends a link, cancel it, and sign the agent out.
 *
 * What this never does: read, relay or store a login code or a token. The agent signs itself in on the computer; the person finishes in their own
 * browser, on the provider's own page, with the link the agent asked the computer to show. The link and the agent's own words beside it (a device
 * flow's code, shown as the provider wrote it) are carried in the computer's signed answer, kept in the live `agentSignIns` row only while the attempt
 * waits, and cleared on every end (`lib/auth-end.ts`). They are never written to `deviceCalls`, a thread, a log or the export.
 *
 * Who: the device's owner only, never an organization admin, never while impersonating. The computer decides what is allowed (`acp_auth.rs`): its own
 * switch must be on (set only in its local window), the agent must be one the person approved for a folder there, and a start names a method only
 * from the core's table of methods known to send a link. A call names an agent key, a method id and an attempt id, never a command, a path or a value.
 *
 * A sign-in waits for the person for minutes, so the waits are the backend's: each start or wait that ends non-terminal schedules the next one
 * (`chainAgentSignInWait`), within the attempt's deadline, on a budget of its own so it never takes a send's slot.
 */
import type { Infer } from "lunorash/server";
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { MutationCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { isAccountDeletionUnderway } from "../gdpr/deletion-guard";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { createAcpCall } from "./lib/acp-call";
import { failAttempt, latestAttempt } from "./lib/auth-end";
import { AGENT_SIGN_IN_DEADLINE_MS, AGENT_SIGN_IN_RETENTION_MS } from "./lib/constants";
import { isAuthCapable, isDeviceOnline, isDeviceOutdated } from "./lib/state";
import { vAccountState, vAgentSignInMethod, vAttemptState } from "./validators";

/** The `data.code` of a refusal the screen words itself. */
export const AGENT_SIGN_IN_REFUSALS = {
    BUSY: "DEVICE_BUSY",
    NOT_REMOTE: "METHOD_NOT_REMOTE",
    OFFLINE: "DEVICE_OFFLINE",
    OUTDATED: "DEVICE_OUTDATED",
    RUNNING: "SIGN_IN_RUNNING",
    SWITCH_OFF: "SIGN_IN_OFF",
    UNCHECKED: "AGENT_UNCHECKED",
} as const;

const vAgentKey = v.string().min(1).max(128);

/** How long an ended attempt is still shown, so its reason can be read. */
const SHOW_ENDED_MS = 10 * 60_000;
/** A wait that found the budget full is tried again this long after, until the attempt's own deadline. */
const CHAIN_RETRY_MS = 1500;

const vAttemptView = v.object({
    agentKey: v.string(),
    attemptId: v.string(),
    deadline: v.number(),
    /** A fixed word for why it ended. */
    error: v.optional(v.string()),
    /** The address the person opens, only while the attempt waits. */
    link: v.optional(v.string()),
    /** The agent's own words beside the link, only while the attempt waits. */
    message: v.optional(v.string()),
    methodName: v.string(),
    revision: v.number(),
    state: vAttemptState,
});

const vAgentView = v.object({
    agentKey: v.string(),
    agentLabel: v.string(),
    canSignOut: v.boolean(),
    checkedAt: v.optional(v.number()),
    methods: v.array(vAgentSignInMethod),
    /** A fixed word for why the last ask about the agent failed. */
    problem: v.optional(v.string()),
    state: v.optional(vAccountState),
});

type AttemptView = Infer<typeof vAttemptView>;

/** The device a sign-in call may go to: the owner's own desktop, paired, online, current and answering them, with the switch on and the agent offered. */
const requireSignInDevice = async (
    ctx: MutationCtx & { now: number; user: { impersonatedBy?: string | null; userId: string } },
    deviceId: Id<"devices">,
    agentKey: string,
): Promise<Doc<"devices">> => {
    const { impersonatedBy, userId } = ctx.user;

    if (impersonatedBy) {
        throw new LunoraError("FORBIDDEN", "A device cannot be used while impersonating");
    }

    if (await isAccountDeletionUnderway(ctx, userId)) {
        throw new LunoraError("FORBIDDEN", "This account is being deleted");
    }

    const device = await ctx.db.devices.findFirst({ where: { _id: deviceId, userId } });

    // The desktop itself: a server over SSH signs its agents in on the server, and a machine paired by code has no window for the switch.
    if (!device || device.viaDeviceId !== undefined || device.transport !== undefined || device.encryptedSecret === undefined) {
        throw new LunoraError("NOT_FOUND", "Device not found");
    }

    if ((device.acpOffers ?? []).every((offer) => offer.agentKey !== agentKey)) {
        throw new LunoraError("NOT_FOUND", "Agent not found on this computer");
    }

    if (isDeviceOutdated(device) || !isAuthCapable(device)) {
        throw new LunoraError("CONFLICT", "This computer's app is out of date", { data: { code: AGENT_SIGN_IN_REFUSALS.OUTDATED } });
    }

    if (!isDeviceOnline(device, ctx.now)) {
        throw new LunoraError("CONFLICT", "This computer is offline", { data: { code: AGENT_SIGN_IN_REFUSALS.OFFLINE } });
    }

    if (device.acpRemoteSignIn !== true) {
        throw new LunoraError("CONFLICT", "Signing in from other devices is off on this computer", { data: { code: AGENT_SIGN_IN_REFUSALS.SWITCH_OFF } });
    }

    return device;
};

const refusedCall = (error: "busy" | "context_unsupported" | "ineligible" | "input_too_large" | "offline" | "outdated"): LunoraError => {
    switch (error) {
        case "busy": {
            return new LunoraError("TOO_MANY_REQUESTS", "This computer is busy", { data: { code: AGENT_SIGN_IN_REFUSALS.BUSY } });
        }
        case "offline": {
            return new LunoraError("CONFLICT", "This computer is offline", { data: { code: AGENT_SIGN_IN_REFUSALS.OFFLINE } });
        }
        case "outdated": {
            return new LunoraError("CONFLICT", "This computer's app is out of date", { data: { code: AGENT_SIGN_IN_REFUSALS.OUTDATED } });
        }
        default: {
            return new LunoraError("NOT_FOUND", "Device not found");
        }
    }
};

const viewOf = (row: Doc<"agentSignIns">, now: number): AttemptView => {
    const live = row.state === "waiting" && now < row.deadline;

    return {
        agentKey: row.agentKey,
        attemptId: row.attemptId,
        deadline: row.deadline,
        methodName: row.methodName,
        revision: row.revision,
        state: row.state,
        ...(row.error !== undefined && { error: row.error }),
        ...(live && row.link !== undefined && { link: row.link }),
        ...(live && row.message !== undefined && { message: row.message }),
    };
};

/**
 * Each agent of a computer with what it last said about its account, and each agent's latest sign-in (running, or ended in the last ten minutes).
 * Only the device's owner; never under impersonation. The link and the agent's words are in an attempt only while it waits.
 */
export const getAgentAuth = authQuery
    .input({ deviceId: v.id("devices") })
    .output(
        v.union(
            v.null(),
            v.object({
                agents: v.array(vAgentView),
                attempts: v.array(vAttemptView),
                /** The computer's own switch, from its signed manifest; absent when it has not reported one. */
                remoteAllowed: v.optional(v.boolean()),
                /** The app on the computer cannot answer sign-in calls yet. */
                updateRequired: v.boolean(),
            }),
        ),
    )
    .query(async ({ args, ctx }) => {
        const { impersonatedBy, userId } = ctx.user;

        if (impersonatedBy) {
            throw new LunoraError("FORBIDDEN", "A device cannot be used while impersonating");
        }

        const device = await ctx.db.devices.findFirst({ where: { _id: args.deviceId, userId } });

        if (!device || device.viaDeviceId !== undefined || device.transport !== undefined) {
            return null;
        }

        const offers = new Map<string, string>();

        const offered = device.acpOffers ?? [];

        for (const offer of offered) {
            if (!offers.has(offer.agentKey)) {
                offers.set(offer.agentKey, offer.agentLabel);
            }
        }

        const { now } = ctx;
        const attempts: AttemptView[] = [];

        for (const agentKey of offers.keys()) {
            const row = await latestAttempt(ctx, device._id, agentKey);

            if (row && (row.state === "starting" || row.state === "waiting" || now - row.updatedAt < SHOW_ENDED_MS)) {
                attempts.push(viewOf(row, now));
            }
        }

        return {
            agents: [...offers].map(([agentKey, agentLabel]) => {
                const known = (device.agentAuth ?? []).find((entry) => entry.agentKey === agentKey);

                return {
                    agentKey,
                    agentLabel,
                    canSignOut: known?.canSignOut ?? false,
                    methods: known?.methods ?? [],
                    ...(known !== undefined && { checkedAt: known.checkedAt, state: known.state }),
                    ...(known?.problem !== undefined && { problem: known.problem }),
                };
            }),
            attempts,
            ...(device.acpRemoteSignIn !== undefined && { remoteAllowed: device.acpRemoteSignIn }),
            updateRequired: !isAuthCapable(device),
        };
    });

const vCallStarted = v.object({ callId: v.string() });

/** Asks the agent what it says about its account. The answer updates `getAgentAuth`. */
export const checkAgentAuth = authMutation
    .use(rateLimit("devices/call"))
    .input({ agentKey: vAgentKey, deviceId: v.id("devices") })
    .output(vCallStarted)
    .mutation(async ({ args, ctx }) => {
        const device = await requireSignInDevice(ctx, args.deviceId, args.agentKey);

        const result = await createAcpCall(
            ctx,
            { deviceId: device._id, input: { agentKey: args.agentKey }, kind: "acp_auth_status", userId: ctx.user.userId },
            ctx.now,
        );

        if ("error" in result) {
            throw refusedCall(result.error);
        }

        ctx.log.event("devices.check_agent_auth", {});

        return { callId: result.callId };
    });

/** Signs the agent out, with its own `logout`. The computer ends the agent's open sessions first. */
export const signOutAgent = authMutation
    .use(rateLimit("devices/call"))
    .input({ agentKey: vAgentKey, deviceId: v.id("devices") })
    .output(vCallStarted)
    .mutation(async ({ args, ctx }) => {
        const device = await requireSignInDevice(ctx, args.deviceId, args.agentKey);

        const result = await createAcpCall(
            ctx,
            { deviceId: device._id, input: { action: "sign_out", agentKey: args.agentKey }, kind: "acp_auth_step", userId: ctx.user.userId },
            ctx.now,
        );

        if ("error" in result) {
            throw refusedCall(result.error);
        }

        ctx.log.event("devices.sign_out_agent", {});

        return { callId: result.callId };
    });

/**
 * Starts a sign-in with a method the agent's own status says sends a link and the computer allows another device to start. A running sign-in of the
 * agent is refused (the person cancels it first). The row is made here, so the screen shows it at once; the computer's answer names the attempt.
 */
export const startAgentSignIn = authMutation
    .use(rateLimit("devices/call"))
    .input({ agentKey: vAgentKey, deviceId: v.id("devices"), methodId: v.string().min(1).max(128) })
    .output(vCallStarted)
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const device = await requireSignInDevice(ctx, args.deviceId, args.agentKey);
        const known = (device.agentAuth ?? []).find((entry) => entry.agentKey === args.agentKey);
        const method = known?.methods.find((candidate) => candidate.id === args.methodId);

        // Only what the computer itself said another device may start: a status has to have been read first.
        if (known === undefined) {
            throw new LunoraError("CONFLICT", "Check the agent first", { data: { code: AGENT_SIGN_IN_REFUSALS.UNCHECKED } });
        }

        if (method?.remote !== true) {
            throw new LunoraError("BAD_REQUEST", "That sign-in is finished on the computer", { data: { code: AGENT_SIGN_IN_REFUSALS.NOT_REMOTE } });
        }

        // One sign-in at a time per computer, whichever agent: each waiting one keeps a wait call open, and the budget of two leaves room for a cancel.
        const running = await Promise.all(
            (["starting", "waiting"] as const).map(async (state) => await ctx.db.agentSignIns.findMany({ limit: 20, where: { deviceId: device._id, state } })),
        );

        if (running.some(({ page }) => page.some((row) => ctx.now < row.deadline))) {
            throw new LunoraError("CONFLICT", "A sign-in is running on this computer", { data: { code: AGENT_SIGN_IN_REFUSALS.RUNNING } });
        }

        const result = await createAcpCall(
            ctx,
            { deviceId: device._id, input: { agentKey: args.agentKey, methodId: args.methodId }, kind: "acp_auth_start", userId },
            ctx.now,
        );

        if ("error" in result) {
            throw refusedCall(result.error);
        }

        // The attempts of this agent that ended are no longer needed: one row per agent keeps every lookup to a single row, and an attempt the
        // computer kept running under the same id (it is handed back to the next start) cannot find an older row beside the new one.
        const { page: earlier } = await ctx.db.agentSignIns.findMany({ limit: 100, where: { agentKey: args.agentKey, deviceId: device._id } });

        for (const row of earlier) {
            await ctx.db.delete("agentSignIns", row._id);
        }

        await ctx.db.insert("agentSignIns", {
            agentKey: args.agentKey,
            attemptId: "",
            callId: result.callId as Id<"deviceCalls">,
            deadline: ctx.now + AGENT_SIGN_IN_DEADLINE_MS,
            deviceId: device._id,
            methodName: method.name,
            revision: 0,
            startedAt: ctx.now,
            state: "starting",
            updatedAt: ctx.now,
            userId,
        });

        ctx.log.event("devices.start_agent_sign_in", { kind: method.kind });

        return { callId: result.callId };
    });

/** Cancels the agent's running sign-in. The computer stops the agent's process, so nothing it started can finish the login. */
export const cancelAgentSignIn = authMutation
    .use(rateLimit("devices/call"))
    .input({ agentKey: vAgentKey, deviceId: v.id("devices") })
    .output(vCallStarted)
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const device = await requireSignInDevice(ctx, args.deviceId, args.agentKey);
        const row = await latestAttempt(ctx, device._id, args.agentKey);

        if (!row || (row.state !== "starting" && row.state !== "waiting")) {
            throw new LunoraError("NOT_FOUND", "No sign-in is running");
        }

        // Until the start's answer names the attempt there is nothing to name; the screen offers Cancel once it waits.
        if (row.attemptId === "") {
            throw new LunoraError("CONFLICT", "The sign-in is still starting");
        }

        const result = await createAcpCall(
            ctx,
            { deviceId: device._id, input: { action: "cancel", agentKey: args.agentKey, attemptId: row.attemptId }, kind: "acp_auth_step", userId },
            ctx.now,
        );

        if ("error" in result) {
            throw refusedCall(result.error);
        }

        ctx.log.event("devices.cancel_agent_sign_in", {});

        return { callId: result.callId };
    });

/**
 * The next wait of a sign-in that is still going. Made by the backend when a start or a wait ends without an end of the attempt, so the end is learned
 * however long the person takes. Gives up (the row ends with a fixed word) when the computer cannot be reached, or the switch went off; waits for room
 * in the sign-in budget until the attempt's deadline.
 */
export const chainAgentSignInWait = internalMutation
    .input({ rowId: v.id("agentSignIns") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const row = await ctx.db.agentSignIns.findFirst({ where: { _id: args.rowId } });

        if (!row || (row.state !== "starting" && row.state !== "waiting") || row.attemptId === "") {
            return null;
        }

        const { now } = ctx;

        if (now >= row.deadline) {
            await failAttempt(ctx, row, "timed_out", now);

            return null;
        }

        const device = await ctx.db.devices.findFirst({ where: { _id: row.deviceId, userId: row.userId } });

        if (!device) {
            await failAttempt(ctx, row, "unreachable", now);

            return null;
        }

        if (device.acpRemoteSignIn !== true) {
            await failAttempt(ctx, row, "switched_off", now);

            return null;
        }

        const result = await createAcpCall(
            ctx,
            {
                deviceId: device._id,
                input: { action: "wait", agentKey: row.agentKey, attemptId: row.attemptId, seen: row.revision },
                kind: "acp_auth_step",
                userId: row.userId,
            },
            now,
        );

        if ("error" in result) {
            // A full budget (two Checks, a cancel) says nothing about the computer: the wait is asked again until the attempt's deadline, which ends it.
            if (result.error === "busy") {
                await ctx.scheduler.runAfter(CHAIN_RETRY_MS, internal.devices.auth.chainAgentSignInWait, { rowId: row._id });
            } else {
                await failAttempt(ctx, row, "unreachable", now);
            }
        }

        return null;
    });

/**
 * Per-shard housekeeping (`lib/shard-housekeeping.ts`): an attempt that passed its deadline ends as timed out, with no link or words; a row a week old is
 * deleted. Bounded per pass.
 */
export const sweepAgentSignIns = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        const { now } = ctx;

        for (const state of ["starting", "waiting"] as const) {
            const { page } = await ctx.db.agentSignIns.findMany({ limit: 100, where: { deadline: { lt: now }, state } });

            for (const row of page) {
                await failAttempt(ctx, row, "timed_out", now);
            }
        }

        const { page: old } = await ctx.db.agentSignIns.findMany({
            limit: 100,
            orderBy: [{ startedAt: "asc" }],
            where: { startedAt: { lt: now - AGENT_SIGN_IN_RETENTION_MS } },
        });

        for (const row of old) {
            await ctx.db.delete("agentSignIns", row._id);
        }

        return null;
    });
