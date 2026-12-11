/** Where "send and next thread" goes once the message is out. */
export type NextThread = { threadId: string; type: "thread" } | { type: "new" } | { type: "stay" };

/**
 * The thread after `currentThreadId` in the sidebar's order, the new-chat view after the last one, and `stay` when the
 * current thread is not in the list (the list is not mounted, or a filter or a search hides it): the message still goes out,
 * and the person is not moved to a thread they never chose.
 */
export const pickNextThread = (order: ReadonlyArray<string>, currentThreadId: string | undefined): NextThread => {
    const index = currentThreadId === undefined ? -1 : order.indexOf(currentThreadId);

    if (index === -1) {
        return { type: "stay" };
    }

    const next = order[index + 1];

    return next === undefined ? { type: "new" } : { threadId: next, type: "thread" };
};
