import type { PushEventSettings } from "@neore/backend/notifications/push-events";
import { isPushEventOn, pushEventOf } from "@neore/backend/notifications/push-events";
import type { NotificationOutcome } from "@neore/backend/notifications/validators";

import { threadIdFromLink } from "@/features/chat/core/stores/thread-path";

import type { NotificationType } from "./notification-labels";

/**
 * Unread notifications that arrived since the previous snapshot of the live
 * inbox. The first snapshot (`seen` undefined) announces nothing — those were
 * there before the page opened.
 */
export const findNewArrivals = <T extends { _id: string; read: boolean }>(seen: ReadonlySet<string> | undefined, items: ReadonlyArray<T>): T[] =>
    seen === undefined ? [] : items.filter((item) => !item.read && !seen.has(item._id));

/** The notification types that wait for the person's say: a tool to approve, a question, a secret to give, a teammate's message. */
const WAITING_TYPES: ReadonlySet<NotificationType> = new Set<NotificationType>([
    "ask_user",
    "input_needed",
    "secret_request",
    "teammate_message",
    "tool_approval",
]);

/**
 * The arrivals the person wants a system notification for: the three push switches (`push-events.ts`) apply to the desktop
 * shell's alert as they do to a browser's or a phone's push, and a row of none of the three is always kept. Filter BEFORE
 * {@link pickAlertArrival}: a switched-off newest row must not hide an older one that was wanted. Settings that have not
 * loaded count as on, since a missed approval costs more than an alert the person turned off.
 */
export const wantedArrivals = <T extends { outcome?: NotificationOutcome; type: NotificationType; waitsForPerson?: boolean }>(
    arrivals: ReadonlyArray<T>,
    settings: PushEventSettings | null | undefined,
): T[] =>
    arrivals.filter((arrival) => {
        const event = pushEventOf(arrival.type, arrival.outcome, arrival.waitsForPerson);

        return event === undefined || isPushEventOn(settings, event);
    });

/**
 * The arrival the system notification is for: one that waits for the person's answer comes first, since that is the one
 * they can act on; otherwise the newest. The rows reach the page already redacted for a locked chat (`locked-link.ts`),
 * so nothing here needs to know about locks.
 */
export const pickAlertArrival = <T extends { type: NotificationType }>(arrivals: ReadonlyArray<T>): T | undefined =>
    arrivals.find((arrival) => WAITING_TYPES.has(arrival.type)) ?? arrivals[0];

/**
 * What the desktop shell is told beside a notification's words: where a click goes, the id that keeps a re-delivery from
 * repeating it, and, for a chat that waits for an answer, that it shows even while the window has focus unless the person
 * already has that chat open.
 */
export const nativeAlertOptions = (
    item: { _id: string; link?: string; type: NotificationType },
    openThreadId: string | undefined,
): { alwaysShow: boolean; dedupeKey: string; path: string | undefined; tag: string } => {
    const linkedThread = item.link === undefined ? undefined : threadIdFromLink(item.link);

    return {
        alwaysShow: WAITING_TYPES.has(item.type) && (linkedThread === undefined || linkedThread !== openThreadId),
        dedupeKey: item._id,
        path: item.link,
        // The legacy name of `dedupeKey`, for a desktop shell older than the rename: drop it once none is in use.
        tag: item._id,
    };
};
