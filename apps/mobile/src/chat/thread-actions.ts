import type { LunoraClient } from "@lunora/client";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";

/** The slice of the client this uses, so tests can fake it. */
export type ThreadActionClient = Pick<LunoraClient, "action" | "mutation">;

export type SnoozeChoice = "hour" | "nextWeek" | "tomorrow";

export type ThreadAction
    = | { kind: "archive" }
        | { kind: "delete" }
        | { kind: "pin" }
        | { kind: "snooze"; until: number }
        | { kind: "unpin" }
        | { kind: "unsnooze" };

/** The threads an action finished with, and the ones it did not. */
export interface ActionResult {
    done: string[];
    failed: string[];
}

const HOUR_MS = 60 * 60 * 1000;
const MORNING_HOUR = 9;
const MONDAY = 1;

const morningAfter = (now: Date, daysAhead: number): number => {
    const target = new Date(now);

    target.setDate(target.getDate() + daysAhead);
    target.setHours(MORNING_HOUR, 0, 0, 0);

    return target.getTime();
};

/** When a snooze choice ends, in the phone's local time: an hour on, tomorrow 09:00, or the next Monday 09:00. Same as the web list. */
export const snoozeUntil = (choice: SnoozeChoice, now: Date): number => {
    if (choice === "hour") {
        return now.getTime() + HOUR_MS;
    }

    if (choice === "tomorrow") {
        return morningAfter(now, 1);
    }

    return morningAfter(now, (MONDAY + 7 - now.getDay()) % 7 || 7);
};

const thread = (threadId: string): Id<"threads"> => threadId as Id<"threads">;

/** One thread's write. A mutation is told `onlineOnly`, so offline it fails at once and is never replayed on reconnect. */
const applyToOne = async (client: ThreadActionClient, action: Exclude<ThreadAction, { kind: "delete" }>, threadId: string): Promise<void> => {
    switch (action.kind) {
        case "archive": {
            await client.action(api.chat.functions.updateThread, { status: "archived", threadId: thread(threadId) });

            break;
        }
        case "pin": {
            await client.mutation(api.chat.functions.pinThread, { threadId: thread(threadId) }, { onlineOnly: true });

            break;
        }
        case "snooze": {
            await client.mutation(api.chat.thread_state.snoozeThread, { threadId: thread(threadId), until: action.until }, { onlineOnly: true });

            break;
        }
        case "unpin": {
            await client.mutation(api.chat.functions.unpinThread, { threadId: thread(threadId) }, { onlineOnly: true });

            break;
        }
        default: {
            await client.mutation(api.chat.thread_state.unsnoozeThread, { threadId: thread(threadId) }, { onlineOnly: true });
        }
    }
};

/**
 * Applies one action to the picked threads, one at a time, so one refusal (a locked chat, a chat gone since the list was read)
 * leaves the others done. Delete is one request for all of them: the server says how many it deleted, not which.
 */
export const applyThreadAction = async (client: ThreadActionClient, action: ThreadAction, threadIds: ReadonlyArray<string>): Promise<ActionResult> => {
    if (action.kind === "delete") {
        try {
            const answer = await client.mutation(api.chat.functions.deleteThreads, { threadIds: [...threadIds] }, { onlineOnly: true });

            return answer.success ? { done: [...threadIds], failed: [] } : { done: [], failed: [...threadIds] };
        } catch {
            return { done: [], failed: [...threadIds] };
        }
    }

    const result: ActionResult = { done: [], failed: [] };

    for (const threadId of threadIds) {
        try {
            // eslint-disable-next-line no-await-in-loop -- one thread at a time: a failure on one must not stop the rest, and the server rate-limits a burst
            await applyToOne(client, action, threadId);
            result.done.push(threadId);
        } catch {
            result.failed.push(threadId);
        }
    }

    return result;
};

const PAST: Record<ThreadAction["kind"], string> = {
    archive: "Archived",
    delete: "Deleted",
    pin: "Pinned",
    snooze: "Snoozed",
    unpin: "Unpinned",
    unsnooze: "Woke",
};

const chats = (count: number): string => `${String(count)} ${count === 1 ? "chat" : "chats"}`;

/** What to tell the person once an action ran, such as that 2 of 3 chats were pinned and 1 was not. */
export const describeResult = (action: ThreadAction, result: ActionResult): string => {
    const total = result.done.length + result.failed.length;

    if (result.failed.length === 0) {
        return `${PAST[action.kind]} ${chats(total)}.`;
    }

    if (result.done.length === 0) {
        return `Could not change ${chats(total)}.`;
    }

    return `${PAST[action.kind]} ${String(result.done.length)} of ${chats(total)}. ${String(result.failed.length)} could not be changed.`;
};

/** Whether the action takes the thread out of the list, so the screen and the saved copy drop it. */
export const shouldDropFromList = (action: ThreadAction): boolean => action.kind === "delete" || action.kind === "archive";
