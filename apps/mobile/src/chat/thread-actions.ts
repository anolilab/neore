import type { LunoraClient } from "@lunora/client";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import type { SnoozeEnd } from "@neore/client-runtime";
import { deleteWhileBusy, nextSnoozeChoiceAt } from "@neore/client-runtime";

import { isRateLimited } from "@/browser/browser-view-state";

/** The slice of the client this uses, so tests can fake it. */
export type ThreadActionClient = Pick<LunoraClient, "action" | "mutation">;

export type ThreadAction
    = | { kind: "archive" }
        | { kind: "delete" }
        | { kind: "pin" }
        | { kind: "restore" }
        | { kind: "snooze"; until: SnoozeEnd }
        | { kind: "unpin" }
        | { kind: "unsnooze" };

/**
 * The threads an action finished with, and the ones it did not. `skipped` are snooze or wake choices the server dropped because a
 * newer one (made on another device) was already stored. `isLimited` says the server's request limit stopped the batch: the chat
 * that hit it is in `failed`, and the chats after it, never sent, are in `unsent`. `deletedCount` is set when an older server answered a delete with fewer chats than were asked for: which ones
 * remain is not known, so none is in `done` and the list should be read again. `withoutPullRequest` are the chats that were to be snoozed until
 * their pull request changes and have no open one: they are as they were.
 */
export interface ActionResult {
    deletedCount?: number;
    done: string[];
    failed: string[];
    isLimited?: boolean;
    skipped: string[];
    unsent: string[];
    withoutPullRequest?: string[];
}

const thread = (threadId: string): Id<"threads"> => threadId as Id<"threads">;

/** Where a chat of a batch ends up: `skipped` when the server dropped a snooze or wake because a newer choice was stored. */
type Outcome = "done" | "skipped" | "withoutPullRequest";

/**
 * One thread's write. A mutation is told
 * `onlineOnly`, so offline it fails at once and is never replayed on reconnect. `chosenAt` is when the person chose, the same
 * for every thread of one action, so the server orders the choice by it and not by when the loop got to the thread.
 */
const applyToOne = async (
    client: ThreadActionClient,
    action: Exclude<ThreadAction, { kind: "delete" }>,
    threadId: string,
    chosenAt: number,
): Promise<Outcome> => {
    if (action.kind === "archive" || action.kind === "restore") {
        await client.action(api.chat.functions.updateThread, { status: action.kind === "archive" ? "archived" : "active", threadId: thread(threadId) });

        return "done";
    }

    if (action.kind === "pin") {
        await client.mutation(api.chat.functions.pinThread, { threadId: thread(threadId) }, { onlineOnly: true });

        return "done";
    }

    if (action.kind === "unpin") {
        await client.mutation(api.chat.functions.unpinThread, { threadId: thread(threadId) }, { onlineOnly: true });

        return "done";
    }

    if (action.kind === "snooze") {
        const answer = await client.mutation(
            api.chat.thread_state.snoozeThread,
            { chosenAt, threadId: thread(threadId), until: action.until },
            { onlineOnly: true },
        );

        if (answer.reason === "no_open_pull_request") {
            return "withoutPullRequest";
        }

        return answer.applied ? "done" : "skipped";
    }

    const answer = await client.mutation(api.chat.thread_state.unsnoozeThread, { chosenAt, threadId: thread(threadId) }, { onlineOnly: true });

    return answer.applied ? "done" : "skipped";
};

/** Chats per delete request: the server looks each one up at once, and a request of more than 32 is refused whole. */
const DELETE_CHUNK = 25;

/** The chats an answer confirms as deleted. `undefined` when it only says that fewer went than were asked for. */
const deletedOf = (answer: { deletedCount: number; deletedIds?: string[]; success: boolean }, chunk: ReadonlyArray<string>): ReadonlySet<string> | undefined => {
    if (!answer.success) {
        return new Set();
    }

    if (answer.deletedIds !== undefined) {
        return new Set(answer.deletedIds);
    }

    return answer.deletedCount >= chunk.length ? new Set(chunk) : undefined;
};

/**
 * What a chunk's answers add up to: the chats they confirm as deleted, and how many an older server counted without naming (`deletedOf`
 * is `undefined` for those: the chunk's own list is read again).
 */
const settledAnswers = (
    answers: ReadonlyArray<{ deletedCount: number; deletedIds?: string[]; success: boolean }>,
    chunk: ReadonlyArray<string>,
): { deleted: Set<string>; hasShortAnswer: boolean; partlyDeleted: number } => {
    const deleted = new Set<string>();
    let hasShortAnswer = false;
    let partlyDeleted = 0;

    for (const answer of answers) {
        const ids = deletedOf(answer, chunk);

        if (ids === undefined) {
            hasShortAnswer = true;
            partlyDeleted += answer.deletedCount;
        } else {
            for (const id of ids) {
                deleted.add(id);
            }
        }
    }

    return { deleted, hasShortAnswer, partlyDeleted };
};

/**
 * Deletes in requests of at most `DELETE_CHUNK` chats, one after another. A request answers which chats it deleted. An older server says
 * only how many: a request that deleted all of its chats confirms them, any other confirms none (`deletedCount` then says how many went,
 * so the list is read again). The request limit stops the rest.
 */
const deleteInChunks = async (client: ThreadActionClient, threadIds: ReadonlyArray<string>): Promise<ActionResult> => {
    const result: ActionResult = { done: [], failed: [], skipped: [], unsent: [] };
    let partlyDeleted = 0;
    let hasShortAnswer = false;

    for (let start = 0; start < threadIds.length; start += DELETE_CHUNK) {
        const chunk = threadIds.slice(start, start + DELETE_CHUNK);

        try {
            // A chat left out only because a model request is being sent for it is asked for again after a short wait; one still busy
            // after the last wait is in `failed`, as any chat the server kept.
            // eslint-disable-next-line no-await-in-loop -- one request at a time: the server rate-limits a burst
            const { answers } = await deleteWhileBusy((ids) => client.mutation(api.chat.functions.deleteThreads, { threadIds: ids }, { onlineOnly: true }), chunk);
            const settled = settledAnswers(answers, chunk);
            const { deleted } = settled;

            hasShortAnswer ||= settled.hasShortAnswer;
            partlyDeleted += settled.partlyDeleted;

            result.done.push(...chunk.filter((threadId) => deleted.has(threadId)));
            result.failed.push(...chunk.filter((threadId) => !deleted.has(threadId)));
        } catch (error) {
            result.failed.push(...chunk);

            if (isRateLimited(error)) {
                result.isLimited = true;
                result.unsent.push(...threadIds.slice(start + DELETE_CHUNK));

                break;
            }
        }
    }

    if (hasShortAnswer) {
        result.deletedCount = result.done.length + partlyDeleted;
    }

    return result;
};

/**
 * Applies one action to the picked threads, one at a time, so one refusal (a locked chat, a chat gone since the list was read)
 * leaves the others done. The server's request limit stops the batch instead: the rest would be refused the same way, so they are
 * left unsent. Delete goes in requests of several chats each (`deleteInChunks`).
 */
export const applyThreadAction = async (
    client: ThreadActionClient,
    action: ThreadAction,
    threadIds: ReadonlyArray<string>,
    chosenAt: number = nextSnoozeChoiceAt(Date.now()),
): Promise<ActionResult> => {
    if (action.kind === "delete") {
        return deleteInChunks(client, threadIds);
    }

    const withoutPullRequest: string[] = [];
    const result: ActionResult = { done: [], failed: [], skipped: [], unsent: [] };

    for (const [index, threadId] of threadIds.entries()) {
        try {
            // eslint-disable-next-line no-await-in-loop -- one thread at a time: a failure on one must not stop the rest, and the server rate-limits a burst
            const outcome = await applyToOne(client, action, threadId, chosenAt);

            ({ done: result.done, skipped: result.skipped, withoutPullRequest })[outcome].push(threadId);
        } catch (error) {
            if (isRateLimited(error)) {
                result.isLimited = true;
                result.failed.push(threadId);
                result.unsent.push(...threadIds.slice(index + 1));

                break;
            }

            result.failed.push(threadId);
        }
    }

    return withoutPullRequest.length > 0 ? { ...result, withoutPullRequest } : result;
};

const PAST: Record<ThreadAction["kind"], string> = {
    archive: "Archived",
    delete: "Deleted",
    pin: "Pinned",
    restore: "Restored",
    snooze: "Snoozed",
    unpin: "Unpinned",
    unsnooze: "Woke",
};

const chats = (count: number): string => `${String(count)} ${count === 1 ? "chat" : "chats"}`;

/** The note for a batch the server's request limit stopped, with how many chats it never sent. */
const limitNote = (unsent: number): string => `Too many changes at once${unsent > 0 ? `: ${String(unsent)} not sent` : ""}. Try again in a minute.`;

/** What to tell the person once an action ran, such as that 2 of 3 chats were pinned and 1 was not. */
export const describeResult = (action: ThreadAction, result: ActionResult): string => {
    const { length: without } = result.withoutPullRequest ?? [];
    const total = result.done.length + result.failed.length + result.skipped.length + result.unsent.length + without;

    if (result.deletedCount !== undefined) {
        const parts = [`Deleted ${String(result.deletedCount)} of ${chats(total)}.`];

        if (result.isLimited) {
            parts.push(limitNote(result.unsent.length));
        }

        parts.push("The list is being read again to show which remain.");

        return parts.join(" ");
    }

    if (without === 0 && result.done.length === 0 && result.skipped.length === 0 && !result.isLimited) {
        return `Could not change ${chats(total)}.`;
    }

    const parts: string[] = [];

    if (result.done.length > 0) {
        parts.push(result.done.length === total ? `${PAST[action.kind]} ${chats(total)}.` : `${PAST[action.kind]} ${String(result.done.length)} of ${chats(total)}.`);
    }

    if (result.skipped.length > 0) {
        parts.push(`${String(result.skipped.length)} already changed on another device.`);
    }

    if (without > 0) {
        parts.push(`${String(without)} with no open pull request left as before.`);
    }

    if (result.failed.length > 0) {
        parts.push(`${String(result.failed.length)} could not be changed.`);
    }

    if (result.isLimited) {
        parts.push(limitNote(result.unsent.length));
    }

    return parts.join(" ");
};

/** Whether the action takes the thread out of the list, so the screen and the saved copy drop it. */
export const shouldDropFromList = (action: ThreadAction): boolean => action.kind === "delete" || action.kind === "archive";
