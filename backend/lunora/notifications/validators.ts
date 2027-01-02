import type { Infer } from "lunorash/server";
import { v } from "lunorash/server";

/**
 * What a notification is about. The UI words each one in the viewer's language
 * (`features/notifications/lib/notification-labels.ts`); the stored `title` is
 * the SUBJECT (a task's title, a trigger's name), not a sentence.
 */
export const vNotificationType = v.union(
    // `title` is how many archived chats will be deleted, a number alone (`chat/archive-retention-sweep.ts`).
    v.literal("archived_chats"),
    // A background command that should have woken its chat ended, and no reply could be written (`devices/lib/wake.ts`): `title` is the computer's name.
    v.literal("command_ended"),
    v.literal("task"),
    v.literal("task_stuck"),
    v.literal("tool_approval"),
    v.literal("ask_user"),
    v.literal("input_needed"),
    v.literal("secret_request"),
    v.literal("trigger"),
    v.literal("coding_agent"),
    v.literal("eval"),
    v.literal("sub_agent"),
    v.literal("chat_import"),
    v.literal("data_export"),
    v.literal("daily_brief"),
    v.literal("usage_alert"),
    v.literal("review_request"),
    // A pull request watch in a chat on a computer (`source-control/pr-watch-wake.ts`): `title` is `repository#number`, `body` the reason keys, comma-separated (`checks,review`), which each client words.
    v.literal("pull_request_watch"),
    v.literal("device_paired"),
    v.literal("connector_sign_in"),
    v.literal("teammate_message"),
);

/**
 * How what a notification tells of ended. `skipped`: it never ran. `stopped`: it was ended before it was done, and nothing is broken. `waiting`: nothing ran, and it is the
 * person's to start. A client that knows only the first two gets its words from the server (`push-text.ts`).
 */
export const vNotificationOutcome = v.union(v.literal("success"), v.literal("failure"), v.literal("skipped"), v.literal("stopped"), v.literal("waiting"));

export type NotificationOutcome = Infer<typeof vNotificationOutcome>;

/** Rows one `createNotifications` call writes in a single transaction; the gateway sends larger sets in slices of this size. */
export const MAX_NOTIFICATIONS_PER_BATCH = 50;

/** The fields a writer supplies, spread into the table's doc fields (see `schema.ts`). */
export const notificationInputFields = {
    /** The tool approval this notification asks about, when it is one (`tool_approval`): the phone's approve and deny act on it. */
    approvalId: v.optional(v.string()),
    body: v.optional(v.string()),
    dedupeKey: v.optional(v.string()),
    /** Mail this outcome to the owner if they opted in. Only a new success is mailed. */
    emailOutcome: v.optional(v.boolean()),
    link: v.optional(v.string()),
    outcome: v.optional(vNotificationOutcome),
    title: v.string(),
    type: vNotificationType,
    userId: v.string(),
    /**
     * The run stopped for the person to act (a task round that needs review). Its `outcome` may still read `failure`, which
     * is what the inbox shows; the push follows the "needs you" switch, not "failed" (`push-events.ts`).
     */
    waitsForPerson: v.optional(v.boolean()),
};

/** The same fields as one validator, for the writer's argument type (`notify.ts`). */
export const vNotificationInput = v.object({ ...notificationInputFields });

export const vNotificationView = v.object({
    _id: v.string(),
    body: v.optional(v.string()),
    createdAt: v.number(),
    link: v.optional(v.string()),
    outcome: v.optional(vNotificationOutcome),
    read: v.boolean(),
    title: v.string(),
    type: vNotificationType,
    waitsForPerson: v.optional(v.boolean()),
});
