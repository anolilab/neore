import type { SettleDays } from "@neore/client-runtime";
import { isSettledThread, settleDaysOf } from "@neore/client-runtime";

import type { ThreadRow } from "@/offline/types";

/** What the list knows of the person's setting and schedules. Nothing settles until both are read. */
export interface SettleInputs {
    days: SettleDays | undefined;
    /** The chats something will write to again. Undefined while unknown, or when the answer was cut short. */
    scheduledIds: ReadonlySet<string> | undefined;
}

export const NOTHING_SETTLES: SettleInputs = { days: undefined, scheduledIds: undefined };

/** The inputs from the two reads: the person's settings, and the chats something writes to (`getResumableThreadIds`). */
export const settleInputsOf = (
    settings: { settleIdleChatsAfterDays?: number | null } | null | undefined,
    resumable: { complete: boolean; threadIds: ReadonlyArray<string> },
): SettleInputs => {
    return { days: settleDaysOf(settings?.settleIdleChatsAfterDays), scheduledIds: resumable.complete ? new Set(resumable.threadIds) : undefined };
};

/** Whether a chat sits under Settled: the web list's own rule over the row. A row of the saved copy, which lacks what the rule reads, never does. */
export const isSettledRow = (row: ThreadRow, { days, scheduledIds }: SettleInputs, now: number): boolean =>
    row.settle !== undefined
    && scheduledIds !== undefined
    && isSettledThread(
        {
            awaitingInput: row.awaitingInput,
            inputNeededUntil: row.inputNeededUntil,
            lastReplyAt: row.lastReplyAt,
            scheduled: scheduledIds.has(row.id),
            snoozedUntil: row.snoozedUntil,
            status: row.status,
            updatedAt: row.updatedAt,
            ...row.settle,
        },
        days,
        now,
    );
