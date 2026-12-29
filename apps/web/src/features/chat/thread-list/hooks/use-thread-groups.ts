import { useLingui } from "@lingui/react/macro";
import { isChildRunThread } from "@neore/backend/chat/typed-chat-kind";
import { isIdleThread, settleDaysOf } from "@neore/client-runtime";
import { skipToken, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";

import { useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { THREAD_LIST_PAGINATION_OPTS } from "@/features/chat/core/constants/query-options";
import { titleOnScreen, useTitleSaveRevision } from "@/features/chat/core/lib/thread-title-saves";
import { useOptimisticDeletions, useOptimisticPins, useOptimisticStatuses } from "@/features/chat/core/stores/thread-store-hooks";
import { matchesThreadFilters, pruneSelectedTagIds, resolveThreadTags } from "@/features/chat/tags/thread-tag-logic";
import { useProjectList } from "@/features/projects/hooks/use-projects";
import { useCRPC, useLunoraAuth } from "@/lib/lunora/crpc";

import { useDateBoundaries } from "../contexts/date-boundaries-context";
import { buildCollectionGroups } from "../lib/collection-state";
import { nextSettle, nextSnoozeWake, partitionDerivedSections } from "../lib/derived-sections";
import { lastActivityAt } from "../lib/elapsed";
import { fitsInRecent } from "../lib/recent-group";
import { matchesRunner } from "../lib/runner-filter";
import { ancestorsOf } from "../lib/section-filter";
import type { NodesById } from "../lib/share-unchanged-nodes";
import { shareUnchangedNodes } from "../lib/share-unchanged-nodes";
import { indexRelationships, nodeBranchType } from "../lib/thread-relationships";
import { selectSelectedTagIds, useThreadListUIStore } from "../stores/thread-list-ui-store";
import type { BranchNode, GroupType, MinimalThreadRelationship, ThreadGroup } from "../types";
import { collectionCollapseKey, isLinkedHit } from "../utilities";
import { useResumableThreadIds } from "./use-resumable-thread-ids";
import { useReviewContext } from "./use-review-context";
import { useRunnerFilter } from "./use-runner-filter";
import { usePersistThreadList, useThreadListPlaceholder } from "./use-thread-list-cache";

/**
 * Sorts threads by custom order, then by `recency` (newest first; the creation time unless the group says otherwise).
 * Used for sorting threads within groups (no search relevance).
 */
const sortThreadsInGroup = (threads: BranchNode[], recency: (thread: BranchNode) => number = (thread) => thread.createdAt): BranchNode[] => {
    if (threads.length <= 1) {
        return threads;
    }

    return threads.toSorted((a, b) => {
        // Custom order priority
        const aOrder = a.order;
        const bOrder = b.order;

        if (aOrder !== undefined && bOrder !== undefined) {
            return aOrder - bOrder;
        }

        if (aOrder !== undefined) {
            return -1;
        }

        if (bOrder !== undefined) {
            return 1;
        }

        // Then by recency (newest first)
        return recency(b) - recency(a);
    });
};

/** The date sections hold chats by their last activity, and list them the same way. */
const DATE_GROUPS: ReadonlySet<GroupType> = new Set(["last7days", "lastMonth", "older", "today"]);

/** The nodes of one build, shared with the build before it, and the build they came from. */
interface SharedNodes {
    built: BranchNode[][];
    byId: NodesById;
    lists: BranchNode[][];
}

const NO_NODES: NodesById = new Map();

/** The same nodes, in the same order, in every list. */
const sameNodeLists = (left: ReadonlyArray<ReadonlyArray<BranchNode>>, right: ReadonlyArray<ReadonlyArray<BranchNode>>): boolean =>
    left.length === right.length &&
    left.every((list, index) => {
        const other = right[index];

        return other !== undefined && list.length === other.length && list.every((node, position) => node === other[position]);
    });

/** The longest delay setTimeout accepts; a snooze further out simply re-arms when this one fires. */
const MAX_TIMEOUT_MS = 2_147_483_647;

const useThreadGroups = (
    collapsedGroups: Set<GroupType>,
    collapsedProjects: Set<string>,
    searchQuery: string,
    searchType: "threads" | "messages",
    selectedCategory: string | undefined,
    threadRelationships: MinimalThreadRelationship[],
    threadSearchResults: any,
    messageSearchResults: any,
    /** The chat open now: its reply is read as it arrives, so it never makes a collection read as unread. */
    openThreadId?: string,
) => {
    const crpc = useCRPC();
    const { isAuthenticated, isLoading } = useLunoraAuth();

    // Only run queries when authenticated and not loading
    const isAuthReady = isAuthenticated && !isLoading;

    // Always use composite query (category filtering is done client-side)
    const useCompositeQuery = isAuthReady;

    // Composite query for thread list data (threads + temporary + pinned + orders)
    // This replaces 4 separate queries with 1 query that fetches all in parallel server-side
    // The stored copy paints the sidebar until the first answer; it is a placeholder, so it never enters the query cache.
    const storedThreadList = useThreadListPlaceholder();
    const { data: compositeData, isPlaceholderData } = useQuery({
        ...crpc.chat.composite.getThreadListData.queryOptions(useCompositeQuery ? { paginationOpts: THREAD_LIST_PAGINATION_OPTS } : skipToken),
        // The stored rows carry only the sidebar's fields, so they do not satisfy the full result type.
        placeholderData: storedThreadList as never,
    });

    usePersistThreadList(compositeData, isPlaceholderData);

    // The chats something will write to again; undefined until known, and then no chat is idle.
    const resumableIds = useResumableThreadIds(useCompositeQuery);

    // Off until the setting is read, so no chat moves on a guess.
    const { data: userSettings } = useUserSettings();
    const settleDays = settleDaysOf(userSettings?.settleIdleChatsAfterDays);

    // Derive data from composite query
    const threadsData = compositeData?.threads;
    const temporaryThreads = compositeData?.temporaryThreads;
    const pinnedThreads = compositeData?.pinnedThreads;
    const threadOrders = compositeData?.threadOrders;
    // The stored copy of an older build has neither: read as no collections, so its chats stay where they were.
    const collectedThreads = compositeData?.collectedThreads;
    const collectionRows = compositeData?.threadCollections;
    // The chats on a computer: when one starts or stops running there, the filter's own read is asked again.
    const hostThreadKey = (threadsData?.page ?? [])
        .filter((thread: any) => thread.runner === "host")
        .map((thread: any) => thread._id)
        .join(",");
    const { filter: runnerFilter, isPending: isRunnerPending, threadIds: computerThreadIds, threads: computerThreads } = useRunnerFilter(hostThreadKey);
    // Use relationships from composite query when available, fall back to prop
    const effectiveRelationships = compositeData?.relationships ?? threadRelationships;

    // Tag filter, with ids of since-deleted tags ignored so they cannot hide everything.
    const rawSelectedTagIds = useThreadListUIStore(selectSelectedTagIds);
    // Re-derives the rows on every save that begins or settles: their titles come from the save coordinator.
    const titleRevision = useTitleSaveRevision();
    const selectedTagIds = useMemo(() => pruneSelectedTagIds(rawSelectedTagIds, compositeData?.tags), [rawSelectedTagIds, compositeData?.tags]);

    const { isAnswered: projectsAnswered, projects } = useProjectList();
    const { t } = useLingui();

    // The project list has no stored copy, so until it answers (not merely while it is empty or failed) the stored project chats wait in one stable group rather than landing in a date group and jumping.
    const holdProjectThreads = isPlaceholderData && !projectsAnswered;

    // Get optimistic state for instant UI updates
    const optimisticPins = useOptimisticPins();
    const optimisticStatuses = useOptimisticStatuses();
    const optimisticDeletions = useOptimisticDeletions();

    // Get date boundaries from context (updates at midnight)
    const dateBoundaries = useDateBoundaries();

    // Snoozes end on their own (the timer below re-arms per wake); idle rows read the same clock.
    const [now, setNow] = useState(() => Date.now());
    // The last build's nodes, shared with the one before (see the sharing step below).
    const [sharedNodes, setSharedNodes] = useState<SharedNodes | null>(null);
    // Whether the date sections' chats last fit in "Recent": null before any list, which then decides by the count alone.
    const [recentFits, setRecentFits] = useState<boolean | null>(null);

    // --- Stage 1: Build lookup maps (only recomputes when raw data changes) ---
    const lookupMaps = useMemo(() => {
        // Determine which threads to use based on search type
        const isSearching = searchQuery.trim().length > 0;
        let threadsToUse;

        if (isSearching && searchType === "threads") {
            threadsToUse = threadSearchResults?.page;
        } else if (isSearching && searchType === "messages") {
            threadsToUse = messageSearchResults?.page;
        } else {
            threadsToUse = threadsData?.page;

            // A collected chat can sit past the page: it comes with the list on its own, and the page's own copy of one is not doubled.
            if (threadsToUse && collectedThreads && collectedThreads.length > 0) {
                const onPage = new Set<string>(threadsToUse.map((thread: any) => thread._id));
                const past = collectedThreads.filter((thread: any) => !onPage.has(thread._id));

                threadsToUse = past.length > 0 ? [...threadsToUse, ...past] : threadsToUse;
            }

            // The chosen computer's chats, the ones past the page with them. The page's own copy is the live one.
            if (threadsToUse && computerThreads.length > 0) {
                const listed = new Set<string>(threadsToUse.map((thread: any) => thread._id));

                threadsToUse = [...threadsToUse, ...(computerThreads as any[]).filter((thread) => !listed.has(thread._id))];
            }
        }

        if (!threadsToUse) {
            return null;
        }

        // Create maps for quick lookups
        const temporaryThreadsPage = temporaryThreads?.page || [];
        const allThreadsForMap = threadsToUse.length + temporaryThreadsPage.length > 0 ? [...threadsToUse, ...temporaryThreadsPage] : threadsToUse;

        const threadMap = new Map<string, any>(allThreadsForMap.map((thread: any) => [thread._id, thread]));

        const relationships = effectiveRelationships || [];
        const { childrenMap, relationshipMap } = indexRelationships(relationships);

        // pinnedThreads returns ThreadDoc objects with _id field, not threadId
        const pinnedThreadsArray = pinnedThreads || [];
        const pinnedThreadsSet = new Set<string>(pinnedThreadsArray.map((pin: any) => pin._id));

        // Thread docs carry `_id`, not `threadId`.
        const threadOrdersArray = threadOrders || [];
        const threadOrderMap = new Map<string, number>(threadOrdersArray.map((order: any) => [order._id, order.order]));

        // A search hit linked to the pull request or issue the query names is a row of its own, even a branch or side chat
        // whose parent the search did not find; it is not listed again under a parent that it did.
        const linkedRootIds = new Set<string>(isSearching ? threadsToUse.filter((thread: any) => isLinkedHit(thread)).map((thread: any) => thread._id) : []);

        // Find root threads (threads without parent relationships; a side chat is a child, so it is never one)
        // A chat handed to the chosen computer goes on under the one it came from: with that one past the page, it is a row of its own.
        const handedOverIds = new Set<string>(
            computerThreads
                .map((thread) => String(thread._id))
                .filter((threadId) => {
                    const relationship = relationshipMap.get(threadId);

                    return relationship?.branchType === "continuation" && !threadMap.has(relationship.parentThreadId ?? "");
                }),
        );
        const rootThreads = threadsToUse.filter(
            (thread: any) => !relationshipMap.has(thread._id) || linkedRootIds.has(thread._id) || handedOverIds.has(thread._id),
        );

        // Build temporary root threads
        const temporaryRootThreads = temporaryThreadsPage.filter((thread: any) => !relationshipMap.has(thread._id));

        return {
            childrenMap,
            // The linked hits shown as rows that are branches or side chats: not roots for root-only controls (snooze, idle).
            linkedChildIds: new Set<string>([...linkedRootIds].filter((threadId) => relationshipMap.has(threadId))),
            linkedRootIds,
            pinnedThreadsSet,
            relationshipMap,
            rootThreads,
            temporaryRootThreads,
            threadMap,
            threadOrderMap,
        };
    }, [
        threadsData?.page,
        temporaryThreads?.page,
        collectedThreads,
        computerThreads,
        threadSearchResults?.page,
        messageSearchResults?.page,
        effectiveRelationships,
        pinnedThreads,
        threadOrders,
        searchQuery,
        searchType,
    ]);

    // --- Stage 2: Build thread hierarchy trees (only recomputes when maps or optimistic state changes) ---
    const builtNodes = useMemo(() => {
        if (!lookupMaps) {
            return null;
        }

        const { childrenMap, linkedChildIds, linkedRootIds, pinnedThreadsSet, rootThreads, temporaryRootThreads, threadMap, threadOrderMap } = lookupMaps;
        const userTags = compositeData?.tags;
        // Absent from the stored placeholder copy and from search results: those rows simply show no people.
        const participantsById = new Map((compositeData?.participants ?? []).map((entry) => [entry.threadId, entry]));

        const buildHierarchy = (threadId: string, depth: number = 0): BranchNode | null => {
            // Skip optimistically deleted threads (instant UI removal)
            if (optimisticDeletions.has(threadId)) {
                return null;
            }

            const thread = threadMap.get(threadId);

            if (!thread) {
                return null;
            }

            // Find direct children using pre-built map
            const childRelationships = childrenMap.get(threadId) || [];
            const children = childRelationships
                .filter((rel: MinimalThreadRelationship) => !linkedRootIds.has(rel.threadId))
                .map((rel: MinimalThreadRelationship) => {
                    const child = buildHierarchy(rel.threadId, depth + 1);

                    return child === null ? null : { ...child, branchType: nodeBranchType(rel) };
                })
                .filter((node): node is BranchNode => node !== null);

            // Apply optimistic state overrides (instant UI updates)
            // The title the header shows too (`titleOnScreen`): the save coordinator, which the metadata store is written with.
            const screenTitle = titleOnScreen(thread._id, thread.title);
            const optimisticPin = optimisticPins.get(threadId);
            const optimisticStatus = optimisticStatuses.get(threadId);
            const status = optimisticStatus === undefined ? thread.status || "active" : optimisticStatus;
            const scheduled = resumableIds === undefined ? undefined : resumableIds.has(threadId);

            return {
                activeAgent: thread.activeAgent,
                autoModel: thread.autoModel,
                awaitingInput: thread.awaitingInput,
                branchPoint: 0,
                branchType: "branch",
                category: thread.category,
                collectionId: thread.collectionId,
                ...(isChildRunThread(thread) && { isChildRun: true }),
                isIdle: isIdleThread(
                    {
                        awaitingInput: thread.awaitingInput,
                        inputNeededUntil: thread.inputNeededUntil,
                        lastReplyAt: thread.lastReplyAt,
                        lastUserMessageAt: thread.lastUserMessageAt,
                        scheduled,
                        snoozedUntil: thread.snoozedUntil,
                        status,
                    },
                    now,
                ),
                lockedAt: thread.lockedAt,
                children,
                createdAt: thread.createdAt ?? thread._creationTime,
                depth,
                expiresAt: thread.expiresAt,
                hostAgentKey: thread.hostAgentKey,
                hostAgentLabel: thread.hostAgentLabel,
                hostDeviceId: thread.hostDeviceId,
                inputNeededUntil: thread.inputNeededUntil,
                isPinned: optimisticPin === undefined ? pinnedThreadsSet.has(threadId) : optimisticPin,
                lastReplyAt: thread.lastReplyAt,
                lastUserMessageAt: thread.lastUserMessageAt,
                lastViewedAt: thread.lastViewedAt,
                ...(linkedChildIds.has(threadId) && { linkedChild: true }),
                linkedIssue: thread.linkedIssue,
                linkedPullRequest: thread.linkedPullRequest,
                model: thread.model,
                order: threadOrderMap.get(threadId),
                participants: participantsById.get(threadId),
                projectId: thread.projectId,
                pullRequestEventAt: thread.pullRequestEventAt,
                relevantMessages: thread.relevantMessages,
                runner: thread.runner,
                scheduled,
                snoozedUntil: thread.snoozedUntil,
                snoozePullRequestSince: thread.snoozePullRequestSince,
                snoozeWake: thread.snoozeWake,
                source: thread.source,
                statelessMode: thread.statelessMode,
                status,
                storedTitle: screenTitle ?? "",
                tagIds: thread.tagIds,
                tags: resolveThreadTags(thread.tagIds, userTags),
                threadId: thread._id,
                title: screenTitle || t`New Chat`,
                updatedAt: thread.updatedAt,
            };
        };

        const threads = rootThreads.map((thread: any) => buildHierarchy(thread._id)).filter((node: BranchNode | null): node is BranchNode => node !== null);

        // Build temporary threads hierarchy separately
        const temporaryNodes: BranchNode[] = temporaryRootThreads
            .map((thread: any) => buildHierarchy(thread._id))
            .filter((node: BranchNode | null): node is BranchNode => node !== null && node.expiresAt !== undefined);

        return [threads, temporaryNodes];
    }, [
        lookupMaps,
        optimisticPins,
        optimisticStatuses,
        optimisticDeletions,
        compositeData?.tags,
        compositeData?.participants,
        resumableIds,
        titleRevision,
        now,
        t,
    ]);

    // --- Sharing: an unchanged thread gets the node it had, so only the rows whose thread changed re-render ---
    // Kept in state and adjusted during render, not in a ref: an update made during a render is thrown away with that render, so the
    // nodes compared against are always those of the last render React kept, and the hook stays compiled. The deep compare runs once
    // per build: renders that bring no new build reuse it, and so does React's immediate retry after the update below, which finds
    // the state already holding this build's nodes.
    const sharedBuild = useMemo(() => {
        if (builtNodes === null) {
            return null;
        }

        if (sharedNodes?.built === builtNodes) {
            return sharedNodes;
        }

        const shared = shareUnchangedNodes(sharedNodes?.byId ?? NO_NODES, builtNodes);

        return { built: builtNodes, byId: shared.byId, lists: shared.lists };
    }, [builtNodes, sharedNodes]);
    let currentShared = sharedNodes;

    // A build that changed no node keeps the state it has: no update, so a rebuild can never loop through this.
    if (sharedBuild !== null && sharedBuild !== currentShared && (!currentShared || !sameNodeLists(currentShared.lists, sharedBuild.lists))) {
        currentShared = sharedBuild;
        setSharedNodes(sharedBuild);
    }

    const sharedLists = builtNodes === null ? null : (currentShared?.lists ?? null);

    const knownCollectionIds = useMemo(() => new Set<string>((collectionRows ?? []).map((row: { _id: string }) => row._id)), [collectionRows]);

    const hierarchyData = useMemo(() => {
        if (!sharedLists) {
            return null;
        }

        const [allThreadsList = [], temporaryThreadsList = []] = sharedLists;

        // Single pass: separate threads by type (more efficient than multiple filters)
        // Apply category + tag filters if selected
        const filters = { category: selectedCategory, tagIds: selectedTagIds };
        const runner = { filter: runnerFilter, threadIds: computerThreadIds };
        const isShown = (thread: BranchNode): boolean => matchesThreadFilters(thread, filters) && matchesRunner(thread, runner);
        const statelessThreads: BranchNode[] = [];
        const regularThreads: BranchNode[] = [];

        for (const thread of allThreadsList) {
            if (thread.expiresAt !== undefined) {
                continue;
            }

            // Skip threads that don't match the selected category, tags or computer. A chat in a collection stays: the collection shows all
            // its chats, so what "Archive all" and "Snooze all" act on is what the section lists.
            const isMember = thread.collectionId !== undefined && knownCollectionIds.has(thread.collectionId);

            if (!isMember && !isShown(thread)) {
                continue;
            }

            if (thread.statelessMode === true) {
                statelessThreads.push(thread);
            } else {
                regularThreads.push(thread);
            }
        }

        // Also filter temporary threads
        const filteredTemporaryThreadsList =
            selectedCategory || selectedTagIds.length > 0 || runnerFilter !== undefined
                ? temporaryThreadsList.filter((candidate) => isShown(candidate))
                : temporaryThreadsList;

        return {
            allThreadsList,
            regularThreads,
            statelessThreads,
            temporaryThreadsList: filteredTemporaryThreadsList,
        };
    }, [sharedLists, selectedCategory, selectedTagIds, runnerFilter, computerThreadIds, knownCollectionIds]);

    // --- Stage 3: Sort callback for search results (stable reference) ---
    const sortThreadsByPriority = useCallback(
        (a: BranchNode, b: BranchNode): number => {
            // A thread linked to the pull request or issue the query names comes first, and those keep the order the search gave
            // them: pull request matches, then issue matches, newest link first (`searchThreads`). The sort is stable.
            if (isLinkedHit(a) || isLinkedHit(b)) {
                if (isLinkedHit(a) && isLinkedHit(b)) {
                    return 0;
                }

                return isLinkedHit(a) ? -1 : 1;
            }

            // The person's own chats before the ones their sub-agents ran in, as the search gave them.
            if (a.isChildRun !== b.isChildRun) {
                return a.isChildRun ? 1 : -1;
            }

            // Message search relevance (only for message search)
            if (searchType === "messages" && messageSearchResults?.page) {
                const aRelevance = a.relevantMessages?.length || 0;
                const bRelevance = b.relevantMessages?.length || 0;

                if (aRelevance !== bRelevance) {
                    return bRelevance - aRelevance; // More relevant first
                }
            }

            // Pinned threads first
            if (a.isPinned !== b.isPinned) {
                return a.isPinned ? -1 : 1;
            }

            // Custom order (if both have order, sort by order; if only one has order, it comes first)
            const aOrder = a.order;
            const bOrder = b.order;

            if (aOrder !== undefined && bOrder !== undefined) {
                return aOrder - bOrder;
            }

            if (aOrder !== undefined) {
                return -1;
            }

            if (bOrder !== undefined) {
                return 1;
            }

            // Finally, sort by creation time (newest first)
            return b.createdAt - a.createdAt;
        },
        [searchType, messageSearchResults?.page],
    );

    // --- Stage 4: Group threads by project using Map (O(n)) ---
    const threadsByProject = useMemo(() => {
        if (!hierarchyData || searchQuery.trim()) {
            return null;
        }

        const { regularThreads } = hierarchyData;
        // A collected chat is cut out here, before every other section: it shows once, inside its collection. One whose collection
        // is not known (not loaded, or deleted since) stays where it would be.
        const collected = new Map<string, BranchNode[]>();
        const projectsMap = new Map<string, any>((projects || []).map((p: any) => [p._id, p]));
        const map = new Map<string, BranchNode[]>();
        const threadsWithoutProject: BranchNode[] = [];
        const heldProjectThreads: BranchNode[] = [];

        for (const thread of regularThreads) {
            if (thread.collectionId !== undefined && knownCollectionIds.has(thread.collectionId)) {
                const members = collected.get(thread.collectionId);

                if (members) {
                    members.push(thread);
                } else {
                    collected.set(thread.collectionId, [thread]);
                }
            } else if (thread.projectId && holdProjectThreads) {
                heldProjectThreads.push(thread);
            } else if (thread.projectId && projectsMap.has(thread.projectId)) {
                const existing = map.get(thread.projectId);

                if (existing) {
                    existing.push(thread);
                } else {
                    map.set(thread.projectId, [thread]);
                }
            } else {
                threadsWithoutProject.push(thread);
            }
        }

        return { collected, heldProjectThreads, map, threadsWithoutProject };
    }, [hierarchyData, holdProjectThreads, knownCollectionIds, projects, searchQuery]);

    // Only a collected chat's own reply matters to a collection's status, so the groups are not rebuilt when any other chat opens.
    const openMemberId = useMemo(() => {
        if (openThreadId === undefined || !threadsByProject) {
            return undefined;
        }

        for (const members of threadsByProject.collected.values()) {
            if (members.some((member) => ancestorsOf(member, openThreadId) !== undefined)) {
                return openThreadId;
            }
        }

        return undefined;
    }, [openThreadId, threadsByProject]);

    const review = useReviewContext(hierarchyData?.regularThreads, openThreadId, { isPlaceholderData, recentSince: dateBoundaries.sevenDaysAgo });

    // Snoozes end, and idle chats settle, on their own: one timer to whichever comes next, none while neither is due. Every root
    // counts, since an idle marker reads the clock too, and stateless and temporary roots sit outside the regular list.
    const nextWake = useMemo(() => {
        if (!hierarchyData) {
            return undefined;
        }

        const snooze = nextSnoozeWake([...hierarchyData.allThreadsList, ...hierarchyData.temporaryThreadsList], now);
        const settle = nextSettle(hierarchyData.regularThreads, now, settleDays);

        return snooze === undefined || settle === undefined ? (snooze ?? settle) : Math.min(snooze, settle);
    }, [hierarchyData, now, settleDays]);

    useEffect(() => {
        const delay = nextWake === undefined ? 0 : Math.min(Math.max(nextWake - Date.now(), 0) + 25, MAX_TIMEOUT_MS);
        const timer = nextWake === undefined ? undefined : setTimeout(() => setNow(Date.now()), delay);

        return () => clearTimeout(timer);
    }, [nextWake, now]);

    // Memoize search results separately - this is a common hot path
    const searchResultsGroup = useMemo(() => {
        if (!searchQuery.trim() || !hierarchyData) {
            return null;
        }

        const { allThreadsList } = hierarchyData;
        const sortedThreads = allThreadsList.toSorted(sortThreadsByPriority);

        return [
            {
                groupType: "older" as GroupType,
                isCollapsed: false,
                threads: sortedThreads,
                title: t`Search Results (${sortedThreads.length})`,
            },
        ] as ThreadGroup[];
    }, [hierarchyData, searchQuery, sortThreadsByPriority, t]);

    // --- Stage 5: Build final thread groups (grouping + collapse state) ---
    // `fits` is whether the date sections' chats are few enough for "Recent" (see `fitsInRecent`); undefined where there are no date sections.
    const grouping = useMemo((): { fits?: boolean; groups: ThreadGroup[] } => {
        // Early return for search results
        if (searchResultsGroup) {
            return { groups: searchResultsGroup };
        }

        if (!hierarchyData) {
            return { groups: [] };
        }

        if (!threadsByProject) {
            return { groups: [] };
        }

        const { statelessThreads, temporaryThreadsList } = hierarchyData;
        const { collected, heldProjectThreads, threadsWithoutProject } = threadsByProject;

        // Group threads by time periods using context date boundaries
        const { sevenDaysAgo, thirtyDaysAgo, today: todayTimestamp } = dateBoundaries;

        // Pre-allocate arrays for grouping
        const pinnedThreadsList: BranchNode[] = [];
        const statelessThreadsList: BranchNode[] = [];
        const todayThreads: BranchNode[] = [];
        const last7DaysThreads: BranchNode[] = [];
        const lastMonthThreads: BranchNode[] = [];
        const olderThreads: BranchNode[] = [];
        const archivedThreads: BranchNode[] = [];

        // Temporary chats keep their own group; an archived one goes to the archive like any other.
        const activeTemporaryThreads: BranchNode[] = [];

        for (const thread of temporaryThreadsList) {
            if (thread.status === "archived") {
                archivedThreads.push(thread);
            } else {
                activeTemporaryThreads.push(thread);
            }
        }

        // Group stateless threads separately (excluding archived)
        for (const thread of statelessThreads) {
            if (thread.status === "archived") {
                archivedThreads.push(thread);
            } else {
                statelessThreadsList.push(thread);
            }
        }

        // Needs you / To review / Working / Settled / Snoozed are derived over every active regular chat, project chats included, and take them out of the
        // groups below. The stored placeholder copy yields none of them (`useReviewContext`), so its held project chats stay where they are.
        const projectRoots = [...threadsByProject.map.values()].flat();
        const activeRoots = [...threadsWithoutProject, ...projectRoots].filter((thread) => thread.status !== "archived");
        const derived = partitionDerivedSections(activeRoots, now, review, settleDays);
        const derivedThreads = [...derived.needsYou, ...derived.toReview, ...derived.working, ...derived.settled, ...derived.snoozed];
        const derivedIds = new Set(derivedThreads.map((thread) => thread.threadId));

        // Single pass grouping for regular threads without projects
        for (const thread of threadsWithoutProject) {
            if (derivedIds.has(thread.threadId)) {
                continue;
            }

            // The date sections follow the time the row shows: the last activity, not the creation.
            const activeAt = lastActivityAt(thread);

            if (thread.status === "archived") {
                archivedThreads.push(thread);
            } else if (thread.isPinned) {
                pinnedThreadsList.push(thread);
            } else if (activeAt >= todayTimestamp) {
                todayThreads.push(thread);
            } else if (activeAt >= sevenDaysAgo) {
                last7DaysThreads.push(thread);
            } else if (activeAt >= thirtyDaysAgo) {
                lastMonthThreads.push(thread);
            } else {
                olderThreads.push(thread);
            }
        }

        const groups: ThreadGroup[] = [];

        // A collection's archived members sit in Archived (they stay filed, so unarchiving puts them back); the rest stay inside it.
        const { archived: archivedMembers, groups: collectionGroups } = buildCollectionGroups(collectionRows ?? [], collected, {
            isCollapsed: (collectionId) => collapsedProjects.has(collectionCollapseKey(collectionId)),
            now,
            openThreadId: openMemberId,
            showStatus: !isPlaceholderData,
        });

        archivedThreads.push(...archivedMembers);

        const derivedGroup = (groupType: GroupType, threads: BranchNode[], title: string, isCollapsed: boolean): ThreadGroup[] =>
            threads.length > 0 ? [{ ...(groupType === "toReview" && { canDragOut: true }), groupType, isCollapsed, isPlaceholder: true, threads, title }] : [];

        groups.push(
            ...derivedGroup("needsYou", derived.needsYou, t`Needs you`, collapsedGroups.has("needsYou")),
            ...derivedGroup("toReview", derived.toReview, t`To review`, collapsedGroups.has("toReview")),
            ...derivedGroup("working", derived.working, t`Working`, collapsedGroups.has("working")),
            ...collectionGroups,
        );

        // Add project groups first (before time-based groups)
        // Include all projects, even if they have no threads
        // Sort projects by order (if set), then by pinnedAt, then by createdAt
        const sortedProjects = projects.toSorted((a: any, b: any) => {
            // First, sort by order if both have it
            if (a.order !== undefined && b.order !== undefined) {
                return a.order - b.order;
            }

            if (a.order !== undefined) {
                return -1;
            }

            if (b.order !== undefined) {
                return 1;
            }

            // Then by pinnedAt (pinned first)
            if (a.pinnedAt !== undefined && b.pinnedAt !== undefined) {
                return b.pinnedAt - a.pinnedAt;
            }

            if (a.pinnedAt !== undefined) {
                return -1;
            }

            if (b.pinnedAt !== undefined) {
                return 1;
            }

            // Finally by creation time (newest first)
            return b.createdAt - a.createdAt;
        });

        // Project chats from the stored copy, until the project list answers and they regroup under their projects.
        // Archived ones go to the archived list, as they would from a project group.
        const activeHeldProjectThreads: BranchNode[] = [];

        for (const thread of heldProjectThreads) {
            if (thread.status === "archived") {
                archivedThreads.push(thread);
            } else {
                activeHeldProjectThreads.push(thread);
            }
        }

        if (activeHeldProjectThreads.length > 0) {
            groups.push({
                groupType: "project" as GroupType,
                isCollapsed: collapsedGroups.has("project"),
                isPlaceholder: true,
                threads: sortThreadsInGroup(activeHeldProjectThreads),
                title: t`Projects`,
            });
        }

        for (const project of sortedProjects) {
            const projectId = project._id;
            const projectThreads = threadsByProject.map.get(projectId) || [];

            // Archived project chats go to the archived list, as the held copies above do; the derived sections took theirs already.
            const activeProjectThreads: BranchNode[] = [];

            for (const candidate of projectThreads) {
                if (candidate.status === "archived") {
                    archivedThreads.push(candidate);
                } else if (!derivedIds.has(candidate.threadId)) {
                    activeProjectThreads.push(candidate);
                }
            }

            const isEmptiedBySections = activeProjectThreads.length === 0 && projectThreads.some((candidate) => derivedIds.has(candidate.threadId));
            // Check if this specific project group is collapsed
            const isCollapsed = collapsedProjects.has(projectId);

            groups.push({
                groupType: "project" as GroupType,
                ...(isEmptiedBySections && { isEmptiedBySections }),
                isCollapsed,
                projectColor: project.color,
                projectIcon: project.icon,
                projectId,
                threads: sortThreadsInGroup(activeProjectThreads),
                title: project.title,
            });
        }

        // Build groups array efficiently from configured group types
        const groupConfigs: {
            groupType: GroupType;
            threads: BranchNode[];
            title: string;
        }[] = [
            { groupType: "temporary", threads: activeTemporaryThreads, title: t`Temporary` },
            { groupType: "pinned", threads: pinnedThreadsList, title: t`Pinned` },
            { groupType: "stateless", threads: statelessThreadsList, title: t`Stateless` },
            { groupType: "today", threads: todayThreads, title: t`Today` },
            { groupType: "last7days", threads: last7DaysThreads, title: t`Last 7 days` },
            { groupType: "lastMonth", threads: lastMonthThreads, title: t`Last month` },
            { groupType: "older", threads: olderThreads, title: t`Older` },
            { groupType: "archived", threads: archivedThreads, title: t`Archived` },
        ];

        // A short ordinary list is one "Recent" section in the place of the date sections: its own collapsed flag, so a date section
        // folded earlier neither hides its chats here nor loses its state, and its blocks are the sections it stands for.
        const dateBlocks = groupConfigs.filter((config) => DATE_GROUPS.has(config.groupType) && config.threads.length > 0);
        const dateCount = dateBlocks.reduce((total, config) => total + config.threads.length, 0);
        const fitsRecent = fitsInRecent(dateCount, recentFits);
        const isRecentMerged = fitsRecent && dateBlocks.length > 1;
        let recentPushed = false;

        for (const config of groupConfigs) {
            // Settled and Snoozed sit just above Archived. Their stored flag means "expanded", so a stored list that never heard of them opens them shut.
            if (config.groupType === "archived") {
                groups.push(
                    ...derivedGroup("settled", derived.settled, t`Settled`, !collapsedGroups.has("settled")),
                    ...derivedGroup("snoozed", derived.snoozed, t`Snoozed`, !collapsedGroups.has("snoozed")),
                );
            }

            if (isRecentMerged && DATE_GROUPS.has(config.groupType)) {
                if (!recentPushed) {
                    const orderBlocks = dateBlocks.map((block) => sortThreadsInGroup(block.threads, lastActivityAt));

                    recentPushed = true;
                    groups.push({
                        groupType: "recent",
                        isCollapsed: collapsedGroups.has("recent"),
                        orderBlocks,
                        threads: orderBlocks.flat(),
                        title: t({ context: "section of the chat list", message: "Recent" }),
                    });
                }

                continue;
            }

            if (config.threads.length > 0) {
                groups.push({
                    groupType: config.groupType,
                    isCollapsed: collapsedGroups.has(config.groupType),
                    threads: DATE_GROUPS.has(config.groupType) ? sortThreadsInGroup(config.threads, lastActivityAt) : sortThreadsInGroup(config.threads),
                    title: config.title,
                });
            }
        }

        return { fits: fitsRecent, groups };
    }, [
        searchResultsGroup,
        hierarchyData,
        threadsByProject,
        projects,
        collapsedGroups,
        collapsedProjects,
        collectionRows,
        dateBoundaries,
        isPlaceholderData,
        now,
        openMemberId,
        recentFits,
        review,
        settleDays,
        t,
    ]);

    // The answer is kept so the next build can hold the shape between the two limits; set during render, as the shared nodes are.
    // The stored copy's is not kept: it has no Needs you, To review or Working yet, so it counts chats the live list takes out of the date sections.
    if (!isPlaceholderData && grouping.fits !== undefined && grouping.fits !== recentFits) {
        setRecentFits(grouping.fits);
    }

    const { groups: threadGroups } = grouping;

    return { isPlaceholderData, isRunnerPending, pinnedThreads, threadGroups, threadsData };
};

export default useThreadGroups;
