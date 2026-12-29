import { openThreadBesideFocusedPane, showThreadInSplitView } from "@/features/chat/split/split-layout-store";

/**
 * Shows the chats next to each other in the split view, the first one focused. The first is shown before the others stand beside it, and before the route
 * names it: the split view shows the route's chat as a tab of the focused pane when it has none yet, which would put it on top of the last one. Answers
 * whether all of them are on screen: panes the person has open are never closed for them.
 */
export const openSideBySide = async (threadIds: readonly [string, ...string[]]): Promise<boolean> => {
    const [first, ...others] = threadIds;

    try {
        await showThreadInSplitView(first);

        let after = first;
        let hasRoom = true;

        for (const threadId of others) {
            const result = await openThreadBesideFocusedPane(threadId, after);

            if (result === "full") {
                hasRoom = false;

                break;
            }

            after = threadId;
        }

        await showThreadInSplitView(first);

        return hasRoom;
    } catch {
        // The saved layout cannot be read: the route still opens the first chat.
        return false;
    }
};
