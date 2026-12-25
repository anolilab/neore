/** How far ahead a thread may be snoozed. */
export const SNOOZE_MAX_MS = 366 * 24 * 60 * 60 * 1000;

/**
 * The stored time of a snooze with no end: the last time a `Date` can hold. It is a time like any other to every reader that asks
 * whether a snooze is still ahead. The clients carry the same value (`packages/client-runtime/src/snooze.ts`).
 */
export const SNOOZE_NO_END = 8_640_000_000_000_000;

/**
 * What ends a snooze that has no time of its own: a change of a pull request linked to the chat. Clients send it in place of the time.
 * It is stored as the latest such a snooze may last ({@link SNOOZE_MAX_MS}) beside `threads.snoozePullRequestSince`, so a client that does
 * not know it still hides the chat, and the chat comes back by itself should nothing ever read its pull request again.
 */
export const UNTIL_PULL_REQUEST_CHANGE = "pullRequestChange";

/** A snooze ends in the future, and not more than {@link SNOOZE_MAX_MS} from now, or it has no end ({@link SNOOZE_NO_END}). */
export const isSnoozeInRange = (until: number, now: number): boolean => until === SNOOZE_NO_END || (until > now && until <= now + SNOOZE_MAX_MS);

/** The length of a snooze for the request log; a snooze with no end has none. */
export const snoozeLengthLog = (until: number, now: number): { hasNoEnd: true } | { snoozedForMs: number } =>
    until === SNOOZE_NO_END ? { hasNoEnd: true } : { snoozedForMs: until - now };

/** How far ahead of the server's clock a client's choice stamp is trusted as it is. */
export const CHOICE_AHEAD_ALLOWANCE_MS = 60 * 1000;

/**
 * The ordering stamp of an owner's snooze choice (`threads.snoozeChosenAt`). The client stamps a choice when it is made, strictly
 * increasing per tab, and a write queued offline keeps that stamp. The server trusts it up to {@link CHOICE_AHEAD_ALLOWANCE_MS} ahead
 * of its own clock, so a device a little ahead keeps its own choices in order whatever order they arrive in, and caps it there, so a
 * device far ahead shuts other choices out for at most that long. A request without a stamp (an older client) is stamped now.
 *
 * Limits, by design: a device more than the allowance ahead caps every choice to the same bound, so its choices then apply in the
 * order they arrive. A device ahead by up to the allowance can have a choice made just before a wake that it had not yet delivered
 * still apply after it; one behind can have a choice made just after a wake dropped. Either way the client learns `applied`.
 */
export const snoozeChoiceStamp = (chosenAt: number | undefined, now: number): number => Math.min(chosenAt ?? now, now + CHOICE_AHEAD_ALLOWANCE_MS);
