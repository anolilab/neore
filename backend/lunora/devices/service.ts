/**
 * What a machine that paired itself by code (`transport: "headless"`, `neore-host run`) asks of its owner's shard. It has no session and no
 * page to relay for it, so it speaks for itself over `POST /hosts/service` (`service-http.ts`), each request signed with its device secret under
 * the `service` domain. {@link applyServiceRequest} is ONE mutation per request: the signature, the nonce, the limit and the work commit
 * together, so a replay does nothing and a revoke that lands first refuses everything.
 *
 * What the machine hands over (a manifest, a progress report, a result) is the same signed document a desktop's page relays, and goes through
 * the same functions (`functions.ts`): the request's signature says who sends it, the document's own says what it is.
 */
import type { Infer } from "lunorash/server";
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { internalMutation, internalQuery } from "../_generated/server";
import { verifyDeviceRequest } from "../acp/lib/verify-device";
import { claimOnce } from "../lib/claim-once";
import { patchRow } from "../lib/patch";
import { checkRateLimit } from "../lib/rate-limiter";
import { MAX_LENGTH } from "../lib/validators";
import { failRefusedCall, MAX_RESULT_PAYLOAD_CHARS, recordSignedProgress, recordSignedResult, storeSignedManifest } from "./functions";
import { DEVICE_ONLINE_WINDOW_MS, DEVICE_SIGNATURE_WINDOW_MS, MAX_OPEN_CALLS_PER_DEVICE } from "./lib/constants";
import { claimWindowMs, isAcpTool } from "./lib/state";

export const HOST_SERVICE_NONCE_SCOPE = "host-service";

/** Remembered past the window in which the request's signature would still be fresh (either side of now). */
const NONCE_TTL_MS = 2 * DEVICE_SIGNATURE_WINDOW_MS + 60_000;

const NONCE = /^[0-9a-f]{32}$/u;

/** `lastSeenAt` is written this often, not on every poll: each write re-runs the owner's device list. */
const HEARTBEAT_EVERY_MS = DEVICE_ONLINE_WINDOW_MS / 3;

/** How soon the machine should ask again: soon while a chat is using it, less often when none did lately. Well inside the claim window. */
const POLL_ACTIVE_MS = 2000;
const POLL_IDLE_MS = 5000;
const ACTIVE_FOR_MS = 2 * 60_000;

/** Open calls read per status. A device holds at most {@link MAX_OPEN_CALLS_PER_DEVICE} that count; the rest is slack for lapsed ones. */
const CALL_PAGE = 20;

const MAX_REASON_CHARS = 300;

const vInner = v.object({ payload: v.sensitive(v.string().max(MAX_RESULT_PAYLOAD_CHARS)), signature: v.string().max(128) });

const vHandedCall = v.object({
    /** Handed out before and not reported as running since: the machine may have run it and lost the outcome. */
    again: v.boolean(),
    callId: v.string(),
    envelope: v.string(),
    signature: v.string(),
});

const vServiceResult = v.union(
    v.object({ outcome: v.literal("limited") }),
    v.object({ outcome: v.literal("malformed") }),
    v.object({ outcome: v.literal("refused") }),
    v.object({ accepted: v.boolean(), outcome: v.literal("recorded") }),
    v.object({
        answer: v.object({
            calls: v.array(vHandedCall),
            /** Calls the machine said it is running that are over here (the person pressed Stop, the time ran out): it ends them. */
            ended: v.array(v.string()),
            /** The time of the manifest held here: a machine whose clock went back signs its next one after it. */
            manifestIssuedAt: v.optional(v.number()),
            /** Whether the manifest sent with this request was stored; absent when none was sent. */
            manifestStored: v.optional(v.boolean()),
            pollMs: v.number(),
        }),
        outcome: v.literal("synced"),
    }),
);

type ServiceResult = Infer<typeof vServiceResult>;
type Inner = Infer<typeof vInner>;

/** Runs `work`; a document that does not verify or parse is `undefined`. Those are refused before anything is written. */
const unlessRefused = async <T>(work: () => Promise<T>): Promise<T | undefined> => {
    try {
        return await work();
    } catch (error) {
        if (error instanceof LunoraError) {
            return undefined;
        }

        throw error;
    }
};

const runningIds = (value: unknown): string[] | null =>
    Array.isArray(value) &&
    value.length <= MAX_OPEN_CALLS_PER_DEVICE &&
    value.every((id) => typeof id === "string" && id.length > 0 && id.length <= MAX_LENGTH.id)
        ? (value as string[])
        : null;

/**
 * The calls to hand over now, oldest first and at most `room`: those claimed earlier whose machine no longer reports them (the answer that
 * carried them was lost, or the machine restarted), then the waiting ones, claimed here. Handing one out twice is safe: the machine spends the
 * envelope's nonce, on disk, before it runs it. A coding-agent command is not for this path and is left alone.
 */
const takeCalls = async (ctx: MutationCtx, device: Doc<"devices">, running: ReadonlySet<string>, room: number): Promise<Infer<typeof vHandedCall>[]> => {
    if (room === 0) {
        return [];
    }

    const { now } = ctx;
    const open = async (status: "claimed" | "pending"): Promise<Doc<"deviceCalls">[]> => {
        const { page } = await ctx.db.deviceCalls.findMany({
            limit: CALL_PAGE,
            orderBy: [{ createdAt: "asc" }],
            where: { deviceId: device._id, status, userId: device.userId },
        });

        return page.filter((call) => !isAcpTool(call.toolName) && now < call.deadline);
    };
    const claimed = await open("claimed");
    const pending = await open("pending");
    const lost = claimed.filter((call) => !running.has(call._id));
    const waiting = pending.filter((call) => now - call.createdAt <= claimWindowMs(call.toolName));
    const handed = [...lost, ...waiting].slice(0, room);

    for (const call of handed) {
        if (call.status === "pending") {
            await ctx.db.patch("deviceCalls", call._id, { claimedAt: now, status: "claimed" });
        }
    }

    return handed.map((call) => {
        return { again: call.status === "claimed", callId: call._id as string, envelope: call.envelope, signature: call.signature };
    });
};

const ownCall = async (ctx: MutationCtx, device: Doc<"devices">, callId: unknown): Promise<Doc<"deviceCalls"> | null> => {
    const id = typeof callId === "string" ? ctx.db.normalizeId("deviceCalls", callId) : null;

    return id === null ? null : await ctx.db.deviceCalls.findFirst({ where: { _id: id, deviceId: device._id, userId: device.userId } });
};

const sync = async (ctx: MutationCtx, device: Doc<"devices">, post: Record<string, unknown>, inner: Inner | undefined): Promise<ServiceResult> => {
    const { now } = ctx;
    const running = runningIds(post.running);

    if (running === null) {
        return { outcome: "malformed" };
    }

    const stored = inner === undefined ? undefined : (await unlessRefused(async () => await storeSignedManifest(ctx, device, inner))) !== undefined;

    if (device.lastSeenAt === undefined || now - device.lastSeenAt >= HEARTBEAT_EVERY_MS) {
        await patchRow(ctx.db, "devices", device, { lastSeenAt: now });
    }

    const ended: string[] = [];

    for (const id of running) {
        const call = await ownCall(ctx, device, id);

        if (call?.status !== "claimed") {
            ended.push(id);
        }
    }

    const live = new Set(running.filter((id) => !ended.includes(id)));
    const calls = await takeCalls(ctx, device, live, MAX_OPEN_CALLS_PER_DEVICE - running.length);
    const { page: latest } = await ctx.db.deviceCalls.findMany({
        limit: 1,
        orderBy: [{ createdAt: "desc" }],
        where: { deviceId: device._id, userId: device.userId },
    });
    const active = latest.some((call) => now - call.createdAt <= ACTIVE_FOR_MS);

    return {
        answer: {
            calls,
            ended,
            pollMs: active ? POLL_ACTIVE_MS : POLL_IDLE_MS,
            ...(device.manifestIssuedAt !== undefined && { manifestIssuedAt: device.manifestIssuedAt }),
            ...(stored !== undefined && { manifestStored: stored }),
        },
        outcome: "synced",
    };
};

const vSignedRequest = {
    deviceId: v.string().max(MAX_LENGTH.id),
    payload: v.string().max(MAX_LENGTH.document),
    signature: v.string().max(128),
};

/**
 * Whether the request is signed by a live device: asked in a query before {@link applyServiceRequest}, so that a forged one costs the
 * shard no write transaction. It decides nothing else; the mutation checks everything again, a revoke in between included.
 */
export const verifyServiceRequest = internalQuery
    .input({ ...vSignedRequest, now: v.number() })
    .output(v.boolean())
    .query(async ({ args, ctx }) => (await verifyDeviceRequest(ctx, { ...args, domain: "service" })) !== null);

/**
 * One request of a machine paired by code. `refused` (answered as every other authentication failure) covers an unknown or revoked device, a
 * device of another kind, a signature under another domain or secret, a stale time, an inner document other than the one the request was signed
 * with, and a nonce already used. The nonce is claimed before the limit is spent, so a replay cannot use up the machine's budget.
 */
export const applyServiceRequest = internalMutation
    .input({ ...vSignedRequest, inner: v.optional(vInner) })
    .output(vServiceResult)
    .mutation(async ({ args, ctx }): Promise<ServiceResult> => {
        const { inner } = args;
        const verified = await verifyDeviceRequest(ctx, {
            deviceId: args.deviceId,
            domain: "service",
            now: ctx.now,
            payload: args.payload,
            signature: args.signature,
        });

        if (!verified) {
            return { outcome: "refused" };
        }

        const { post, userId } = verified;
        const device = await ctx.db.devices.findFirst({ where: { _id: args.deviceId as Id<"devices">, userId } });

        // A desktop has its page and a server its desktop: neither gets a second way to its calls.
        if (device?.transport !== "headless" || post.inner !== inner?.signature || typeof post.nonce !== "string" || !NONCE.test(post.nonce)) {
            return { outcome: "refused" };
        }

        if (!(await claimOnce(ctx, HOST_SERVICE_NONCE_SCOPE, `${args.deviceId}:${post.nonce}`, NONCE_TTL_MS, userId))) {
            return { outcome: "refused" };
        }

        const limited = await checkRateLimit(ctx, "hosts/service", { key: args.deviceId });

        if (!limited.ok) {
            return { outcome: "limited" };
        }

        if (post.op === "sync") {
            return await sync(ctx, device, post, inner);
        }

        const call = await ownCall(ctx, device, post.callId);

        if (post.op === "release") {
            if (typeof post.reason !== "string" || post.reason.length > MAX_REASON_CHARS) {
                return { outcome: "malformed" };
            }

            const releasable = call?.status === "claimed" && !isAcpTool(call.toolName);

            if (releasable) {
                await failRefusedCall(ctx, call, post.reason);
            }

            return { accepted: releasable, outcome: "recorded" };
        }

        if ((post.op !== "progress" && post.op !== "result") || inner === undefined) {
            return { outcome: "malformed" };
        }

        if (!call) {
            return { accepted: false, outcome: "recorded" };
        }

        const record = post.op === "progress" ? recordSignedProgress : recordSignedResult;
        const recorded = await unlessRefused(async () => await record(ctx, device, { ...inner, callId: call._id }));

        return recorded === undefined ? { outcome: "malformed" } : { accepted: recorded.accepted, outcome: "recorded" };
    });
