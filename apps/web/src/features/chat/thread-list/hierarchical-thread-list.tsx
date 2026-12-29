import { closestCorners, DndContext, KeyboardSensor, PointerSensor, useDroppable, useSensor, useSensors } from "@dnd-kit/core";
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { plural } from "@lingui/core/macro";
import { Plural, useLingui } from "@lingui/react/macro";
import { DEFAULT_CHAT_MODEL } from "@neore/ai/constants";
import { resolveRetiredModelId } from "@neore/ai/models";
import type { Id } from "@neore/backend/dataModel";
import { Button } from "@neore/ui/components/button";
import MOBILE_BREAKPOINT_QUERY from "@neore/ui/utils/breakpoints";
import cn from "@neore/ui/utils/cn";
import { CircleNotchIcon, PushPinSlashIcon, TrashIcon, XIcon } from "@phosphor-icons/react";
import { useMutation, useQueries, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useVirtualizer } from "@tanstack/react-virtual";
import type { FC, ReactNode } from "react";
import { lazy, memo, startTransition, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useMediaMatch } from "rooks";

import DeleteConfirmationDialog from "@/components/delete-confirmation-dialog";
import { useImpersonating } from "@/features/admin/hooks/use-is-impersonating";
import CollectionDialogs from "@/features/chat/collections/collection-dialogs";
import SelectionCollectionMenu from "@/features/chat/collections/selection-collection-menu";
import { useCollectionActions } from "@/features/chat/collections/use-collection-actions";
import { THREAD_TAG_TINT_CLASSES } from "@/features/chat/tags/thread-tag-colors";
import type { ThreadTagColor } from "@/features/chat/tags/thread-tag-logic";
import { PullRequestCountsProvider } from "@/features/develop/components/pull-request-counts";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";
import {
    useDeleteProject,
    useMoveThreadToProject,
    usePinProject,
    useProjectList,
    useProjects,
    useUnpinProject,
    useUpdateProjectOrder,
} from "@/features/projects/hooks/use-projects";
import useAfterFirstPaint from "@/hooks/use-after-first-paint";
import { useHasOpened } from "@/hooks/use-has-opened";
import { useCRPC } from "@/lib/lunora/crpc";
import settle from "@/lib/settle";
import { showError, showInfo } from "@/lib/toast";

import applyDragEnd from "./apply-drag-end";
import CollectionDropTarget from "./components/collection-drop-target";
import ThreadGroupRenderer from "./components/thread-group-renderer";
import { KeyboardSelectionProvider } from "./contexts/keyboard-selection-context";
import { SearchQueryContext } from "./contexts/search-query-context";
import type { RowProject } from "./contexts/thread-row-hints-context";
import { GroupProjectContext, GroupToReviewContext, ThreadRowHintsContext } from "./contexts/thread-row-hints-context";
import { WaitingDetailsProvider } from "./contexts/waiting-details-context";
import GroupHeader from "./group-header";
import { useComputers } from "./hooks/use-computers";
import useKeyboardNavigation from "./hooks/use-keyboard-navigation";
import useStableCallback from "./hooks/use-stable-callback";
import useThreadGroups from "./hooks/use-thread-groups";
import useThreadHandlers from "./hooks/use-thread-handlers";
import useThreadListKeyboard from "./hooks/use-thread-list-keyboard";
import { recordCurrentSearch } from "./lib/recent-searches";
import { CLOUD_RUNNER } from "./lib/runner-filter";
import { ancestorsOf, countSections, EMPTY_SECTION_COUNTS, filterGroupsBySection, groupsToOpenOnPick, sameSectionCounts } from "./lib/section-filter";
import { renameFocusTarget } from "./rename-focus-target";
import RenameThreadDialog from "./rename-thread-dialog";
import SnoozeUntilDialog from "./snooze-until-dialog";
import SortableThreadItem from "./sortable-thread-item";
import { useSidebarThreadOrderStore } from "./stores/sidebar-thread-order-store";
import { selectSectionFilter, useThreadListUIStore } from "./stores/thread-list-ui-store";
import { isThreadLocked } from "./thread-lock";
import type { BranchNode, GroupType, HierarchicalThreadListProperties, MinimalThreadRelationship, ThreadGroup } from "./types";
import type { ThreadDateRange } from "./utilities";
import { getGroupType, groupCollapseKey, isDragBlocked, isGroupFullySelected, selectedPinnedThreadIds, selectThreadIdsByDate } from "./utilities";

/** The most projects beyond the project list's first page whose titles the list reads by id. */
const MAX_UNLISTED_PROJECT_LOOKUPS = 20;

// Lazy: a dialog opened on demand, with its icon picker and project panels.
const ProjectFormDialog = lazy(() => import("@/features/projects/components/project-form-dialog"));

// ============================================================================
// Inlined Components (previously separate files)
// ============================================================================

// SelectionToolbar - Toolbar for bulk thread operations
const SelectionToolbar: FC<{
    isAllSelected: boolean;
    onClearSelection: () => void;
    onDeleteSelected: () => void;
    onDone: () => void;
    onSelectAll: () => void;
    onSelectByDate: (range: ThreadDateRange) => void;
    onUnpinSelected: () => void;
    /** How many of the selected chats are pinned: the unpin control shows only for at least one. */
    pinnedCount: number;
    selectedCount: number;
    selectedThreadIds: ReadonlyArray<string>;
}> = memo(
    ({
        isAllSelected,
        onClearSelection,
        onDeleteSelected,
        onDone,
        onSelectAll,
        onSelectByDate,
        onUnpinSelected,
        pinnedCount,
        selectedCount,
        selectedThreadIds,
    }) => {
        const { t } = useLingui();
        // An admin acting as the owner may not delete their chats: the server refuses it.
        const isImpersonating = useImpersonating();
        const [showDeleteDialog, setShowDeleteDialog] = useState(false);
        const [isDateRangeOpen, setIsDateRangeOpen] = useState(false);
        const [dateRange, setDateRange] = useState<ThreadDateRange>({ from: "", to: "" });
        const hasDateRange = dateRange.from !== "" || dateRange.to !== "";
        const dateFromId = useId();
        const dateToId = useId();

        // Bulk delete always confirms, whatever the single-chat setting says: it can remove many chats at once.
        const handleDeleteClick = () => setShowDeleteDialog(true);
        const handleConfirmDelete = () => {
            onDeleteSelected();
            setShowDeleteDialog(false);
        };

        return (
            <>
                <div className="bg-sidebar-accent text-brand-black dark:text-brand-white flex items-center justify-between gap-2 rounded-lg px-3 py-2">
                    <div className="flex items-center gap-2">
                        <span className="text-sm font-medium">
                            <Plural one="# chat selected" other="# chats selected" value={selectedCount} />
                        </span>
                        <Button className="h-6 px-2 text-xs" onClick={onSelectAll} size="sm" variant="ghost">
                            {isAllSelected ? t`Deselect all` : t`Select all`}
                        </Button>
                        {selectedCount > 0 && (
                            <Button className="h-6 px-2 text-xs" onClick={onClearSelection} size="sm" variant="ghost">
                                {t`Clear`}
                            </Button>
                        )}
                    </div>
                    <div className="flex items-center gap-2">
                        <Button
                            aria-expanded={isDateRangeOpen}
                            className="h-6 px-2 text-xs"
                            onClick={() => setIsDateRangeOpen((open) => !open)}
                            size="sm"
                            variant="ghost"
                        >
                            {t`Select by date`}
                        </Button>
                        {!isImpersonating && <SelectionCollectionMenu disabled={selectedCount === 0} onFiled={onDone} selectedThreadIds={selectedThreadIds} />}
                        {pinnedCount > 0 && !isImpersonating && (
                            <Button className="h-6 px-2 text-xs" onClick={onUnpinSelected} size="sm" variant="ghost">
                                <PushPinSlashIcon aria-hidden="true" className="mr-1 h-3 w-3" />
                                {t`Unpin`}
                            </Button>
                        )}
                        {selectedCount > 0 && !isImpersonating && (
                            <Button className="text-destructive hover:bg-destructive/20 h-6 px-2 text-xs" onClick={handleDeleteClick} size="sm" variant="ghost">
                                <TrashIcon className="mr-1 h-3 w-3" />
                                {t`Delete`}
                            </Button>
                        )}
                        <Button className="h-6 px-2 text-xs" onClick={onDone} size="sm" variant="ghost">
                            <XIcon className="mr-1 h-3 w-3" />
                            {t`Done`}
                        </Button>
                    </div>
                </div>
                {isDateRangeOpen && (
                    <div
                        aria-label={t`Select chats active in a date range`}
                        className="bg-sidebar-accent text-brand-black dark:text-brand-white flex flex-wrap items-center gap-2 rounded-lg px-3 py-2 text-xs"
                        id="select-by-date-range"
                        role="group"
                    >
                        <div className="flex items-center gap-1">
                            <label htmlFor={dateFromId}>{t`From`}</label>
                            <input
                                className="bg-background rounded border px-1.5 py-0.5"
                                id={dateFromId}
                                max={dateRange.to || undefined}
                                onChange={(event) =>
                                    setDateRange((previous) => {
                                        return { ...previous, from: event.target.value };
                                    })
                                }
                                type="date"
                                value={dateRange.from}
                            />
                        </div>
                        <div className="flex items-center gap-1">
                            <label htmlFor={dateToId}>{t`To`}</label>
                            <input
                                className="bg-background rounded border px-1.5 py-0.5"
                                id={dateToId}
                                min={dateRange.from || undefined}
                                onChange={(event) =>
                                    setDateRange((previous) => {
                                        return { ...previous, to: event.target.value };
                                    })
                                }
                                type="date"
                                value={dateRange.to}
                            />
                        </div>
                        <Button className="h-6 px-2 text-xs" disabled={!hasDateRange} onClick={() => onSelectByDate(dateRange)} size="sm" variant="ghost">
                            {t`Select matching`}
                        </Button>
                    </div>
                )}
                <DeleteConfirmationDialog
                    description={t`Are you sure you want to delete ${plural(selectedCount, { one: "# chat", other: "# chats" })}? This action cannot be undone and will permanently remove all messages in these conversations.`}
                    onConfirm={handleConfirmDelete}
                    onOpenChange={setShowDeleteDialog}
                    open={showDeleteDialog}
                    title={t`Delete Chats`}
                />
            </>
        );
    },
);

// SortableProjectGroup - Wrapper for drag-sortable project groups
const SortableProjectGroup: FC<{ children: (listeners: any) => ReactNode; projectId: string }> = ({ children, projectId }) => {
    const { attributes, isDragging, listeners, setNodeRef, transform, transition } = useSortable({ id: `project-group-${projectId}` });

    const style = {
        opacity: isDragging ? 0.5 : 1,
        transform: CSS.Transform.toString(transform),
        transition,
    };

    return (
        <div ref={setNodeRef} style={style} {...attributes}>
            {children(listeners)}
        </div>
    );
};

// ============================================================================
// Main Components
// ============================================================================

/** The sections that lead the list: what waits on the person, what they have not read, and what is running. */
const STATE_GROUPS: ReadonlySet<GroupType> = new Set<GroupType>(["needsYou", "toReview", "working"]);

/** The colour a section is shaded in, when its collection asks for it. */
const tintOf = (group: ThreadGroup): ThreadTagColor | undefined => (group.collection?.tinted ? group.collection.color : undefined);

/**
 * One row of the virtualized list. A thread row carries the project of its section: it renders apart from the section's wrapper,
 * so the row could not otherwise tell that the section already names its project.
 */
type VirtualItem =
    | { group: ThreadGroup; groupType: GroupType; type: "group" }
    | { groupProjectId?: string; groupTint?: ThreadTagColor; index: number; isInToReview: boolean; thread: BranchNode; type: "thread" };

// Separate component for virtualized rendering to isolate useVirtualizer from React Compiler
// This allows the main component to be optimized while keeping virtualization working
// Component to make project groups droppable
const ProjectGroupContainer: FC<{ children: ReactNode; isProjectGroup: boolean; projectId?: string }> = ({ children, isProjectGroup, projectId }) => {
    const fallbackId = useId();
    const { isOver, setNodeRef } = useDroppable({
        data: {
            projectId,
            type: "project-container",
        },
        disabled: !isProjectGroup,
        id: isProjectGroup && projectId ? `project-${projectId}` : `no-project-${fallbackId}`,
    });

    if (!isProjectGroup) {
        return <div className="space-y-1">{children}</div>;
    }

    return (
        <div
            className={`space-y-1 transition-colors ${isOver ? "bg-accent/30 ring-accent rounded-md ring-2" : ""}`}
            ref={setNodeRef}
            style={{ minHeight: "40px", position: "relative" }}
        >
            <GroupProjectContext value={projectId}>{children}</GroupProjectContext>
        </div>
    );
};

/** One object for the list's life: new sensor options make new activators, and the drag context then re-renders every sortable row. */
const KEYBOARD_SENSOR_OPTIONS = { coordinateGetter: sortableKeyboardCoordinates };

/** The same groups, as the same objects, in the same order. */
const sameGroupList = (left: ReadonlyArray<ThreadGroup>, right: ReadonlyArray<ThreadGroup>): boolean =>
    left.length === right.length && left.every((group, index) => group === right[index]);

const VirtualizedThreadList: FC<{
    expandedThreads: Set<string>;
    flattenedThreads: BranchNode[];
    getGroupThreadIds: (group: ThreadGroup) => string[];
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
    isSelectionMode: boolean;
    loadingStates: any;
    projectsMap: Map<string, any>;
    selectedThreadIds: Set<string>;
    toggleExpanded: (threadId: string) => void;
    toggleGroupCollapsed: (groupType: GroupType, projectId?: string) => void;
    updateThread: (threadId: string, model: string, status: "archived" | "active") => void;
    virtualItems: VirtualItem[];
}> = memo(({ virtualItems, ...props }) => {
    const parentReference = useRef<HTMLDivElement>(null);
    const { t } = useLingui();

    // Memoize estimateSize callback
    const estimateSize = useCallback(
        (index: number) => {
            const item = virtualItems[index];

            return item?.type === "group" ? 36 : 48;
        },
        [virtualItems],
    );

    // Memoize getScrollElement callback
    const getScrollElement = useCallback(() => parentReference.current, []);

    // Memoize virtualizer options
    const virtualizerOptions = useMemo(() => {
        return {
            count: virtualItems.length,
            estimateSize,
            getScrollElement,
            overscan: 10,
        };
    }, [virtualItems.length, estimateSize, getScrollElement]);

    // useVirtualizer is incompatible with React Compiler, but isolated in this component
    const virtualizer = useVirtualizer(virtualizerOptions);

    return (
        <div
            className="h-full overflow-auto"
            ref={parentReference}
            style={{
                height: "100%",
                width: "100%",
            }}
        >
            <div
                style={{
                    height: `${virtualizer.getTotalSize()}px`,
                    position: "relative",
                    width: "100%",
                }}
            >
                {virtualizer.getVirtualItems().map((virtualItem) => {
                    const item = virtualItems[virtualItem.index];

                    if (!item) {
                        return null;
                    }

                    return (
                        <div
                            data-index={virtualItem.index}
                            key={virtualItem.key}
                            // Measured, not sized: a two-line card's height depends on the density and on what its second line holds.
                            ref={virtualizer.measureElement}
                            style={{
                                left: 0,
                                position: "absolute",
                                top: 0,
                                transform: `translateY(${virtualItem.start}px)`,
                                width: "100%",
                            }}
                        >
                            {item.type === "group" ? (
                                (() => {
                                    const project = item.group.projectId ? props.projectsMap.get(item.group.projectId) : null;
                                    const isProjectGroup = item.groupType === "project" && Boolean(item.group.projectId);
                                    const header = (
                                        <>
                                            <GroupHeader
                                                group={item.group}
                                                groupThreadIds={props.getGroupThreadIds(item.group)}
                                                isCollapsed={item.group.isCollapsed ?? false}
                                                isSelectionMode={props.isSelectionMode}
                                                onDeleteProject={props.handleDeleteProject}
                                                onEditProject={props.handleEditProject}
                                                onPinProject={props.handlePinProject}
                                                onToggleCollapse={() => {
                                                    if (!props.isSelectionMode) {
                                                        props.toggleGroupCollapsed(item.groupType, groupCollapseKey(item.group));
                                                    }
                                                }}
                                                onToggleSelection={(e) => props.handleGroupToggle(item.group, e)}
                                                projectPinnedAt={project?.pinnedAt}
                                                selectedThreadIds={props.selectedThreadIds}
                                            />
                                            {!item.group.isCollapsed &&
                                                item.group.threads.length === 0 &&
                                                item.group.projectId &&
                                                !item.group.isEmptiedBySections && (
                                                    <div className="text-muted-foreground px-2 py-4 text-center text-xs">
                                                        {t`Drop chats here to add them to this project`}
                                                    </div>
                                                )}
                                            {!item.group.isCollapsed && item.group.threads.length === 0 && item.group.collection && (
                                                <div className="text-muted-foreground px-2 py-4 text-center text-xs">
                                                    {t`Drop chats here to add them to this collection`}
                                                </div>
                                            )}
                                        </>
                                    );

                                    // A collection's header takes drops; its members are rows of their own below it, which take them too.
                                    if (item.group.collection) {
                                        return (
                                            <CollectionDropTarget collectionId={item.group.collection.id} tint={tintOf(item.group)}>
                                                {header}
                                            </CollectionDropTarget>
                                        );
                                    }

                                    return (
                                        <ProjectGroupContainer isProjectGroup={isProjectGroup} projectId={item.group.projectId}>
                                            {header}
                                        </ProjectGroupContainer>
                                    );
                                })()
                            ) : (
                                <GroupProjectContext value={item.groupProjectId}>
                                    <GroupToReviewContext value={item.isInToReview}>
                                        <div className={cn("pb-0.5", item.groupTint && THREAD_TAG_TINT_CLASSES[item.groupTint])}>
                                            <SortableThreadItem
                                                expandedThreads={props.expandedThreads}
                                                handleCreateBranch={props.handleCreateBranch}
                                                handleDeleteThread={props.handleDeleteThread}
                                                handleDownloadThread={props.handleDownloadThread}
                                                handleMouseEnter={props.handleMouseEnter}
                                                handlePinThread={props.handlePinThread}
                                                handleThreadToggle={props.handleThreadToggle}
                                                handleUnpinThread={props.handleUnpinThread}
                                                index={item.index}
                                                isSelected={props.selectedThreadIds.has(item.thread.threadId)}
                                                isSelectionMode={props.isSelectionMode}
                                                key={item.thread.threadId}
                                                loadingStates={props.loadingStates}
                                                node={item.thread}
                                                selectedThreadIds={props.selectedThreadIds}
                                                toggleExpanded={props.toggleExpanded}
                                                updateThread={props.updateThread}
                                            />
                                        </div>
                                    </GroupToReviewContext>
                                </GroupProjectContext>
                            )}
                        </div>
                    );
                })}
            </div>
        </div>
    );
});

VirtualizedThreadList.displayName = "VirtualizedThreadList";

const HierarchicalThreadList: FC<
    HierarchicalThreadListProperties & { currentThreadId: string | undefined; threadRelationships: MinimalThreadRelationship[] }
> = ({
    collapsedGroups,
    collapsedProjects,
    currentThreadId,
    expandedThreads: storedExpandedThreads,
    isSearchError = false,
    isSearchLoading,
    isSelectionMode,
    lastSelectedIndex,
    loadingStates,
    messageSearchResults,
    onExitSelectionMode,
    searchQuery,
    searchType,
    selectedCategory,
    selectedThreadIds,
    setLastSelectedIndex,
    setLoadingStates,
    setSelectedThreadIds,
    setShowKeyboardHelp,
    threadRelationships,
    threadSearchResults,
    toggleExpanded,
    toggleGroupCollapsed,
}) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const { mutateAsync: updateThreadOrderMutation } = useMutation(crpc.chat.functions.updateThreadOrder.mutationOptions());
    const [editingProject, setEditingProject] = useState<{
        _id: string;
        color?: string;
        context?: string;
        defaultEnabledFeatures?: string[];
        defaultModel?: string;
        defaultReasoningEffort?: number;
        description?: string;
        icon?: string;
        title: string;
    } | null>(null);
    const [showProjectFormDialog, setShowProjectFormDialog] = useState(false);
    // Mounted on first open only: a lazy dialog rendered closed still loads its chunk on first paint.
    const hasOpenedProjectForm = useHasOpened(showProjectFormDialog);
    const [projectToDelete, setProjectToDelete] = useState<{ id: string; name: string } | null>(null);
    const [isDeletingProject, setIsDeletingProject] = useState(false);

    const projects = useProjects();
    const { mutateAsync: deleteProject } = useDeleteProject();
    const { mutateAsync: pinProject } = usePinProject();
    const { mutateAsync: unpinProject } = useUnpinProject();
    const { mutateAsync: moveThreadToProject } = useMoveThreadToProject();
    const { mutateAsync: updateProjectOrderMutation } = useUpdateProjectOrder();

    const threadHandlers = useThreadHandlers(setLoadingStates, currentThreadId);
    const { handleBulkDeleteThreads, handleBulkUnpinThreads } = threadHandlers;
    // Every row gets these: kept stable, so their closures changing (with the open thread, or the thread data) re-renders no row.
    const handleCreateBranch = useStableCallback(threadHandlers.handleCreateBranch);
    const handleDeleteThread = useStableCallback(threadHandlers.handleDeleteThread);
    const handleDownloadThread = useStableCallback(threadHandlers.handleDownloadThread);
    const handlePinThread = useStableCallback(threadHandlers.handlePinThread);
    const handleUnpinThread = useStableCallback(threadHandlers.handleUnpinThread);
    const updateThread = useStableCallback(threadHandlers.updateThread);

    const {
        isPlaceholderData,
        isRunnerPending,
        threadGroups: allThreadGroups,
        threadsData,
        pinnedThreads,
    } = useThreadGroups(
        collapsedGroups,
        collapsedProjects,
        searchQuery,
        searchType,
        selectedCategory,
        threadRelationships,
        threadSearchResults,
        messageSearchResults,
        currentThreadId,
    );

    // The collections' sections: the dialogs they open name a collection and count its chats from these.
    const collectionGroups = useMemo(() => allThreadGroups.filter((group) => group.collection !== undefined), [allThreadGroups]);
    const { fileThreads } = useCollectionActions();

    // The section bar's choice. A search looks through every thread, so while one is typed or shown the filter stands aside.
    const sectionFilter = useThreadListUIStore(selectSectionFilter);
    const sectionsToOpen = useThreadListUIStore((state) => state.sectionsToOpen);
    const setSectionCounts = useThreadListUIStore((state) => state.setSectionCounts);
    const typedSearchQuery = useThreadListUIStore((state) => state.searchQuery);
    const runnerFilter = useThreadListUIStore((state) => state.selectedRunner);
    const isSearching = searchQuery.trim() !== "" || typedSearchQuery.trim() !== "";

    // Groups the filter shows pass through as the same objects, so the rows under them do not re-render. Drag-and-drop works on
    // `allThreadGroups`: an order built from the filtered groups would drop the hidden threads from it.
    // Picking a section opens its group once if it was collapsed; after that its own chevron decides.
    // A pick made before the list has loaded, or while the Shared list was on screen, waits for it.
    useEffect(() => {
        // Read from the store, not from this render: an effect that runs twice must not toggle the groups back.
        const { sectionsToOpen: picked } = useThreadListUIStore.getState();

        if (!threadsData || picked.length === 0) {
            return;
        }

        useThreadListUIStore.setState({ sectionsToOpen: [] });

        for (const group of groupsToOpenOnPick(allThreadGroups, picked)) {
            if (group.groupType) {
                toggleGroupCollapsed(group.groupType, groupCollapseKey(group));
            }
        }
    }, [allThreadGroups, sectionsToOpen, threadsData, toggleGroupCollapsed]);

    const filteredGroups = useMemo(
        () => (isSearching ? allThreadGroups : filterGroupsBySection(allThreadGroups, sectionFilter, currentThreadId)),
        [allThreadGroups, currentThreadId, isSearching, sectionFilter],
    );

    // A group kept only for the open thread shows the path down to it, even past a branch collapsed by hand.
    const expandedThreads = useMemo(() => {
        if (!currentThreadId) {
            return storedExpandedThreads;
        }

        const path = filteredGroups
            .filter((group) => group.keepsOpenThread)
            .flatMap((group) => group.threads)
            .map((root) => ancestorsOf(root, currentThreadId))
            .find((ancestors) => ancestors !== undefined);

        if (!path || path.every((threadId) => storedExpandedThreads.has(threadId))) {
            return storedExpandedThreads;
        }

        return new Set([...storedExpandedThreads, ...path]);
    }, [currentThreadId, filteredGroups, storedExpandedThreads]);

    // A selection made while searching spans every section; once search closes, the rows the section hides drop out of it, so
    // bulk delete never takes a thread the list no longer shows. Collapsed groups still count as shown. While searching the list
    // is the results alone (none while they load), so a selection gathered across searches is left alone until search closes.
    useEffect(() => {
        if (isSearching || !threadsData || selectedThreadIds.size === 0) {
            return;
        }

        const shown = new Set<string>();
        const collect = (node: BranchNode) => {
            shown.add(node.threadId);
            node.children.forEach((child) => collect(child));
        };

        filteredGroups.forEach((group) => group.threads.forEach((thread) => collect(thread)));

        if ([...selectedThreadIds].some((id) => !shown.has(id))) {
            setSelectedThreadIds((previous) => new Set([...previous].filter((id) => shown.has(id))));
        }
    }, [filteredGroups, isSearching, selectedThreadIds, setSelectedThreadIds, threadsData]);

    // The same groups keep the same list: a new array re-derives every row's inputs (the pull request counts' ids among them) for nothing.
    // Adjusted during render, as `previousInputs` in the list's owner does, so the list and the groups change together.
    const [shownGroups, setShownGroups] = useState<ThreadGroup[]>(filteredGroups);
    let threadGroups = shownGroups;

    if (!sameGroupList(shownGroups, filteredGroups)) {
        threadGroups = filteredGroups;
        setShownGroups(filteredGroups);
    }

    // The bar's counts are the loaded rows of the unfiltered list; the dock beside the list reads them from the store.
    // With no list loaded (a switch to another organization still on its way) the counts are none, not the last list's.
    useEffect(() => {
        if (isSearching) {
            return;
        }

        const counts = threadsData ? countSections(allThreadGroups) : EMPTY_SECTION_COUNTS;

        if (!sameSectionCounts(counts, useThreadListUIStore.getState().sectionCounts)) {
            setSectionCounts(counts);
        }
    }, [allThreadGroups, isSearching, setSectionCounts, threadsData]);

    // Create a map of projectId to project data for quick lookup
    const projectsMap = useMemo(() => {
        const map = new Map();

        (projects || []).forEach((project: any) => {
            map.set(project._id, project);
        });

        return map;
    }, [projects]);

    // The rows' second line names a project by its title, and a model only when it is not one a new chat starts on.
    const { data: aiPreferences, isError: preferencesFailed } = useQuery(crpc.auth.functions.getAIUserPreferences.queryOptions({}));
    const defaultModels = useMemo(() => {
        if (aiPreferences === undefined) {
            // A first read that failed never answers: the rows then go by the app's default alone. A failed refresh keeps the
            // preferences already read, below.
            return preferencesFailed ? new Set([DEFAULT_CHAT_MODEL]) : undefined;
        }

        const saved = (aiPreferences?.defaultModels ?? {}) as Record<string, string | undefined>;

        // A saved default may name a model Cloudflare removed: the row compares it as the model that now runs it.
        return new Set([DEFAULT_CHAT_MODEL, ...Object.values(saved).flatMap((model) => (typeof model === "string" ? [resolveRetiredModelId(model)] : []))]);
    }, [aiPreferences, preferencesFailed]);
    // The project list is one page. When it is cut, the projects of the rows on screen (search results included, collapsed
    // groups and closed branches not) that the page lacks are read by id, a few at most: each costs a request.
    const { hasMore: projectListCut } = useProjectList();
    // A string first: the shown groups are rebuilt on every thread switch, and a new array each time would re-render every row.
    const unlistedProjectIdsKey = useMemo(() => {
        if (!projectListCut) {
            return "";
        }

        const ids = new Set<string>();
        const collect = (node: BranchNode) => {
            if (node.projectId && !projectsMap.has(node.projectId)) {
                ids.add(node.projectId);
            }

            // Only the rows on screen, as the list draws them: an open branch's children, a collapsed group's nothing.
            if (expandedThreads.has(node.threadId)) {
                node.children.forEach((child) => collect(child));
            }
        };

        filteredGroups.forEach((group) => {
            if (!group.isCollapsed) {
                group.threads.forEach((thread) => collect(thread));
            }
        });

        return [...ids].slice(0, MAX_UNLISTED_PROJECT_LOOKUPS).join(",");
    }, [expandedThreads, filteredGroups, projectListCut, projectsMap]);
    const unlistedProjectIds = useMemo(() => (unlistedProjectIdsKey ? unlistedProjectIdsKey.split(",") : []), [unlistedProjectIdsKey]);
    // Serialised, so the hints below change only when a project does, not on every render; JSON keeps any title intact.
    const unlistedProjectsKey = useQueries({
        combine: (results) => JSON.stringify(results.map(({ data }) => (data ? { color: data.color, icon: data.icon, title: data.title } : null))),
        queries: unlistedProjectIds.map((projectId) => crpc.projects.functions.getProject.queryOptions({ projectId: projectId as Id<"projects"> })),
    });
    const computers = useComputers(allThreadGroups);
    const rowHints = useMemo(() => {
        const rowProjects = new Map<string, RowProject>();

        for (const [projectId, { color, icon, title }] of projectsMap) {
            rowProjects.set(projectId, { color, icon, title });
        }

        const unlistedProjects = JSON.parse(unlistedProjectsKey) as (RowProject | null)[];

        unlistedProjectIds.forEach((projectId, index) => {
            const project = unlistedProjects[index];

            if (project?.title) {
                rowProjects.set(projectId, project);
            }
        });

        return { computers, defaultModels, projects: rowProjects };
    }, [computers, defaultModels, projectsMap, unlistedProjectIds, unlistedProjectsKey]);

    const handleEditProject = useCallback(
        (projectId: string) => {
            const project = projectsMap.get(projectId);

            if (project) {
                setEditingProject(project);
                setShowProjectFormDialog(true);
            }
        },
        [projectsMap],
    );

    const handleDeleteProject = useCallback(
        (projectId: string) => {
            const project = projectsMap.get(projectId);

            if (project) {
                setProjectToDelete({ id: projectId, name: project.title });
            }
        },
        [projectsMap],
    );

    const handleConfirmDeleteProject = useCallback(async () => {
        if (!projectToDelete) {
            return;
        }

        setIsDeletingProject(true);

        await settle(
            async () => {
                try {
                    // Ids in this component travel as plain strings (dnd-kit `active.id`/`over.id`,
                    // `BranchNode`/`ThreadGroup` fields, local dialog state) but always originate
                    // from documents returned by the backend, so the brand is re-applied here.
                    await deleteProject({ projectId: projectToDelete.id as Id<"projects"> });
                    setProjectToDelete(null);
                } catch (error) {
                    console.error("Failed to delete project:", error);
                    showError(t`Failed to delete project`);
                }
            },
            () => setIsDeletingProject(false),
        );
    }, [deleteProject, projectToDelete, t]);

    const handlePinProject = useCallback(
        async (projectId: string, isPinned: boolean) => {
            // Chosen outside the `try`: the React Compiler cannot lower a conditional inside one.
            const togglePin = isPinned ? unpinProject : pinProject;

            try {
                await togglePin({ projectId: projectId as Id<"projects"> });
            } catch (error) {
                console.error("Failed to pin/unpin project:", error);
            }
        },
        [pinProject, unpinProject],
    );

    // Convert Set to sorted array for stable memoization
    const expandedThreadsArray = useMemo(() => [...expandedThreads].toSorted((a, b) => a.localeCompare(b)), [expandedThreads]);

    // Get all visible thread IDs for selection
    const visibleNodes = useMemo(() => {
        const visible: BranchNode[] = [];
        const expandedSet = new Set(expandedThreadsArray); // Reconstruct Set from array

        const collectNodes = (node: BranchNode) => {
            visible.push(node);

            if (expandedSet.has(node.threadId)) {
                node.children.forEach((child) => collectNodes(child));
            }
        };

        threadGroups.forEach((group) => {
            if (!group.isCollapsed) {
                group.threads.forEach((thread) => collectNodes(thread));
            }
        });

        return visible;
    }, [threadGroups, expandedThreadsArray]);

    const visibleThreadIds = useMemo(() => visibleNodes.map((node) => node.threadId), [visibleNodes]);
    // Asked only while a shown chat waits, after the first paint: a list with nothing waiting in it makes no query.
    const hasWaitingThread = useMemo(() => visibleNodes.some((node) => node.awaitingInput !== undefined), [visibleNodes]);
    const waitingDetailsReady = useAfterFirstPaint();

    // Select (never deselect) the visible threads active in the range. Pinned ones are skipped inside.
    const handleSelectByDate = useCallback(
        (range: ThreadDateRange) => {
            const matchingIds = selectThreadIdsByDate(visibleNodes, range);

            if (matchingIds.length === 0) {
                showInfo(t`No chats were active in that date range.`);

                return;
            }

            setSelectedThreadIds((previous) => new Set([...previous, ...matchingIds]));
        },
        [visibleNodes, setSelectedThreadIds, t],
    );

    const isAllSelected = useMemo(
        () => visibleThreadIds.length > 0 && visibleThreadIds.every((id) => selectedThreadIds.has(id)),
        [visibleThreadIds, selectedThreadIds],
    );

    const selectedIdList = useMemo(() => [...selectedThreadIds], [selectedThreadIds]);

    const handleSelectAll = useCallback(() => {
        if (isAllSelected) {
            setSelectedThreadIds((previous) => {
                const next = new Set(previous);

                visibleThreadIds.forEach((id) => next.delete(id));

                return next;
            });
        } else {
            setSelectedThreadIds((previous) => {
                const next = new Set(previous);

                visibleThreadIds.forEach((id) => next.add(id));

                return next;
            });
        }
    }, [isAllSelected, visibleThreadIds, setSelectedThreadIds]);

    const handleClearSelection = useCallback(() => {
        setSelectedThreadIds(new Set());
        setLastSelectedIndex(-1);
    }, [setSelectedThreadIds, setLastSelectedIndex]);

    // Flatten threads for keyboard navigation
    const flattenedThreads = useMemo(() => {
        const flattened: BranchNode[] = [];

        const flattenNode = (node: BranchNode) => {
            flattened.push(node);

            if (expandedThreads.has(node.threadId)) {
                node.children.forEach((child) => flattenNode(child));
            }
        };

        threadGroups.forEach((group) => {
            if (!group.isCollapsed) {
                group.threads.forEach((thread) => flattenNode(thread));
            }
        });

        return flattened;
    }, [threadGroups, expandedThreads]);

    // The order the person sees, for the commands that move to the next thread from outside the list (the composer's send and next).
    // Not while the loading screen shows: the rows are not on screen yet, and a search over them would name a thread nobody has seen.
    const isLoaded = Boolean(threadsData);
    // A closed left sidebar slides the list off screen without unmounting it, so its rows are not a visible order: send and next stays put.
    // The desktop sidebar and the mobile drawer have their own flags, and only the one for the current viewport says the list is on screen.
    const isMobileViewport = useMediaMatch(MOBILE_BREAKPOINT_QUERY);
    const isSidebarShown = useUIStateStore((state) => (isMobileViewport ? state.sidebars.left?.isMobileOpen : state.sidebars.left?.isOpen) === true);

    useEffect(() => {
        if (!isLoaded || !isSidebarShown) {
            return undefined;
        }

        const order = flattenedThreads.map((node) => node.threadId);

        useSidebarThreadOrderStore.getState().setOrder(order);

        return () => useSidebarThreadOrderStore.getState().clearOrder(order);
    }, [flattenedThreads, isLoaded, isSidebarShown]);

    const navigate = useNavigate({ from: "/chat/$threadId" });
    const {
        handleArrowDown,
        handleArrowUp,
        handleEnter,
        handleEscape: handleKeyboardEscape,
        handleOpenSelectedMenu,
        handleRenameSelected,
        isKeyboardNavigating,
        resetNavigation,
        selectedThreadIndex,
    } = useKeyboardNavigation({
        flattenedThreads,
        navigate: useCallback(
            ({ threadId }: { threadId: string }) => {
                recordCurrentSearch();

                // Use startTransition to make thread switch non-blocking
                startTransition(() => {
                    void navigate({
                        params: { threadId },
                        to: "/chat/$threadId",
                    });
                });
            },
            [navigate],
        ),
    });

    // Handle thread selection with shift-click support
    const handleThreadToggle = useCallback(
        (threadId: string, index: number, isShiftClick: boolean) => {
            if (isShiftClick && lastSelectedIndex >= 0 && lastSelectedIndex !== index) {
                // Range selection
                const start = Math.min(lastSelectedIndex, index);
                const end = Math.max(lastSelectedIndex, index);
                const rangeThreads = flattenedThreads.slice(start, end + 1);
                const rangeIds = rangeThreads.map((candidate) => candidate.threadId);

                setSelectedThreadIds((previous) => {
                    const next = new Set(previous);
                    const allSelected = rangeIds.every((id) => next.has(id));

                    if (allSelected) {
                        // Deselect all in range
                        rangeIds.forEach((id) => next.delete(id));
                    } else {
                        // Select all in range
                        rangeIds.forEach((id) => next.add(id));
                    }

                    return next;
                });
            } else {
                // Single selection
                setSelectedThreadIds((previous) => {
                    const next = new Set(previous);

                    if (next.has(threadId)) {
                        next.delete(threadId);
                    } else {
                        next.add(threadId);
                    }

                    return next;
                });
            }

            setLastSelectedIndex(index);
        },
        [flattenedThreads, lastSelectedIndex, setSelectedThreadIds, setLastSelectedIndex],
    );

    const handleBulkDelete = useCallback(async () => {
        const threadIdsToDelete = [...selectedThreadIds];

        if (threadIdsToDelete.length === 0) {
            return;
        }

        // If current thread is selected, navigate away first
        if (currentThreadId && selectedThreadIds.has(currentThreadId)) {
            // Find a thread that's not being deleted
            const safeThread = visibleThreadIds.find((id) => !selectedThreadIds.has(id));

            if (safeThread) {
                void navigate({ from: "/chat/$threadId", params: { threadId: safeThread }, search: { initialMessage: undefined }, to: "/chat/$threadId" });
            } else {
                void navigate({ from: "/chat/$threadId", search: {}, to: "/chat" });
            }
        }

        // Delete all selected threads using bulk delete
        await handleBulkDeleteThreads(threadIdsToDelete);

        // Exit selection mode
        handleClearSelection();
        onExitSelectionMode();
    }, [selectedThreadIds, currentThreadId, visibleThreadIds, handleBulkDeleteThreads, navigate, handleClearSelection, onExitSelectionMode]);

    const selectedPinnedIds = useMemo(
        () =>
            selectedPinnedThreadIds(
                threadGroups,
                selectedThreadIds,
                pinnedThreads?.map((pinned: { _id: string }) => pinned._id),
            ),
        [threadGroups, selectedThreadIds, pinnedThreads],
    );

    // One confirmation for the whole batch; the selection is cleared once the unpinning has finished.
    const handleBulkUnpin = useCallback(() => {
        const batch = selectedThreadIds;

        handleBulkUnpinThreads(selectedPinnedIds, () => {
            // A selection made while the batch ran is left alone.
            if (useThreadListUIStore.getState().selectedThreadIds === batch) {
                handleClearSelection();
            }
        });
    }, [selectedPinnedIds, selectedThreadIds, handleBulkUnpinThreads, handleClearSelection]);

    // Helper to get all thread IDs in a group (including children if expanded)
    const getGroupThreadIds = useCallback(
        (group: ThreadGroup) => {
            const ids: string[] = [];

            const collectIds = (node: BranchNode) => {
                ids.push(node.threadId);

                if (expandedThreads.has(node.threadId)) {
                    node.children.forEach((child) => collectIds(child));
                }
            };

            if (!group.isCollapsed) {
                group.threads.forEach((thread) => collectIds(thread));
            }

            return ids;
        },
        [expandedThreads],
    );

    // Handle group checkbox toggle
    const handleGroupToggle = useCallback(
        (group: ThreadGroup, e: React.MouseEvent) => {
            e.stopPropagation();
            const groupThreadIds = getGroupThreadIds(group);
            const allSelected = isGroupFullySelected(groupThreadIds, selectedThreadIds);

            setSelectedThreadIds((previous) => {
                const next = new Set(previous);

                if (allSelected) {
                    groupThreadIds.forEach((id) => next.delete(id));
                } else {
                    groupThreadIds.forEach((id) => next.add(id));
                }

                return next;
            });
        },
        [getGroupThreadIds, selectedThreadIds, setSelectedThreadIds],
    );

    // Drag and drop sensors
    const sensors = useSensors(useSensor(PointerSensor), useSensor(KeyboardSensor, KEYBOARD_SENSOR_OPTIONS));

    // Handle drag end - implement thread reordering and moving to projects
    const handleDragEnd = useCallback(
        async (event: any) => {
            const { active, over } = event;

            if (!over || active.id === over.id) {
                return;
            }

            // While the list is the stored copy, orders built from it are stale (chats made elsewhere would sink, deleted ones linger), and its stand-in project group spans projects.
            if (isDragBlocked(allThreadGroups, isPlaceholderData, active.id, over.id)) {
                return;
            }

            setLoadingStates((previous) => {
                return { ...previous, reordering: true };
            });

            try {
                await applyDragEnd(active, over, allThreadGroups, {
                    moveThreadToProject,
                    setThreadCollection: ({ collectionId, threadId }) => fileThreads([threadId], collectionId),
                    updateProjectOrder: updateProjectOrderMutation,
                    updateThreadOrder: updateThreadOrderMutation,
                });
            } catch {
                showError(t`Failed to move chat`);
            }

            setLoadingStates((previous) => {
                return { ...previous, reordering: false };
            });
        },
        [setLoadingStates, updateThreadOrderMutation, updateProjectOrderMutation, allThreadGroups, fileThreads, isPlaceholderData, moveThreadToProject, t],
    );

    // Keyboard shortcuts - extracted to dedicated hook
    useThreadListKeyboard({
        handleArrowDown,
        handleArrowUp,
        handleEnter,
        handleKeyboardEscape,
        handleOpenSelectedMenu,
        handleRenameSelected,
        handleSelectAll,
        isKeyboardNavigating,
        isSelectionMode,
        navigate,
        onExitSelectionMode,
        selectedThreadIndex,
        setShowKeyboardHelp,
    });

    // Reset keyboard navigation on mouse interaction. Every row gets this, so it does not change when navigation starts or stops:
    // resetting when nothing is selected sets the state it already has, which renders nothing.
    const handleMouseEnter = resetNavigation;
    // The arrow keys' row, by id: the flat index matches no row's own index (those restart in each group), and child rows need it too.
    const keyboardThreadId = isKeyboardNavigating ? flattenedThreads[selectedThreadIndex]?.threadId : undefined;

    // Flatten all visible items for virtualization (groups + threads)
    const virtualItems = useMemo(() => {
        const items: VirtualItem[] = [];

        threadGroups.forEach((group) => {
            const groupType = getGroupType(group);

            items.push({ group, groupType, type: "group" });

            if (!group.isCollapsed) {
                group.threads.forEach((thread, index) => {
                    items.push({
                        groupProjectId: groupType === "project" ? group.projectId : undefined,
                        groupTint: tintOf(group),
                        index,
                        isInToReview: groupType === "toReview",
                        thread,
                        type: "thread",
                    });
                });
            }
        });

        return items;
    }, [threadGroups]);

    // Note: useVirtualizer is incompatible with React Compiler
    // The virtualized rendering is handled in renderThreadGroups below

    // The rename dialog and the open options menu live here, not in a row: a row can unmount while one is open
    // (virtualization, a filter). Each closes with its thread: when the thread leaves the list, or a rename's thread is locked.
    // The list root: rename returns focus here when the thread's row has unmounted.
    const listRootReference = useRef<HTMLDivElement>(null);
    const renameThreadId = useThreadListUIStore((state) => state.renameThreadId);
    const setRenameThreadId = useThreadListUIStore((state) => state.setRenameThreadId);
    const optionsMenuThreadId = useThreadListUIStore((state) => state.optionsMenuThreadId);
    const setOptionsMenuThreadId = useThreadListUIStore((state) => state.setOptionsMenuThreadId);
    const renameThread = renameThreadId === null ? undefined : flattenedThreads.find((node) => node.threadId === renameThreadId);
    const optionsMenuThread = optionsMenuThreadId === null ? undefined : flattenedThreads.find((node) => node.threadId === optionsMenuThreadId);
    const snoozeThreadId = useThreadListUIStore((state) => state.snoozeThreadId);
    const setSnoozeThreadId = useThreadListUIStore((state) => state.setSnoozeThreadId);
    const snoozeThread = snoozeThreadId === null ? undefined : flattenedThreads.find((node) => node.threadId === snoozeThreadId);

    // Like rename: the snooze dialog closes with its thread, so it cannot reopen when the thread comes back.
    useEffect(() => {
        if (snoozeThreadId !== null && snoozeThread === undefined) {
            setSnoozeThreadId(null);
        }
    }, [snoozeThread, snoozeThreadId, setSnoozeThreadId]);

    useEffect(() => {
        if (renameThreadId !== null && (renameThread === undefined || isThreadLocked(renameThread.lockedAt))) {
            setRenameThreadId(null);
        }
    }, [renameThread, renameThreadId, setRenameThreadId]);

    useEffect(() => {
        if (optionsMenuThreadId !== null && (optionsMenuThread === undefined || isThreadLocked(optionsMenuThread.lockedAt))) {
            setOptionsMenuThreadId(null);
        }
    }, [optionsMenuThread, optionsMenuThreadId, setOptionsMenuThreadId]);

    // The targets live in the store, which outlives the list: leaving the list clears them, so none reopens on return.
    useEffect(
        () => () => {
            setRenameThreadId(null);
            setOptionsMenuThreadId(null);
            setSnoozeThreadId(null);
        },
        [setRenameThreadId, setOptionsMenuThreadId, setSnoozeThreadId],
    );

    // Show loading state if threads are still loading
    // Every state below keeps the confirmation mounted, so an open confirm survives a switch between loading, empty and rows.
    if (!threadsData) {
        return (
            <>
                <div className="flex h-full items-center justify-center">
                    <div className="text-muted-foreground flex items-center gap-2">
                        <CircleNotchIcon className="h-4 w-4 animate-spin" />
                        <span className="text-sm">{t`Loading chats...`}</span>
                    </div>
                </div>
                {threadHandlers.confirmDialog}
            </>
        );
    }

    // Show empty state if no threads (check threadGroups to include temporary threads)
    // A section filter that hides every row is not an empty account: say what is empty, and keep the bar (in the dock) to change it.
    if (threadGroups.length === 0 && allThreadGroups.length > 0 && !searchQuery.trim()) {
        return (
            <>
                <div className="text-muted-foreground px-3 py-8 text-center text-sm">
                    <p>{t`No chats in this section`}</p>
                </div>
                {threadHandlers.confirmDialog}
            </>
        );
    }

    // Nor is a computer with no chats, or an account that only works on computers.
    if (threadGroups.length === 0 && !searchQuery.trim() && runnerFilter !== undefined) {
        if (isRunnerPending) {
            return (
                <>
                    <div className="text-muted-foreground flex items-center justify-center gap-2 px-3 py-8" role="status">
                        <CircleNotchIcon aria-hidden="true" className="h-4 w-4 animate-spin" />
                        <span className="text-sm">{t`Loading chats...`}</span>
                    </div>
                    {threadHandlers.confirmDialog}
                </>
            );
        }

        // "Cloud" looks only through the chats the sidebar has loaded: an older one may still run there.
        const emptyText = runnerFilter === CLOUD_RUNNER && threadsData?.isDone === false ? t`None of your latest chats run here` : t`No chats run here`;

        return (
            <>
                <div className="text-muted-foreground flex flex-col items-center gap-2 px-3 py-8 text-center text-sm">
                    <p>{emptyText}</p>
                    <Button onClick={() => useThreadListUIStore.getState().setSelectedRunner(undefined)} size="sm" variant="outline">
                        {t`Show all chats`}
                    </Button>
                </div>
                {threadHandlers.confirmDialog}
            </>
        );
    }

    if (threadGroups.length === 0 && !searchQuery.trim()) {
        return (
            <>
                <div className="flex h-full flex-col items-center justify-center gap-2 text-center">
                    <p className="text-muted-foreground">{t`No chats yet`}</p>
                    <p className="text-muted-foreground text-xs">{t`Start a new conversation to create your first chat`}</p>
                    <p className="text-muted-foreground mt-2 text-xs">{t`Press ? for keyboard shortcuts`}</p>
                </div>
                {threadHandlers.confirmDialog}
            </>
        );
    }

    // Show empty state for search results
    if (threadGroups.length === 0 && searchQuery.trim() && isSearchError) {
        return (
            <>
                <div className="text-muted-foreground px-3 py-8 text-center text-sm">
                    <p role="alert">{t`Search failed for "${searchQuery}". Try again.`}</p>
                    <p className="text-muted-foreground mt-2 text-xs">{t`Press ? for keyboard shortcuts`}</p>
                </div>
                {threadHandlers.confirmDialog}
            </>
        );
    }

    if (threadGroups.length === 0 && searchQuery.trim()) {
        const message = searchType === "threads" ? t`No chats found for` : t`No messages found for`;

        return (
            <>
                <div className="text-muted-foreground px-3 py-8 text-center text-sm">
                    {isSearchLoading ? (
                        <div className="flex items-center justify-center gap-2">
                            <CircleNotchIcon className="h-4 w-4 animate-spin" />
                            <span>{t`Searching...`}</span>
                        </div>
                    ) : (
                        <>
                            <p>{`${message} "${searchQuery}"`}</p>
                            <p className="mt-1 text-xs">
                                {searchType === "threads" ? t`Try searching in chat titles or summaries` : t`Try searching in message content`}
                            </p>
                        </>
                    )}
                    <p className="text-muted-foreground mt-2 text-xs">{t`Press ? for keyboard shortcuts`}</p>
                </div>
                {threadHandlers.confirmDialog}
            </>
        );
    }

    // Render thread groups with virtualization
    const renderThreadGroups = () => {
        // Determine if we should use virtual scrolling based on total items
        // Lower threshold (15 instead of 30) for better performance with medium-sized lists
        const shouldUseVirtualScrolling = virtualItems.length > 15;

        if (!shouldUseVirtualScrolling) {
            // Non-virtualized rendering for small lists
            // Separate project groups from other groups for sorting
            // Collections sit with them, in the order the groups are in: the keyboard and send-and-next follow that order.
            const topGroups = threadGroups.filter((g) => STATE_GROUPS.has(getGroupType(g)) || g.collection !== undefined);
            const projectGroups = threadGroups.filter((g) => g.projectId);
            const otherGroups = threadGroups.filter((g) => !g.projectId && !topGroups.includes(g));
            const projectGroupIds = projectGroups.map((g) => `project-group-${g.projectId}`);

            const renderPlainGroup = (group: ThreadGroup) => {
                const project = group.projectId ? projectsMap.get(group.projectId) : null;
                const isProjectGroup = getGroupType(group) === "project" && Boolean(group.projectId);

                const section = (
                    <ThreadGroupRenderer
                        expandedThreads={expandedThreads}
                        flattenedThreads={flattenedThreads}
                        getGroupThreadIds={getGroupThreadIds}
                        group={group}
                        handleCreateBranch={handleCreateBranch}
                        handleDeleteProject={handleDeleteProject}
                        handleDeleteThread={handleDeleteThread}
                        handleDownloadThread={handleDownloadThread}
                        handleEditProject={handleEditProject}
                        handleGroupToggle={handleGroupToggle}
                        handleMouseEnter={handleMouseEnter}
                        handlePinProject={handlePinProject}
                        handlePinThread={handlePinThread}
                        handleThreadToggle={handleThreadToggle}
                        handleUnpinThread={handleUnpinThread}
                        isSelectionMode={isSelectionMode}
                        loadingStates={loadingStates}
                        projectPinnedAt={project?.pinnedAt}
                        selectedThreadIds={selectedThreadIds}
                        toggleExpanded={toggleExpanded}
                        toggleGroupCollapsed={toggleGroupCollapsed}
                        updateThread={updateThread}
                    />
                );

                // Keyed by what names the section: a collection can be called "Today" or "Pinned".
                if (group.collection) {
                    return (
                        <CollectionDropTarget collectionId={group.collection.id} key={`collection:${group.collection.id}`} tint={tintOf(group)}>
                            {section}
                        </CollectionDropTarget>
                    );
                }

                return (
                    <ProjectGroupContainer isProjectGroup={isProjectGroup} key={group.title} projectId={group.projectId}>
                        {section}
                    </ProjectGroupContainer>
                );
            };

            return (
                <>
                    {/* Derived sections sit above everything, Snoozed sits with the others; none of them is a drop target, a collection is. */}
                    {topGroups.map((group) => renderPlainGroup(group))}
                    {projectGroups.length > 0 && (
                        <SortableContext items={projectGroupIds} strategy={verticalListSortingStrategy}>
                            {projectGroups.map((group) => {
                                const project = group.projectId ? projectsMap.get(group.projectId) : null;
                                const isProjectGroup = getGroupType(group) === "project" && Boolean(group.projectId);

                                return (
                                    <SortableProjectGroup key={group.projectId} projectId={group.projectId!}>
                                        {(dragListeners) => (
                                            <ProjectGroupContainer isProjectGroup={isProjectGroup} projectId={group.projectId}>
                                                <ThreadGroupRenderer
                                                    dragListeners={dragListeners}
                                                    expandedThreads={expandedThreads}
                                                    flattenedThreads={flattenedThreads}
                                                    getGroupThreadIds={getGroupThreadIds}
                                                    group={group}
                                                    handleCreateBranch={handleCreateBranch}
                                                    handleDeleteProject={handleDeleteProject}
                                                    handleDeleteThread={handleDeleteThread}
                                                    handleDownloadThread={handleDownloadThread}
                                                    handleEditProject={handleEditProject}
                                                    handleGroupToggle={handleGroupToggle}
                                                    handleMouseEnter={handleMouseEnter}
                                                    handlePinProject={handlePinProject}
                                                    handlePinThread={handlePinThread}
                                                    handleThreadToggle={handleThreadToggle}
                                                    handleUnpinThread={handleUnpinThread}
                                                    isReordering={loadingStates.reordering}
                                                    isSelectionMode={isSelectionMode}
                                                    loadingStates={loadingStates}
                                                    projectPinnedAt={project?.pinnedAt}
                                                    selectedThreadIds={selectedThreadIds}
                                                    toggleExpanded={toggleExpanded}
                                                    toggleGroupCollapsed={toggleGroupCollapsed}
                                                    updateThread={updateThread}
                                                />
                                            </ProjectGroupContainer>
                                        )}
                                    </SortableProjectGroup>
                                );
                            })}
                        </SortableContext>
                    )}

                    {otherGroups.map((group) => renderPlainGroup(group))}
                </>
            );
        }

        // Virtualized rendering for large lists
        // Extract to separate component to isolate useVirtualizer from React Compiler
        return (
            <VirtualizedThreadList
                expandedThreads={expandedThreads}
                flattenedThreads={flattenedThreads}
                getGroupThreadIds={getGroupThreadIds}
                handleCreateBranch={handleCreateBranch}
                handleDeleteProject={handleDeleteProject}
                handleDeleteThread={handleDeleteThread}
                handleDownloadThread={handleDownloadThread}
                handleEditProject={handleEditProject}
                handleGroupToggle={handleGroupToggle}
                handleMouseEnter={handleMouseEnter}
                handlePinProject={handlePinProject}
                handlePinThread={handlePinThread}
                handleThreadToggle={handleThreadToggle}
                handleUnpinThread={handleUnpinThread}
                isSelectionMode={isSelectionMode}
                loadingStates={loadingStates}
                projectsMap={projectsMap}
                selectedThreadIds={selectedThreadIds}
                toggleExpanded={toggleExpanded}
                toggleGroupCollapsed={toggleGroupCollapsed}
                updateThread={updateThread}
                virtualItems={virtualItems}
            />
        );
    };

    // Regular rendering with groups
    return (
        // The list root stays mounted while the list is, so it is the fallback focus target when a row unmounts during a rename.
        // Focused as the fallback when a rename's row has unmounted: its ring is the only focus cue there, so it stays visible.
        <PullRequestCountsProvider threadIds={visibleThreadIds}>
            <WaitingDetailsProvider enabled={waitingDetailsReady && hasWaitingThread}>
                <KeyboardSelectionProvider threadId={keyboardThreadId}>
                    <SearchQueryContext value={searchQuery}>
                        <ThreadRowHintsContext value={rowHints}>
                            <div
                                className="focus-visible:ring-ring/50 relative flex flex-col gap-2 rounded-md outline-none focus-visible:ring-2"
                                ref={listRootReference}
                                tabIndex={-1}
                            >
                                {isSelectionMode && (
                                    <SelectionToolbar
                                        isAllSelected={isAllSelected}
                                        onClearSelection={handleClearSelection}
                                        onDeleteSelected={handleBulkDelete}
                                        onDone={onExitSelectionMode}
                                        onSelectAll={handleSelectAll}
                                        onSelectByDate={handleSelectByDate}
                                        onUnpinSelected={handleBulkUnpin}
                                        pinnedCount={selectedPinnedIds.length}
                                        selectedCount={selectedThreadIds.size}
                                        selectedThreadIds={selectedIdList}
                                    />
                                )}
                                <DndContext collisionDetection={closestCorners} onDragEnd={handleDragEnd} sensors={sensors}>
                                    {renderThreadGroups()}
                                </DndContext>
                                {hasOpenedProjectForm && (
                                    <Suspense fallback={null}>
                                        <ProjectFormDialog
                                            editingProject={editingProject}
                                            onClose={() => setShowProjectFormDialog(false)}
                                            open={showProjectFormDialog}
                                        />
                                    </Suspense>
                                )}
                                <DeleteConfirmationDialog
                                    description={t`This will permanently delete the project and all associated chats. This action cannot be undone.`}
                                    isDeleting={isDeletingProject}
                                    itemName={projectToDelete?.name}
                                    onConfirm={handleConfirmDeleteProject}
                                    onOpenChange={(open) => {
                                        if (!open) {
                                            setProjectToDelete(null);
                                        }
                                    }}
                                    open={!!projectToDelete}
                                    title={t`Delete Project`}
                                />
                                {threadHandlers.confirmDialog}
                                <CollectionDialogs groups={collectionGroups} />
                                {snoozeThread && (
                                    <SnoozeUntilDialog
                                        key={snoozeThread.threadId}
                                        onOpenChange={(open) => {
                                            if (!open) {
                                                setSnoozeThreadId(null);
                                            }
                                        }}
                                        open
                                        previous={snoozeThread}
                                        restoreFocus={() => renameFocusTarget(listRootReference.current, snoozeThread.threadId)}
                                        threadId={snoozeThread.threadId}
                                    />
                                )}
                                {renameThread && !isThreadLocked(renameThread.lockedAt) && (
                                    <RenameThreadDialog
                                        onOpenChange={(open) => {
                                            if (!open) {
                                                setRenameThreadId(null);
                                            }
                                        }}
                                        open
                                        restoreFocus={() => renameFocusTarget(listRootReference.current, renameThread.threadId)}
                                        storedTitle={renameThread.storedTitle ?? renameThread.title}
                                        threadId={renameThread.threadId}
                                    />
                                )}
                            </div>
                        </ThreadRowHintsContext>
                    </SearchQueryContext>
                </KeyboardSelectionProvider>
            </WaitingDetailsProvider>
        </PullRequestCountsProvider>
    );
};

export default memo(HierarchicalThreadList);
