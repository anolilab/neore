import type { FC } from "react";
import { useEffect, useEffectEvent } from "react";

import useThreadGroups from "../hooks/use-thread-groups";
import { useThreadListUIStore } from "../stores/thread-list-ui-store";
import type { GroupType, MinimalThreadRelationship } from "../types";

// Nothing here depends on what is folded, and the list's own read brings the relationships.
const NO_COLLAPSED_GROUPS = new Set<GroupType>();
const NO_COLLAPSED_PROJECTS = new Set<string>();
const NO_RELATIONSHIPS: MinimalThreadRelationship[] = [];

interface WaitingChatsReadProps {
    /** The ids of the chat list's "Needs you" section, in its order. Told once the list is known, and again when they change. */
    onRead: (threadIds: string[]) => void;
}

/**
 * Reads the "Needs you" section as the chat list builds it, whether or not the list is on the page: the same reads and the same
 * rules, its filters included, so a snoozed, archived, pinned or filtered-out chat is left out here as there. It draws nothing.
 * While the list is mounted its reads are already loaded and are shared.
 */
const WaitingChatsRead: FC<WaitingChatsReadProps> = ({ onRead }) => {
    const selectedCategory = useThreadListUIStore((state) => state.selectedCategory);
    const { isPlaceholderData, isRunnerPending, threadGroups, threadsData } = useThreadGroups(
        NO_COLLAPSED_GROUPS,
        NO_COLLAPSED_PROJECTS,
        selectedCategory,
        NO_RELATIONSHIPS,
    );

    // The stored copy of the list has no "Needs you" section, so only a live answer counts.
    const isKnown = !isPlaceholderData && !isRunnerPending && threadsData !== undefined;
    const needsYou = threadGroups.find((group) => group.groupType === "needsYou")?.threads ?? [];
    // One string, so the effect below runs only when the chats or their order change.
    const joined = needsYou.map((thread) => thread.threadId).join(" ");
    const tell = useEffectEvent(onRead);

    useEffect(() => {
        if (isKnown) {
            tell(joined === "" ? [] : joined.split(" "));
        }
    }, [isKnown, joined]);

    return null;
};

export default WaitingChatsRead;
