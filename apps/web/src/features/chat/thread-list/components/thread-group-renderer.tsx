import { SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { useLingui } from "@lingui/react/macro";
import type { FC } from "react";
import { memo, useMemo } from "react";

import { GroupToReviewContext } from "../contexts/thread-row-hints-context";
import GroupHeader from "../group-header";
import SortableThreadItem from "../sortable-thread-item";
import type { BranchNode, LoadingStates, ThreadGroup } from "../types";
import { getGroupType, groupCollapseKey } from "../utilities";

interface ThreadGroupRendererProps {
    /** dnd-kit listeners for the project drag handle. Absent for non-project groups. */
    dragListeners?: unknown;
    expandedThreads: Set<string>;
    flattenedThreads: BranchNode[];
    getGroupThreadIds: (group: ThreadGroup) => string[];
    group: ThreadGroup;
    handleCreateBranch: (threadId: string) => void;
    handleDeleteProject: (projectId: string) => void;
    handleDeleteThread: (threadId: string) => void;
    handleDownloadThread: (node: BranchNode, format: "json" | "txt" | "pdf") => void;
    handleEditProject: (projectId: string) => void;
    handleGroupToggle: (group: ThreadGroup, e: React.MouseEvent) => void;
    handleMouseEnter: () => void;
    handlePinProject: (projectId: string, isPinned: boolean) => void;
    handlePinThread: (threadId: string) => void;
    handleThreadToggle: (threadId: string, index: number, isShiftClick: boolean) => void;
    handleUnpinThread: (threadId: string) => void;
    isReordering?: boolean;
    isSelectionMode: boolean;
    loadingStates: LoadingStates;
    projectPinnedAt?: number | null;
    selectedThreadIds: Set<string>;
    toggleExpanded: (threadId: string) => void;
    toggleGroupCollapsed: (groupType: import("../types").GroupType, projectId?: string) => void;
    updateThread: (threadId: string, model: string, status: "archived" | "active") => void;
}

/**
 * Renders a single thread group with its header and thread items.
 *
 * Used for both plain groups (Today, Last 7 days, Pinned, …) and project groups;
 * the latter pass `dragListeners`/`isReordering` from the `SortableProjectGroup`
 * wrapper they are rendered inside.
 */
const ThreadGroupRenderer: FC<ThreadGroupRendererProps> = memo(
    ({
        dragListeners,
        expandedThreads,
        flattenedThreads,
        getGroupThreadIds,
        group,
        handleCreateBranch,
        handleDeleteProject,
        handleDeleteThread,
        handleDownloadThread,
        handleEditProject,
        handleGroupToggle,
        handleMouseEnter,
        handlePinProject,
        handlePinThread,
        handleThreadToggle,
        handleUnpinThread,
        isReordering,
        isSelectionMode,
        loadingStates,
        projectPinnedAt,
        selectedThreadIds,
        toggleExpanded,
        toggleGroupCollapsed,
        updateThread,
    }) => {
        const { t } = useLingui();
        // What an empty section says: a project and a collection take drops, any other has nothing to say.
        let emptyMessage = t`No threads in this group`;

        if (group.collection) {
            emptyMessage = t`Drop threads here to add them to this collection`;
        } else if (group.projectId) {
            emptyMessage = t`Drop threads here to add them to this project`;
        }

        // The sortable rows re-render whenever this list's identity changes: a new array per render would re-render every row.
        const sortableIds = useMemo(() => group.threads.map((candidate) => candidate.threadId), [group.threads]);

        return (
            <>
                <GroupHeader
                    dragListeners={dragListeners}
                    group={group}
                    groupThreadIds={getGroupThreadIds(group)}
                    isCollapsed={group.isCollapsed ?? false}
                    isReordering={isReordering}
                    isSelectionMode={isSelectionMode}
                    onDeleteProject={handleDeleteProject}
                    onEditProject={handleEditProject}
                    onPinProject={handlePinProject}
                    onToggleCollapse={() => {
                        if (isSelectionMode) {
                            return;
                        }

                        const groupType = getGroupType(group);

                        toggleGroupCollapsed(groupType, groupCollapseKey(group));
                    }}
                    onToggleSelection={(e) => handleGroupToggle(group, e)}
                    projectPinnedAt={projectPinnedAt}
                    selectedThreadIds={selectedThreadIds}
                />

                {/* Group Threads */}
                {!group.isCollapsed && !group.isEmptiedBySections && (
                    <GroupToReviewContext value={getGroupType(group) === "toReview"}>
                        <div className="space-y-0.5">
                            {group.threads.length === 0 ? (
                                <div className="text-muted-foreground px-2 py-4 text-center text-xs">{emptyMessage}</div>
                            ) : (
                                <SortableContext items={sortableIds} strategy={verticalListSortingStrategy}>
                                    {group.threads.map((thread) => {
                                        const threadIndexInFlattened = flattenedThreads.findIndex((candidate) => candidate.threadId === thread.threadId);

                                        return (
                                            <SortableThreadItem
                                                expandedThreads={expandedThreads}
                                                handleCreateBranch={handleCreateBranch}
                                                handleDeleteThread={handleDeleteThread}
                                                handleDownloadThread={handleDownloadThread}
                                                handleMouseEnter={handleMouseEnter}
                                                handlePinThread={handlePinThread}
                                                handleThreadToggle={handleThreadToggle}
                                                handleUnpinThread={handleUnpinThread}
                                                index={threadIndexInFlattened}
                                                isSelected={selectedThreadIds.has(thread.threadId)}
                                                isSelectionMode={isSelectionMode}
                                                key={thread.threadId}
                                                loadingStates={loadingStates}
                                                node={thread}
                                                selectedThreadIds={selectedThreadIds}
                                                toggleExpanded={toggleExpanded}
                                                updateThread={updateThread}
                                            />
                                        );
                                    })}
                                </SortableContext>
                            )}
                        </div>
                    </GroupToReviewContext>
                )}
            </>
        );
    },
);

export default ThreadGroupRenderer;
