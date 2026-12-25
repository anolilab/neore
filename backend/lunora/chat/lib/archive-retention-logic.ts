/**
 * When an archived chat may be deleted for good: the pure half, which reads nothing. The reads, the notice and the delete are in
 * `chat/archive-retention.ts`.
 *
 * Deleted chats cannot be recovered, so every doubt here ends in "delete nothing": a value that is unset, unknown, malformed or
 * could not be read gives no window, and a chat with no window is never due.
 */
import { type ArchivedRetentionDays, isArchivedRetentionDays } from "@neore/ai/organization-policy";

const DAY_MS = 24 * 60 * 60 * 1000;

/** How long a chat stays after its notice was written. */
export const RETENTION_NOTICE_MS = 7 * DAY_MS;

/**
 * A notice this old no longer counts, and the chat is announced again: the person may have been away, and the inbox drops its rows
 * after 30 days (`notifications/functions.ts`), so an older notice may be one nobody can still find.
 */
export const RETENTION_NOTICE_LAPSE_MS = 21 * DAY_MS;

/** What one place (the person's setting, or an organization's policy) says. `since`: when it was last changed. */
export type RetentionSetting = { days: ArchivedRetentionDays; kind: "days"; since: number } | { kind: "off" } | { kind: "unreadable" };

export const RETENTION_OFF: RetentionSetting = { kind: "off" };

export const RETENTION_UNREADABLE: RetentionSetting = { kind: "unreadable" };

/** A stored value and the time it was set. Absent or `0` is off; anything that is not a known window with its time is unreadable. */
export const retentionSettingOf = (days: unknown, changedAt: unknown): RetentionSetting => {
    if (days === 0 || days == null) {
        return RETENTION_OFF;
    }

    return isArchivedRetentionDays(days) && typeof changedAt === "number" && Number.isFinite(changedAt)
        ? { days, kind: "days", since: changedAt }
        : RETENTION_UNREADABLE;
};

/** The window that holds for one chat. A notice from before `since` was about another window and does not count. */
export interface RetentionWindow {
    days: ArchivedRetentionDays;
    since: number;
}

/**
 * The window for a chat, or `undefined` when nothing may delete it. `organization` is the policy of the chat's own organization, off
 * for a personal chat. The shorter of the two wins; one that cannot be read stops both, whatever the other says.
 */
export const retentionWindowOf = (own: RetentionSetting, organization: RetentionSetting): RetentionWindow | undefined => {
    if (own.kind === "unreadable" || organization.kind === "unreadable") {
        return undefined;
    }

    if (own.kind === "off") {
        return organization.kind === "off" ? undefined : { days: organization.days, since: organization.since };
    }

    if (organization.kind === "off" || own.days < organization.days) {
        return { days: own.days, since: own.since };
    }

    return { days: organization.days, since: own.days === organization.days ? Math.max(own.since, organization.since) : organization.since };
};

/** The chat as the rules read it. */
export interface RetentionThread {
    archivedAt?: number | null;
    awaitingInput?: string | null;
    deleted?: boolean | null;
    deletingAt?: number | null;
    isTemporary?: boolean | null;
    lastReplyAt?: number | null;
    lastUserMessageAt?: number | null;
    pinnedAt?: number | null;
    status: string;
    updatedAt?: number | null;
}

/**
 * Since when the chat has been archived and untouched, or `undefined` when that is not known. A chat archived before the archive
 * time was recorded has only `updatedAt`, which the archive moves too. Any later activity moves the time on, so the window starts again.
 */
export const quietSince = (thread: RetentionThread): number | undefined => {
    const archived = thread.archivedAt ?? thread.updatedAt;

    if (typeof archived !== "number" || !Number.isFinite(archived)) {
        return undefined;
    }

    return Math.max(archived, thread.updatedAt ?? 0, thread.lastReplyAt ?? 0, thread.lastUserMessageAt ?? 0);
};

/** Whether the chat's own row keeps it: not archived (any more), in the trash, temporary, already going, pinned, running or waiting for the person. */
export const rowKeepsThread = (thread: RetentionThread): boolean =>
    thread.status !== "archived" ||
    thread.deleted === true ||
    thread.isTemporary === true ||
    typeof thread.deletingAt === "number" ||
    typeof thread.pinnedAt === "number" ||
    typeof thread.awaitingInput === "string";

/** Whether the chat has been archived and untouched for its whole window. */
export const isRetentionDue = (thread: RetentionThread, window: RetentionWindow | undefined, now: number): boolean => {
    const since = quietSince(thread);

    return window !== undefined && since !== undefined && !rowKeepsThread(thread) && since + window.days * DAY_MS <= now;
};

/** What was written with a chat's notice (`archivedChatRetention`). */
export interface RetentionNotice {
    noticeAt: number;
    /** {@link quietSince} of the chat when it was announced: any other value now means the chat was touched since. */
    quietSince: number;
}

/**
 * Whether an announced chat may be deleted now. `waiting`: its week is not over. `void`: the notice no longer stands, because the chat
 * was touched, its window changed after the notice, it is not due any more, or the notice is too old. A void notice is thrown away, and
 * the chat needs a new one, with a new week.
 */
export const noticeState = (
    notice: RetentionNotice,
    thread: RetentionThread,
    window: RetentionWindow | undefined,
    now: number,
): "ready" | "void" | "waiting" => {
    if (
        window === undefined ||
        !isRetentionDue(thread, window, now) ||
        notice.quietSince !== quietSince(thread) ||
        notice.noticeAt < window.since ||
        now - notice.noticeAt > RETENTION_NOTICE_LAPSE_MS
    ) {
        return "void";
    }

    return now - notice.noticeAt >= RETENTION_NOTICE_MS ? "ready" : "waiting";
};
