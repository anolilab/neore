/**
 * The one way to write a notification.
 *
 * Call {@link notify} from a mutation, or `internal.notifications.functions.createNotification`
 * from an action — both land here. It:
 *
 * - writes on the RECIPIENT's shard. A notification belongs to its user,
 *   and a writer is not always there — a
 *   grantee's run pauses on the thread OWNER's shard. Off it, the write is
 *   scheduled onto the recipient's shard instead of landing where their inbox
 *   never looks.
 * - is idempotent on `dedupeKey`: queue jobs and workflow steps are delivered at
 *   least once, and a redelivered "task finished" must not notify twice.
 * - schedules push only when the user has a browser subscription (`ctx.push`,
 *   in D1) or a phone (`pushDevices`) that a configured channel reaches, so a
 *   user without push costs an indexed read or two, no job.
 */
import type { Infer } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { isAccountDeletionUnderway } from "../gdpr/deletion-guard";
import { systemDb } from "../lib/rls/scope";
import { servesUser } from "../lib/shard-context";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { isPhonePushConfigured } from "./native-push-config";
import { isPushConfigured } from "./push-config";
import { linksToLockedThread, redactForLockedThread } from "./locked-link";
import type { NotificationOutcome, vNotificationInput } from "./validators";

export type NotificationInput = Infer<typeof vNotificationInput>;

export const NOTIFICATION_TITLE_MAX = 200;
export const NOTIFICATION_BODY_MAX = 1000;
const DEDUPE_KEY_MAX = 200;

// eslint-disable-next-line no-control-regex -- control characters are exactly what a link must not carry
const CONTROL_CHARACTERS = /[\u{0}-\u{1F}\u{7F}]/u;

/**
 * An in-app path, or nothing. A link is rendered as a router `<Link>` and handed
 * to the service worker's `openWindow`, so only a same-origin path is accepted —
 * never a scheme, a protocol-relative `//host` or a backslash trick.
 */
export const safeNotificationLink = (link: string | undefined): string | undefined => {
    if (link === undefined || !link.startsWith("/") || link.startsWith("//") || link.includes("\\") || link.length > 500) {
        return undefined;
    }

    return CONTROL_CHARACTERS.test(link) ? undefined : link;
};

const clamp = (value: string, max: number): string => (value.length > max ? `${value.slice(0, max - 1)}…` : value);

/** The row as it is stored: text clamped, link sanitised. Pure; pinned by `notify.test.ts`. */
export const normalizeNotification = (input: NotificationInput) => {
    const body = input.body?.trim();
    const link = safeNotificationLink(input.link);

    return {
        title: clamp(input.title.trim() || "—", NOTIFICATION_TITLE_MAX),
        type: input.type,
        userId: input.userId,
        ...(body && { body: clamp(body, NOTIFICATION_BODY_MAX) }),
        ...(input.approvalId && { approvalId: input.approvalId }),
        ...(input.dedupeKey && { dedupeKey: input.dedupeKey.slice(0, DEDUPE_KEY_MAX) }),
        ...(link && { link }),
        ...(input.outcome && { outcome: input.outcome }),
        ...(input.waitsForPerson === true && { waitsForPerson: true }),
    };
};

/**
 * Write a notification for `input.userId`. Returns its id, or `null` when it was
 * a duplicate, was handed to the recipient's shard, or the recipient's account
 * is being deleted. Never throws for a
 * duplicate; a notification must not fail the work it reports on.
 */
export const notify = async (ctx: MutationCtx, rawInput: NotificationInput): Promise<Id<"notifications"> | null> => {
    // A chat that is locked by now is named, never titled, wherever the row lands.
    const input = (await linksToLockedThread(ctx.db, rawInput.link)) ? redactForLockedThread(rawInput) : rawInput;

    if (!servesUser(input.userId)) {
        await runAfterOnShard(ctx.scheduler, 0, internal.notifications.functions.createNotification, { ...input }, input.userId);

        return null;
    }

    // A late writer (an import finishing, a trigger run, an export step) must
    // not leave a row behind the GDPR deletion step that already erased them.
    if (await isAccountDeletionUnderway(ctx, input.userId)) {
        return null;
    }

    const row = normalizeNotification(input);

    if (row.dedupeKey !== undefined) {
        const existing = await ctx.db.notifications.findFirst({ where: { dedupeKey: row.dedupeKey, userId: row.userId } });

        if (existing) {
            return null;
        }
    }

    const notificationId = await ctx.db.insert("notifications", { ...row, createdAt: Date.now() });

    // The mail is an outbox row in this same write, so it exists exactly when the inbox
    // row does; the housekeeping sweep sends it (`task-email.ts`). Decided here, on the
    // shard that wrote the row, so a notification handed to the recipient's shard is
    // mailed like one written in place.
    if (shouldEmailOutcome({ emailOutcome: input.emailOutcome, outcome: input.outcome })) {
        const settings = await ctx.db.userSettings.findFirst({ where: { userId: row.userId } });

        if (settings?.taskEmailEnabled === true) {
            await ctx.db.insert("outcomeEmails", {
                attempts: 0,
                createdAt: Date.now(),
                link: row.link ?? "/",
                notificationId,
                status: "pending",
                title: row.title,
                userId: row.userId,
            });

            // Send now rather than wait for the next housekeeping sweep, which can be a day away on a
            // quiet shard. The row is already durable: if this nudge fails, the sweep still sends it.
            try {
                await ctx.scheduler.runAfter(0, internal.notifications.task_email.sendPendingOutcomeEmails, {});
            } catch (error) {
                console.warn("[notifications] Failed to schedule the outcome email send:", error);
            }
        }
    }

    // Push is best-effort: the rows are already written, and a failed schedule must not undo them. Browsers and
    // phones are separate jobs, so neither can hold the other back or send it twice. The phone job is retried only
    // for a failure before its send; a failed send itself is logged, never retried, so no phone gets it twice.

    if (isPushConfigured()) {
        try {
            const [device] = await ctx.push.list({ limit: 1, userId: row.userId });

            if (device) {
                await ctx.scheduler.runAfter(0, internal.notifications.push.sendPushForNotification, { notificationId, userId: row.userId });
            }
        } catch (error) {
            console.warn("[notifications] Failed to schedule the push notification:", error);
        }
    }

    try {
        if (await hasPhone(ctx, row.userId)) {
            await ctx.scheduler.runAfter(0, internal.notifications.phone_delivery.sendPhonePush, { notificationId, userId: row.userId });
        }
    } catch (error) {
        console.warn("[notifications] Failed to schedule the phone push:", error);
    }

    return notificationId;
};

/** Whether a phone of the user can be reached: phone push is on and the user has registered one. One indexed read. */
export const hasPhone = async (ctx: MutationCtx, userId: string): Promise<boolean> => {
    if (!isPhonePushConfigured(process.env)) {
        return false;
    }

    // The writer may be another user's request (a grantee's run notifying the owner): RLS would hide the owner's phone.
    const phone = await systemDb(ctx).pushDevices.findFirst({ consistency: "primary", where: { userId } });

    return Boolean(phone);
};

/**
 * Only a successful run that produced a result is mailed (the caller says so with
 * `emailOutcome`), and only a NEW row gets here: a duplicate returns before the insert.
 */
export const shouldEmailOutcome = (input: { emailOutcome?: boolean; outcome?: NotificationOutcome }): boolean =>
    input.emailOutcome === true && input.outcome === "success";

/** For writers that must not fail on a notification: logs and swallows. Returns the id, or `null`. */
export const notifyQuietly = async (ctx: MutationCtx, input: NotificationInput): Promise<Id<"notifications"> | null> => {
    try {
        return await notify(ctx, input);
    } catch (error) {
        console.warn(`[notifications] Failed to write a ${input.type} notification:`, error);

        return null;
    }
};
