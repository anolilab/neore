/**
 * When a finished chat counts as idle, and when an idle one settles into the quiet group of the chat list. One rule for the web and
 * the phone, derived from the row on every look and stored nowhere: any activity makes the chat unsettled by itself, and settling
 * never archives or deletes anything.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** The windows the setting offers. The server accepts these and `0`, which is off (`backend/lunora/auth/fields.ts`). */
export const SETTLE_DAYS = [3, 7, 14, 30] as const;

export type SettleDays = (typeof SETTLE_DAYS)[number];

/** The window a stored setting means, `undefined` for off and for any value this build does not know. */
export const settleDaysOf = (value: unknown): SettleDays | undefined => SETTLE_DAYS.find((days) => days === value);

/** A chat as the idle rule reads it. */
export interface IdleThreadState {
    awaitingInput?: "approval" | "question";
    /** A background command of the chat waits for its owner, at the latest until then. */
    inputNeededUntil?: number;
    lastReplyAt?: number;
    lastUserMessageAt?: number;
    /** Whether something will write to the chat again without the person. Unknown while absent, and then the chat is not idle. */
    scheduled?: boolean;
    snoozedUntil?: number;
    status: string;
}

/**
 * A finished thread that nothing will resume: its last turn replied and the run is over, nothing waits on the owner,
 * no recurring task or running pull request watch will write to it, and it is not snoozed. Shown as a quiet marker, so nobody sends "continue" to find out.
 * A failed last turn is not idle; the row shows it as failed.
 *
 * Two inputs need care. `lastUserMessageAt` is stamped only for a message after the first, so unset means only the first
 * turn exists; a reply older than the newest person's message means that turn went unanswered (an interrupted run).
 * `scheduled` must be known to be false: the list sets it from `getResumableThreadIds`, so a row built before that answered,
 * or from an answer that was cut short, has none, and an absent flag is not evidence that nothing is scheduled.
 */
export const isIdleThread = (thread: IdleThreadState, now: number): boolean =>
    thread.status === "active"
    && thread.lastReplyAt !== undefined
    && (thread.lastUserMessageAt === undefined || thread.lastReplyAt >= thread.lastUserMessageAt)
    && thread.awaitingInput === undefined
    && (thread.inputNeededUntil ?? 0) <= now
    && thread.scheduled === false
    // eslint-disable-next-line sonarjs/no-inverted-boolean-check, unicorn/no-negated-comparison -- a `snoozedUntil` that is NaN reads as not snoozed, which `<=` would not
    && (thread.snoozedUntil === undefined || !(thread.snoozedUntil > now));

/** A chat as the settle rule reads it. */
export interface SettleThreadState extends IdleThreadState {
    isPinned?: boolean;
    /** The last time a pull request linked to the chat was linked, changed state or merged. */
    pullRequestEventAt?: number;
    updatedAt?: number;
}

/**
 * When the chat settles, or `undefined` when it does not: it is not idle now, it is pinned, or the setting is off. The clock starts
 * at the chat's last activity of any kind. `updatedAt` counts too, so a chat that was renamed, moved or taken out of the archive
 * stays in sight for the whole window.
 */
export const settlesAt = (thread: SettleThreadState, days: SettleDays | undefined, now: number): number | undefined => {
    if (days === undefined || thread.isPinned === true || !isIdleThread(thread, now)) {
        return undefined;
    }

    const lastActivity = Math.max(thread.lastReplyAt ?? 0, thread.lastUserMessageAt ?? 0, thread.pullRequestEventAt ?? 0, thread.updatedAt ?? 0);

    return lastActivity + days * DAY_MS;
};

export const isSettledThread = (thread: SettleThreadState, days: SettleDays | undefined, now: number): boolean => {
    const at = settlesAt(thread, days, now);

    return at !== undefined && at <= now;
};
