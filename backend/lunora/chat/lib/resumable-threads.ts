/**
 * The chats something will write to again without the person: a recurring task that keeps one chat (`continue_thread`, or
 * `fresh_context` in the same chat) and a pull request watch that is running (it wakes the chat it is linked to). The sidebar
 * marks a finished chat as idle only when its id is not here.
 *
 * Scheduled routines are left out on purpose: each run starts a new chat, and the chat a routine only reads (a "check first"
 * source) is not written to.
 *
 * The answer says whether it is complete. Both inputs are capped per person, so a read that came back at its cap plus one may have
 * missed a chat, and then nothing can be called idle from it (an unknown stays unknown, never "nothing is scheduled").
 */
import type { TaskRunDestination } from "../../tasks/logic";

/** A recurring task, as far as this answer needs it. */
export interface ResumableTaskRow {
    lastRunThreadId?: string | null;
    recurring: boolean;
    runDestination?: TaskRunDestination;
}

/** A pull request link, as far as this answer needs it. */
export interface ResumableLinkRow {
    threadId: string;
    watchActive?: boolean;
}

export interface ResumableThreads {
    /** False when a read hit its cap, so the ids may be missing a chat. */
    complete: boolean;
    threadIds: string[];
}

/** Whether a recurring task's next run goes into the chat it ran in last. A task that has not run yet has no such chat to name. */
const keepsLastThread = (task: ResumableTaskRow): task is ResumableTaskRow & { lastRunThreadId: string } =>
    task.recurring && (task.runDestination === "continue_thread" || task.runDestination === "fresh_context") && Boolean(task.lastRunThreadId);

/**
 * The chat ids to mark as resumable, given the rows read: the person's recurring tasks (`taskCap` is the most they can have) and
 * their running watches (`watchCap`). A list longer than its cap means a read was cut short.
 */
export const collectResumableThreadIds = (input: {
    links: ResumableLinkRow[];
    taskCap: number;
    tasks: ResumableTaskRow[];
    watchCap: number;
}): ResumableThreads => {
    const ids = new Set<string>();

    for (const task of input.tasks) {
        if (keepsLastThread(task)) {
            ids.add(task.lastRunThreadId);
        }
    }

    for (const link of input.links) {
        if (link.watchActive === true) {
            ids.add(link.threadId);
        }
    }

    return { complete: input.tasks.length <= input.taskCap && input.links.length <= input.watchCap, threadIds: [...ids] };
};
