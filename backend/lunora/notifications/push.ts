/**
 * Web Push through `@lunora/notify` (`ctx.push`, configured in `lunora/notify.ts`):
 * this browser's subscription, and delivering a notification to the user's.
 *
 * A subscription is stored per browser (`endpoint`) in the package's D1 store,
 * keyed by `webPushId(endpoint)` and owned by one user. The push itself is
 * {@link sendPushForNotification}, scheduled by `notify()` — a short job, so it
 * runs on the scheduler, not the jobs queue. `ctx.push.send` encrypts per
 * subscription (the push service sees only ciphertext; `public/push-sw.js`
 * shows it) and prunes a subscription its push service answers 404/410 for.
 */
import { webPushId } from "@lunora/notify";
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalAction, internalQuery } from "../_generated/server";
import { standingOfSignIn } from "../auth/lib/caller-session";
import { requestSignIn } from "../auth/lib/request-sign-in";
import { isAccountDeletionUnderway } from "../gdpr/deletion-guard";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { linksToLockedThread, redactForLockedThread } from "./locked-link";
import { webPushConfig } from "./push-config";
import { isAllowedPushEndpoint } from "./push-endpoint";
import { isPushWanted } from "./push-events";
import { pushHeadline, pushUrgency } from "./push-text";
import { isSupersededByRead } from "./read-suppression";

/** Browsers one user may register; the one not seen for longest is dropped past this. */
export const MAX_PUSH_SUBSCRIPTIONS_PER_USER = 10;

const BASE64URL_KEY = /^[\w-]+=*$/u;

const vKey = (max: number) => v.string().check((value) => value.length > 0 && value.length <= max && BASE64URL_KEY.test(value), { message: "Invalid key" });

const vEndpoint = v.string().check((value) => value.length <= 2048 && isAllowedPushEndpoint(value), { message: "Unsupported push endpoint" });

const vAnyEndpoint = v.string().check((value) => value.length > 0 && value.length <= 2048, { message: "Invalid endpoint" });

/**
 * `register` refuses an endpoint another user holds with `FORBIDDEN`. Its other
 * `FORBIDDEN` (a private or non-allow-listed host) cannot reach it here:
 * `vEndpoint` admits only the public push services.
 */
const isHeldByAnotherUser = (error: unknown): boolean => error instanceof LunoraError && error.code === "FORBIDDEN";

/** The sign-in a subscription was made in, kept in its metadata: it is sent to only while that sign-in lives. */
const signInOf = (device: { metadata?: Record<string, unknown> }): string | undefined =>
    typeof device.metadata?.sessionId === "string" ? device.metadata.sessionId : undefined;

/** Whether push is available, and the key the browser subscribes with. */
export const getPushConfig = authQuery
    .input({})
    .output(v.object({ publicKey: v.optional(v.string()), subscriptionCount: v.number() }))
    .query(async ({ ctx }) => {
        const vapid = webPushConfig(process.env);
        const devices = await ctx.push.list({ limit: MAX_PUSH_SUBSCRIPTIONS_PER_USER, userId: ctx.user.userId });

        return { subscriptionCount: devices.length, ...(vapid && { publicKey: vapid.vapidPublicKey }) };
    });

/**
 * Registers this browser for the caller. `taken` means another account still
 * holds the endpoint (it never signed out on this browser): the client then
 * drops the browser subscription and registers the fresh endpoint it gets.
 */
export const subscribePush = authMutation
    .use(rateLimit("notifications/push"))
    .input({
        endpoint: vEndpoint,
        keys: v.object({ auth: vKey(64), p256dh: vKey(128) }),
        // Set after a VAPID key rotation: the browser's old subscription, which no send can reach any more.
        replacedEndpoint: v.optional(vAnyEndpoint),
        userAgent: v.optional(v.string().check((value) => value.length <= 500, { message: "User agent too long" })),
    })
    .output(v.object({ taken: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        if (!webPushConfig(process.env)) {
            throw new LunoraError("BAD_REQUEST", "Push notifications are not configured on this server.");
        }

        const { userId } = ctx.user;

        // Behind the deletion workflow's push step, a new row would survive erasure.
        if (await isAccountDeletionUnderway(ctx, userId)) {
            return { taken: false };
        }

        if (args.replacedEndpoint !== undefined) {
            await ctx.push.unregister(webPushId(args.replacedEndpoint), { userId });
        }

        try {
            await ctx.push.register({
                metadata: {
                    sessionId: requestSignIn(await ctx.auth.getIdentity()),
                    ...(args.userAgent !== undefined && { userAgent: args.userAgent.slice(0, 200) }),
                },
                subscription: { endpoint: args.endpoint, keys: args.keys },
                userId,
            });
        } catch (error) {
            if (isHeldByAnotherUser(error)) {
                return { taken: true };
            }

            throw error;
        }

        // Past the cap, the browser not seen for longest goes. The cap bounds this read.
        const devices = await ctx.push.list({ userId });
        const excess = devices.toSorted((a, b) => a.lastSeenAt - b.lastSeenAt).slice(0, Math.max(0, devices.length - MAX_PUSH_SUBSCRIPTIONS_PER_USER));

        await Promise.all(excess.map(async (device) => await ctx.push.unregister(device.id, { userId })));

        ctx.log.event("notifications.subscribe_push", { pruned: excess.length, taken: false });

        return { taken: false };
    });

export const unsubscribePush = authMutation
    .use(rateLimit("notifications/push"))
    .input({ endpoint: vAnyEndpoint })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        // Owner-scoped: another user's row for this endpoint is left alone.
        await ctx.push.unregister(webPushId(args.endpoint), { userId: ctx.user.userId });

        ctx.log.event("notifications.unsubscribe_push", { removed: true });

        return null;
    });

/**
 * Whether the signed-in user holds this browser's subscription. The settings
 * switch reads it: a browser subscribed under another account (or dropped
 * server-side after a 404/410) is not this account's, and shows as off.
 * `current` is false when it was made in another sign-in than the request's: the
 * web app then registers it again, or no push would come once that one ends.
 */
export const getPushSubscriptionStatus = authQuery
    .input({ endpoint: vAnyEndpoint })
    .output(v.object({ current: v.boolean(), subscribed: v.boolean() }))
    .query(async ({ args, ctx }) => {
        const devices = await ctx.push.list({ limit: MAX_PUSH_SUBSCRIPTIONS_PER_USER, userId: ctx.user.userId });

        const device = devices.find(({ endpoint }) => endpoint === args.endpoint);

        return { current: device !== undefined && signInOf(device) === requestSignIn(await ctx.auth.getIdentity()), subscribed: device !== undefined };
    });

// ─── Delivery ───────────────────────────────────────────────────────────────

export const loadPushNotification = internalQuery
    .input({ notificationId: v.id("notifications"), userId: v.string() })
    .output(
        v.union(
            v.null(),
            v.object({
                approvalId: v.optional(v.string()),
                body: v.optional(v.string()),
                dedupeKey: v.optional(v.string()),
                link: v.optional(v.string()),
                outcome: v.optional(v.union(v.literal("success"), v.literal("failure"))),
                title: v.string(),
                type: v.string(),
            }),
        ),
    )
    .query(async ({ args, ctx }) => {
        const notification = await ctx.db.get("notifications", args.notificationId);

        if (notification?.userId !== args.userId) {
            return null;
        }

        // A host-run thread's permission row that was read before its push ran (the request was answered) is no longer worth an
        // alert. Only these rows: every other type is pushed as before, read or not.
        if (isSupersededByRead(notification)) {
            return null;
        }

        // The person's own switches (`push-events.ts`): a run that finished or failed is pushed only if they want it. This is the one
        // query the browsers' and the phones' send both read, so one check covers both, and the row itself is already written.
        if (!(await isPushWanted(ctx, notification, args.userId))) {
            return null;
        }

        // Queued before its chat was locked, the push still carries the title: redact it as the inbox does.
        const shown = (await linksToLockedThread(ctx.db, notification.link)) ? redactForLockedThread(notification) : notification;

        return {
            title: shown.title,
            ...(notification.approvalId !== undefined && { approvalId: notification.approvalId }),
            ...(notification.dedupeKey !== undefined && { dedupeKey: notification.dedupeKey }),
            type: shown.type,
            ...(shown.body !== undefined && { body: shown.body }),
            ...(shown.link !== undefined && { link: shown.link }),
            ...(shown.outcome !== undefined && { outcome: shown.outcome }),
        };
    });

/** When the sign-ins of a user's browsers could not be read, the push is tried again after these delays. That says nothing about them. */
export const PUSH_RETRY_DELAYS_MS: ReadonlyArray<number> = [5000, 30_000, 120_000];

/**
 * The user's subscriptions to send to: those whose sign-in is still there, as for a phone (`phone-delivery.ts`). One ended from elsewhere
 * (a password reset, a session revoked on another computer) never ran this browser's own sign-out, which is what removes the row. The row
 * stays, so that the same browser goes on once the person signs in there again (`getPushSubscriptionStatus`).
 */
export const listLivePushSubscriptions = internalQuery
    .input({ userId: v.string() })
    .output(v.array(v.string()))
    .query(async ({ args: { userId }, ctx }) => {
        const devices = await ctx.push.list({ limit: MAX_PUSH_SUBSCRIPTIONS_PER_USER, userId });
        const standings = await Promise.all(
            devices.map(async (device) => {
                const signIn = signInOf(device);

                return signIn === undefined ? null : await standingOfSignIn(ctx, { signIn, userId, viaGrant: false });
            }),
        );

        return devices.flatMap(({ id }, index) => (standings[index] === null ? [] : [id]));
    });

export const sendPushForNotification = internalAction
    .input({ attempt: v.optional(v.number()), notificationId: v.id("notifications"), userId: v.string() })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        if (!webPushConfig(process.env)) {
            return null;
        }

        const notification = await ctx.runQuery(internal.notifications.push.loadPushNotification, args);

        if (!notification) {
            return null;
        }

        // `public/push-sw.js` reads `title`/`body` and `data.{link,tag}`.
        const payload = {
            ...pushHeadline(notification),
            data: { link: notification.link ?? "/dashboard", tag: args.notificationId },
            urgency: pushUrgency(notification.type),
        };
        let live: string[];

        try {
            live = await ctx.runQuery(internal.notifications.push.listLivePushSubscriptions, { userId: args.userId });
        } catch (error) {
            const attempt = args.attempt ?? 0;
            const delay = PUSH_RETRY_DELAYS_MS[attempt];

            console.warn("[notifications] Could not read which browsers are still signed in:", error);

            if (delay !== undefined) {
                await ctx.scheduler.runAfter(delay, internal.notifications.push.sendPushForNotification, { ...args, attempt: attempt + 1 });
            }

            return null;
        }

        const receipts = await Promise.allSettled(live.map(async (id) => await ctx.push.send(id, payload)));
        const delivered = receipts.filter((receipt) => receipt.status === "fulfilled" && receipt.value.successful).length;

        ctx.log.event("notifications.push", { delivered, failed: receipts.length - delivered, type: notification.type });

        return null;
    });
