/**
 * Which pushes a person wants: when a run finishes, when it fails, and when it waits for them.
 *
 * The three switches gate the push only (Web Push, phone, and the desktop shell's system notification that the page
 * raises from the same row, `features/notifications/lib/push-events.ts`). The inbox row is written either way, and a
 * notification that is none of the three (the daily brief, a usage alert, a new device, a review request, a stuck
 * task, an export) is always pushed. Absent means on, so an account keeps the pushes it had before the switches.
 */
import type { QueryCtx } from "../_generated/server";
import type { NotificationOutcome } from "./validators";

export type PushEvent = "failed" | "finished" | "input";

/**
 * Something is waiting for the person's say: a tool to approve (a host-run permission pause too), a question, a secret to
 * give, a command on their computer that waits for them, or a teammate's message for their running reply.
 */
const WAITING_ON_A_PERSON: ReadonlySet<string> = new Set(["ask_user", "input_needed", "secret_request", "teammate_message", "tool_approval"]);

/** The notifications that report how a run ended; they say so with an `outcome`. Anything else with one is not classified. */
const RUN_RESULTS: ReadonlySet<string> = new Set(["coding_agent", "eval", "sub_agent", "task", "trigger"]);

/**
 * The event a notification belongs to, or `undefined` when it belongs to none and must always be pushed. A run that
 * waits is classified first, by its type or by the writer saying so (`waitsForPerson`, for a round whose outcome reads
 * `failure` but which needs the person), so no outcome can turn it into a "finished" or "failed" one. One that was stopped is so too: nobody answered
 * what it asked. One that was skipped is over and has not failed.
 */
export const pushEventOf = (type: string, outcome: NotificationOutcome | undefined, waitsForPerson?: boolean): PushEvent | undefined => {
    if (waitsForPerson === true || outcome === "stopped" || outcome === "waiting" || WAITING_ON_A_PERSON.has(type)) {
        return "input";
    }

    if (!RUN_RESULTS.has(type)) {
        return undefined;
    }

    if (outcome === "failure") {
        return "failed";
    }

    return outcome === "success" || outcome === "skipped" ? "finished" : undefined;
};

/** The `userSettings` columns that gate each event (`auth/fields.ts`). */
export interface PushEventSettings {
    pushFailedEnabled?: boolean | null;
    pushFinishedEnabled?: boolean | null;
    pushInputEnabled?: boolean | null;
}

const SETTING_OF: Record<PushEvent, keyof PushEventSettings> = {
    failed: "pushFailedEnabled",
    finished: "pushFinishedEnabled",
    input: "pushInputEnabled",
};

/** Whether the person wants a push for `event`: every value other than an explicit `false` does. */
export const isPushEventOn = (settings: PushEventSettings | null | undefined, event: PushEvent): boolean => settings?.[SETTING_OF[event]] !== false;

/**
 * Whether the push for this notification is wanted. A notification of no event is always wanted, and costs no read. The
 * settings are the recipient's own row, read here on the shard that holds it (never from the writer's request, which
 * can be another user's).
 */
export const isPushWanted = async (
    ctx: Pick<QueryCtx, "db">,
    notification: { outcome?: NotificationOutcome; type: string; waitsForPerson?: boolean },
    userId: string,
): Promise<boolean> => {
    const event = pushEventOf(notification.type, notification.outcome, notification.waitsForPerson);

    if (event === undefined) {
        return true;
    }

    const settings = await ctx.db.userSettings.findFirst({ where: { userId } });

    return isPushEventOn(settings, event);
};
