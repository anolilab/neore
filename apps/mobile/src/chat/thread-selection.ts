/** The threads picked in the list. The list is in selection mode while this is not empty. */
export type ThreadSelection = ReadonlySet<string>;

export const NO_SELECTION: ThreadSelection = new Set<string>();

/** Adds the thread if it is not picked, removes it if it is. Picking the last one off leaves selection mode. */
export const toggleSelected = (selection: ThreadSelection, threadId: string): ThreadSelection => {
    const next = new Set(selection);

    if (!next.delete(threadId)) {
        next.add(threadId);
    }

    return next;
};

export const selectAll = (threadIds: ReadonlyArray<string>): ThreadSelection => new Set(threadIds);

/** Drops the threads the list no longer holds, so a refresh that removes one never leaves it picked. */
export const keepListed = (selection: ThreadSelection, listedIds: ReadonlyArray<string>): ThreadSelection => {
    const listed = new Set(listedIds);
    const kept = [...selection].filter((threadId) => listed.has(threadId));

    return kept.length === selection.size ? selection : new Set(kept);
};

/** Takes the given threads out of the selection: the ones an action finished with. */
export const without = (selection: ThreadSelection, threadIds: ReadonlyArray<string>): ThreadSelection => {
    const done = new Set(threadIds);

    return new Set([...selection].filter((threadId) => !done.has(threadId)));
};
