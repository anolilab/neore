import { arrayMove } from "@dnd-kit/sortable";
import type { Id } from "@neore/backend/dataModel";

import type { ThreadGroup } from "./types";
import { COLLECTION_DROP_PREFIX } from "./utilities";

type DragItem = {
    data?: { current?: { projectId?: string; type?: string } | null };
    id: number | string;
};

export type DragEndMutations = {
    moveThreadToProject: (arguments_: { projectId: Id<"projects"> | undefined; threadId: Id<"threads"> }) => Promise<unknown>;
    /** Files a chat in a collection, or takes it out with `null`. Only the collection changes: never the chat's project or order. */
    setThreadCollection: (arguments_: { collectionId: string | null; threadId: Id<"threads"> }) => Promise<unknown>;
    updateProjectOrder: (arguments_: { projectOrders: { order: number; projectId: string }[] }) => Promise<unknown>;
    updateThreadOrder: (arguments_: { threadOrders: { order: number; threadId: string }[] }) => Promise<unknown>;
};

/** The collection a drop target belongs to: a collection's header, or a chat shown inside one. */
const collectionOfTarget = (overId: string, groups: ThreadGroup[]): string | undefined => {
    if (overId.startsWith(COLLECTION_DROP_PREFIX)) {
        return overId.slice(COLLECTION_DROP_PREFIX.length);
    }

    return groups.find((group) => group.collection && group.threads.some((thread) => thread.threadId === overId))?.collection?.id;
};

/** The project a chat is in: its section's, or its own where the section lists project chats apart from their project. */
const projectOf = (group: ThreadGroup, threadId: string): string | undefined =>
    group.canDragOut ? group.threads.find((thread) => thread.threadId === threadId)?.projectId : group.projectId;

/**
 * Saves what a drop in the thread list means: a project group reordered, a thread moved into, out of or between
 * projects, threads reordered within a group, or a thread filed in or taken out of a collection. Throws when a save fails.
 *
 * Kept out of the list component: the React Compiler cannot lower the conditionals of a `try` body, and the component
 * calls this inside one.
 */
const applyDragEnd = async (active: DragItem, over: DragItem, threadGroups: ThreadGroup[], mutations: DragEndMutations): Promise<void> => {
    const { moveThreadToProject, setThreadCollection, updateProjectOrder, updateThreadOrder } = mutations;
    // Check if we're reordering project groups
    const activeId = active.id as string;
    const isProjectGroupDrag = activeId.startsWith("project-group-");

    // If dragging a project group, only handle project group reordering
    // Don't fall through to thread handling
    if (isProjectGroupDrag) {
        const activeProjectId = activeId.replace("project-group-", "");
        const overId = over.id as string;

        // Check if dropping on another project group (could be project-group-{id} or project-{id})
        let overProjectId: string | undefined;

        if (overId.startsWith("project-group-")) {
            overProjectId = overId.replace("project-group-", "");
        } else if (overId.startsWith("project-") && !overId.startsWith("project-group-")) {
            // Dropping on ProjectGroupContainer (but not a project-group- ID)
            overProjectId = overId.replace("project-", "");
        } else if (over.data?.current?.type === "project-container" && over.data.current.projectId) {
            // Dropping on project container via data
            overProjectId = over.data.current.projectId;
        }

        // Only reorder if we found a valid target project and it's different from the source
        if (overProjectId && overProjectId !== activeProjectId) {
            // Find project groups in threadGroups (maintain current order from threadGroups)
            const projectGroups = threadGroups.filter((g) => g.projectId);
            const activeIndex = projectGroups.findIndex((g) => g.projectId === activeProjectId);
            const overIndex = projectGroups.findIndex((g) => g.projectId === overProjectId);

            if (activeIndex !== -1 && overIndex !== -1 && activeIndex !== overIndex) {
                const reorderedProjects = arrayMove(projectGroups, activeIndex, overIndex);

                // Update project orders
                const projectOrders = reorderedProjects.map((group, index) => {
                    return {
                        order: index,
                        projectId: group.projectId!,
                    };
                });

                await updateProjectOrder({
                    projectOrders,
                });
            }
        }

        // Always return early for project group drags - don't handle as thread
        return;
    }

    // Only handle thread drags from here on
    const threadId = active.id as Id<"threads">;

    // Ensure we're not accidentally treating a project group ID as a thread ID
    if (threadId.startsWith("project-group-")) {
        return;
    }

    const isProjectContainerDrop = (typeof over.id === "string" && over.id.startsWith("project-")) || over.data?.current?.type === "project-container";

    // A collection decides before any project does: a drop on one, or out of one, changes the collection and nothing else. A chat
    // shown inside a collection is in no project group, so the project rules below would read its project from the wrong place.
    const memberOf = threadGroups.find((group) => group.collection && group.threads.some((candidate) => candidate.threadId === threadId))?.collection?.id;
    const targetCollection = typeof over.id === "string" ? collectionOfTarget(over.id, threadGroups) : undefined;

    if (targetCollection !== undefined) {
        // There is no manual order inside a collection, so a drop on its own header or members is not a move.
        if (targetCollection !== memberOf) {
            await setThreadCollection({ collectionId: targetCollection, threadId });
        }

        return;
    }

    if (memberOf !== undefined) {
        // Out of the collection only onto somewhere the list knows: a project or another section's chat. Nowhere is no drop.
        const isKnownTarget = isProjectContainerDrop || threadGroups.some((group) => group.threads.some((candidate) => candidate.threadId === over.id));

        if (isKnownTarget) {
            await setThreadCollection({ collectionId: null, threadId });
        }

        return;
    }

    // Then a project container (highest priority among the project drops), by its ID or its data type
    if (isProjectContainerDrop) {
        let targetProjectId: string | undefined;

        if (typeof over.id === "string" && over.id.startsWith("project-")) {
            targetProjectId = over.id.replace("project-", "");
        } else if (over.data?.current?.projectId) {
            targetProjectId = over.data.current.projectId;
        }

        // Find which project the thread currently belongs to
        let currentProjectId: string | undefined;

        for (const group of threadGroups) {
            if (group.threads.some((candidate) => candidate.threadId === threadId)) {
                currentProjectId = projectOf(group, threadId);
                break;
            }
        }

        // Only move if it's a different project
        if (currentProjectId !== targetProjectId) {
            await moveThreadToProject({
                projectId: (targetProjectId || undefined) as Id<"projects"> | undefined,
                threadId,
            });
        }

        return;
    }

    // Find which group the active and over items belong to
    let activeGroup: ThreadGroup | null = null;
    let overGroup: ThreadGroup | null = null;
    let activeIndex = -1;
    let overIndex = -1;

    for (const group of threadGroups) {
        const activeThreadIndex = group.threads.findIndex((candidate) => candidate.threadId === active.id);
        const overThreadIndex = group.threads.findIndex((candidate) => candidate.threadId === over.id);

        if (activeThreadIndex !== -1) {
            activeGroup = group;
            activeIndex = activeThreadIndex;
        }

        if (overThreadIndex !== -1) {
            overGroup = group;
            overIndex = overThreadIndex;
        }
    }

    // If we couldn't find the groups, check if over.id is a thread ID that belongs to a project
    // This handles the case where we drop on a thread inside a project container
    if (!overGroup && typeof over.id === "string") {
        for (const group of threadGroups) {
            if (group.threads.some((candidate) => candidate.threadId === over.id)) {
                overGroup = group;
                overIndex = group.threads.findIndex((candidate) => candidate.threadId === over.id);
                break;
            }
        }
    }

    // Check if we're moving between different groups (including project groups)
    if (activeGroup && overGroup && activeGroup !== overGroup) {
        const activeProjectId = projectOf(activeGroup, threadId);

        // If moving from one project to another, use project move
        if (activeProjectId && overGroup.projectId && activeProjectId !== overGroup.projectId) {
            await moveThreadToProject({
                projectId: overGroup.projectId as Id<"projects">,
                threadId,
            });

            return;
        }

        // If moving from project to non-project group, remove from project
        if (activeProjectId && !overGroup.projectId) {
            await moveThreadToProject({
                projectId: undefined,
                threadId,
            });

            return;
        }

        // If moving from non-project to project group, add to project
        if (!activeProjectId && overGroup.projectId) {
            await moveThreadToProject({
                projectId: overGroup.projectId as Id<"projects">,
                threadId,
            });
        }

        // If moving between any different groups (not same group), don't reorder
        return;
    }

    // Only allow reordering within the same group
    if (!activeGroup || !overGroup || activeGroup.title !== overGroup.title) {
        return;
    }

    // "Recent" stands for several date sections. A drop reorders the date section both chats are in, exactly as it did before they were
    // merged, and writes the order of that section alone: an order written across the whole of Recent would put a Today chat and an
    // Older one in one sequence, which the sections read again as soon as the list is long enough to split. Between sections it is no move.
    let blockThreads = activeGroup.threads;
    let blockActive = activeIndex;
    let blockOver = overIndex;

    if (activeGroup.orderBlocks) {
        const block = activeGroup.orderBlocks.find((candidate) => candidate.some((thread) => thread.threadId === threadId));

        if (!block || block.every((thread) => thread.threadId !== over.id)) {
            return;
        }

        blockThreads = block;
        blockActive = block.findIndex((thread) => thread.threadId === threadId);
        blockOver = block.findIndex((thread) => thread.threadId === over.id);
    }

    // Reorder threads within the group
    const reorderedThreads = arrayMove(blockThreads, blockActive, blockOver);

    // Update the order in the database
    const threadOrders = reorderedThreads.map((thread, index) => {
        return {
            order: index,
            threadId: thread.threadId,
        };
    });

    await updateThreadOrder({
        threadOrders,
    });
};

export default applyDragEnd;
