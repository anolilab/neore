/**
 * A shared port preview, as its three parties see it. The computer opens, keeps and ends a share through the signed route (`acp/preview-http.ts`); the
 * owner's app reads whether there is one, asks for a ticket to look at it, and can end it. Only the owner's own signed-in sessions: not a reader, a
 * collaborator or an admin acting as them (a host-run chat is never shared, and the last is refused here). The rules are in `acp/lib/preview.ts`.
 *
 * Nothing here ever holds what is on a page: a share is a random name, a port, and three times.
 */
import { createShareId, mintTicket } from "@neore/preview-wire/tickets";
import { LunoraError, v } from "lunorash/server";

import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { internal } from "../_generated/internal";
import { DEVICE_SIGNATURE_WINDOW_MS } from "../devices/lib/constants";
import { claimOnce } from "../lib/claim-once";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { checkRateLimit } from "../lib/rate-limiter";
import { isThreadLocked } from "../lib/thread-lock";
import { MAX_LENGTH } from "../lib/validators";
import { ownHostThread } from "./lib/host-thread";
import {
    directKey,
    endPreview,
    judgePreview,
    livePreview,
    MAX_PREVIEW_SHARES,
    orderAtRelay,
    PREVIEW_BEAT_WRITE_MS,
    PREVIEW_SHARE_MS,
    PREVIEW_SILENT_MS,
    previewConfig,
    previewOwner,
    queuePreviewClose,
} from "./lib/preview";
import { sessionOfThread } from "./lib/sessions";
import { verifyDeviceRequest } from "./lib/verify-device";
import { vPreviewPlace } from "./validators";

const PREVIEW_NONCE_SCOPE = "preview-share";
const PREVIEW_NONCE_TTL_MS = 2 * DEVICE_SIGNATURE_WINDOW_MS + 60_000;

const vRefusal = v.union(
    v.literal("ended"),
    v.literal("locked"),
    v.literal("not_allowed"),
    v.literal("off"),
    v.literal("replayed"),
    v.literal("too_many"),
    v.literal("unavailable"),
    v.literal("unknown_session"),
);

/** What names one share of one computer: the desktop's ids for its session and for the share. */
const vNamed = {
    deviceId: v.string().max(MAX_LENGTH.id),
    previewId: v.string().max(64),
    sessionId: v.string().max(MAX_LENGTH.id),
};

const vRefused = v.object({ outcome: v.literal("refused"), reason: vRefusal });
const vLimited = v.object({ outcome: v.literal("limited") });

/** Verifies a signed post about a share: the device is live and the payload names it, under the `preview` domain and a fresh time. */
export const verifyPreviewPost = internalQuery
    .input({ deviceId: v.string().max(MAX_LENGTH.id), now: v.number(), payload: v.string().max(MAX_LENGTH.document), signature: v.string().max(128) })
    .output(v.union(v.null(), v.object({ userId: v.string() })))
    .query(async ({ args, ctx }) => {
        const verified = await verifyDeviceRequest(ctx, { ...args, domain: "preview" });

        return verified ? { userId: verified.userId } : null;
    });

/** The verified device and the session it names, which is the row THIS device reported and no other. */
const namedSession = async (ctx: Parameters<typeof judgePreview>[0], args: { deviceId: string; sessionId: string }) => {
    const deviceId = ctx.db.normalizeId("devices", args.deviceId);
    const device = deviceId ? await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: deviceId } }) : null;
    const session = device ? await ctx.db.acpSessions.findFirst({ where: { deviceId: device._id, hostSessionId: args.sessionId } }) : null;

    return { device, session };
};

/** Writes the share down, once per request of the computer. An earlier share of the same session ends: one server is shown at a time. */
export const recordShare = internalMutation
    .input({ ...vNamed, port: v.number() })
    .output(v.union(v.object({ outcome: v.literal("recorded"), share: v.string(), until: v.number(), userId: v.string() }), vRefused, vLimited))
    .mutation(async ({ args, ctx }) => {
        // Keyed by the VERIFIED device, so a forged post cannot spend a victim's budget.
        const limited = await checkRateLimit(ctx, "hosts/preview", { key: args.deviceId });

        if (!limited.ok) {
            return { outcome: "limited" as const };
        }

        const { device, session } = await namedSession(ctx, args);
        const judged = await judgePreview(ctx, session, device);

        if (typeof judged === "string") {
            return { outcome: "refused" as const, reason: judged };
        }

        const { session: row, userId } = judged;

        if (!(await claimOnce(ctx, PREVIEW_NONCE_SCOPE, `${userId}:${args.previewId}`, PREVIEW_NONCE_TTL_MS, userId))) {
            return { outcome: "refused" as const, reason: "replayed" as const };
        }

        // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
        const now = Date.now();
        const { page: shared } = await ctx.db.acpSessions.findMany({ where: { previewUntil: { gt: 0 }, userId } });
        let others = 0;

        for (const other of shared) {
            const preview = livePreview(other, now);

            if (other._id === row._id) {
                continue;
            }

            // Over, or of a computer that has not been heard of: it must not keep its owner from sharing another. One that comes back is told so.
            if (preview === undefined || now - preview.seenAt >= PREVIEW_SILENT_MS) {
                await endPreview(ctx, other);
            } else {
                others += 1;
            }
        }

        if (others >= MAX_PREVIEW_SHARES) {
            return { outcome: "refused" as const, reason: "too_many" as const };
        }

        await endPreview(ctx, row);

        const share = createShareId();
        const until = now + PREVIEW_SHARE_MS;

        await ctx.db.patch("acpSessions", row._id, {
            preview: { openedAt: now, port: args.port, previewId: args.previewId, seenAt: now, share },
            previewUntil: until,
        });

        return { outcome: "recorded" as const, share, until, userId };
    });

/** Whether the session still holds the share a computer was just given: it can be stopped while the relay is asked. */
export const holdsShare = internalQuery
    .input(vNamed)
    .output(v.boolean())
    .query(async ({ args, ctx }) => {
        const { session } = await namedSession(ctx, args);

        // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
        return livePreview(session, Date.now())?.previewId === args.previewId;
    });

/**
 * The computer still serves. Answers whether it may go on; a share that may not is ended here. With a `connectId` it asks for another connection to the
 * relay as well, after it lost one: claimed once, so a request somebody recorded brings nobody a ticket.
 */
export const beatShare = internalMutation
    .input({ ...vNamed, connectId: v.optional(v.string().max(64)), places: v.optional(v.array(vPreviewPlace)) })
    .output(
        v.union(
            v.object({ outcome: v.literal("goes_on"), share: v.string(), until: v.number() }),
            v.object({ outcome: v.union(v.literal("over"), v.literal("replayed")) }),
            vLimited,
        ),
    )
    .mutation(async ({ args, ctx }) => {
        const limited = await checkRateLimit(ctx, "hosts/preview", { key: args.deviceId });

        if (!limited.ok) {
            return { outcome: "limited" as const };
        }

        const { device, session } = await namedSession(ctx, args);
        // repo-rule-disable-next-line date-now-in-transaction -- a mutation or query called from an action inherits the action's start time in `ctx.now`: a stamp or an age check here reads the clock
        const now = Date.now();
        const preview = livePreview(session, now);

        if (session === null || session.preview?.previewId !== args.previewId) {
            return { outcome: "over" as const };
        }

        // Its hour is over: the row forgets it now and not with the session.
        if (preview === undefined) {
            await endPreview(ctx, session);

            return { outcome: "over" as const };
        }

        if (typeof (await judgePreview(ctx, session, device)) === "string") {
            await endPreview(ctx, session);

            return { outcome: "over" as const };
        }

        if (
            args.connectId !== undefined &&
            !(await claimOnce(ctx, PREVIEW_NONCE_SCOPE, `${session.userId}:${args.connectId}`, PREVIEW_NONCE_TTL_MS, session.userId))
        ) {
            return { outcome: "replayed" as const };
        }

        // Where it listens is written down at once: it is told when the share began and when the computer changed its network.
        const { places = preview.places } = args;
        const hasMoved = JSON.stringify(places) !== JSON.stringify(preview.places);

        if (hasMoved || now - preview.seenAt >= PREVIEW_BEAT_WRITE_MS) {
            await ctx.db.patch("acpSessions", session._id, { preview: { ...preview, ...(places !== undefined && { places }), seenAt: now } });
        }

        return { outcome: "goes_on" as const, share: preview.share, until: session.previewUntil ?? now };
    });

/** The computer ended the share it names. Another share of the session, begun meanwhile, stays. */
export const closeShare = internalMutation
    .input(vNamed)
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const { session } = await namedSession(ctx, args);

        if (session?.preview?.previewId === args.previewId) {
            await endPreview(ctx, session);
        }

        return null;
    });

const vOpened = v.object({ direct: v.string(), origin: v.string(), outcome: v.literal("shared"), ticket: v.string(), tunnel: v.string(), until: v.number() });

const tunnelOf = (domain: string, share: string): string => `wss://tunnel.${domain}/t/${share}`;

/** Begins a share: written down, opened at the relay, and answered with where the computer connects and its first ticket. */
export const openShare = internalAction
    .input({ ...vNamed, port: v.number() })
    .output(v.union(vOpened, vRefused, vLimited))
    .action(async ({ args, ctx }) => {
        const config = previewConfig();

        if (config === undefined) {
            return { outcome: "refused" as const, reason: "off" as const };
        }

        const recorded = await ctx.runMutation(internal.acp.preview.recordShare, args);

        if (recorded.outcome !== "recorded") {
            return recorded;
        }

        const { share, until, userId } = recorded;
        const isOpen = await orderAtRelay(ctx, "/open", { device: args.deviceId, owner: await previewOwner(config, userId), share, until });

        if (!isOpen) {
            await ctx.runMutation(internal.acp.preview.closeShare, { deviceId: args.deviceId, previewId: args.previewId, sessionId: args.sessionId });

            return { outcome: "refused" as const, reason: "unavailable" as const };
        }

        // Stopped, or its session ended, while the relay was asked: the end it was told of then found nothing to end.
        if (!(await ctx.runQuery(internal.acp.preview.holdsShare, { deviceId: args.deviceId, previewId: args.previewId, sessionId: args.sessionId }))) {
            await queuePreviewClose(share, userId);

            return { outcome: "refused" as const, reason: "ended" as const };
        }

        return {
            direct: await directKey(config, share),
            origin: `https://${share}.${config.domain}`,
            outcome: "shared" as const,
            ticket: await mintTicket(config.ticketKey, { kind: "tunnel", share, subject: args.deviceId }, Date.now()),
            tunnel: tunnelOf(config.domain, share),
            until,
        };
    });

/** A queue job: has the relay end a share. Throws when it does not answer, so the queue tries again; ending one twice is harmless. */
export const closeAtRelay = internalAction
    .input({ share: v.string().max(26) })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        // Taken out of the deploy meanwhile: there is no relay to tell.
        if (previewConfig() !== undefined && !(await orderAtRelay(ctx, "/close", { share: args.share }))) {
            throw new Error("The preview relay did not end a share");
        }

        return null;
    });

/** Whether this chat's computer shares a server now, for the card in the chat. Null for everyone but the owner, and wherever the feature is off. */
export const getPreviewShare = authQuery
    .input({ threadId: v.id("threads") })
    .output(v.union(v.null(), v.object({ port: v.number(), seenAt: v.number(), until: v.number() })))
    .query(async ({ args, ctx }) => {
        const { impersonatedBy, userId } = ctx.user;
        const thread = impersonatedBy || previewConfig() === undefined ? null : await ownHostThread(ctx, args.threadId, userId);
        const session = thread && !isThreadLocked(thread) ? await sessionOfThread(ctx, args.threadId) : null;
        const preview = livePreview(session, ctx.now);

        if (session?.previewUntil === undefined || preview === undefined) {
            return null;
        }

        // Times and no verdict: a computer that goes silent writes nothing, so this would not be asked again.
        return { port: preview.port, seenAt: preview.seenAt, until: session.previewUntil };
    });

/** The owner's own chat with a live share, or the refusal. */
const ownShare = async (
    ctx: Parameters<typeof endPreview>[0] & Parameters<typeof ownHostThread>[0],
    user: { impersonatedBy?: string | null; userId: string },
    threadId: Parameters<typeof ownHostThread>[1],
) => {
    if (user.impersonatedBy) {
        throw new LunoraError("FORBIDDEN", "A preview cannot be used while impersonating");
    }

    const thread = await ownHostThread(ctx, threadId, user.userId);
    const session = thread ? await sessionOfThread(ctx, threadId) : null;

    if (!session) {
        throw new LunoraError("NOT_FOUND", "Thread not found");
    }

    return session;
};

/**
 * A ticket for this browser to look at the share: good once, for 30 seconds, for the owner alone. The app posts it in a form to `action`, into its frame
 * or a new tab: never in an address, which would be good for whoever opens it first.
 */
export const openPreviewView = authMutation
    .use(rateLimit("hosts/preview-view"))
    // `direct` is asked for by the desktop app alone, which can use it.
    .input({ direct: v.optional(v.boolean()), threadId: v.id("threads") })
    .output(
        v.union(
            v.object({
                action: v.string(),
                direct: v.optional(v.object({ key: v.string(), places: v.array(vPreviewPlace) })),
                open: v.literal(true),
                ticket: v.string(),
            }),
            v.object({ open: v.literal(false) }),
        ),
    )
    .mutation(async ({ args, ctx }) => {
        const session = await ownShare(ctx, ctx.user, args.threadId);
        const config = previewConfig();
        const { now } = ctx;
        const preview = livePreview(session, now);
        const device = await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: session.deviceId, userId: ctx.user.userId } });

        if (config === undefined || preview === undefined || typeof (await judgePreview(ctx, session, device)) === "string") {
            return { open: false as const };
        }

        const ticket = await mintTicket(config.ticketKey, { kind: "viewer", share: preview.share, subject: await previewOwner(config, ctx.user.userId) }, now);

        const { places = [], share } = preview;
        const isDirect = args.direct === true && places.length > 0;

        return {
            action: `https://${share}.${config.domain}/__neore/enter`,
            open: true as const,
            ticket,
            ...(isDirect && { direct: { key: await directKey(config, share), places } }),
        };
    });

/** Ends the share from any of the owner's devices. The computer stops serving with its next beat, or sooner when the relay hangs up. */
export const stopPreviewShare = authMutation
    .use(rateLimit("hosts/preview-stop"))
    .input({ threadId: v.id("threads") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await endPreview(ctx, await ownShare(ctx, ctx.user, args.threadId));

        return null;
    });
