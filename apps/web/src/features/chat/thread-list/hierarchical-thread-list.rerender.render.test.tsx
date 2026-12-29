// @vitest-environment jsdom

/**
 * Which rows of the sidebar list render again when one thing changes. Each count is the number of times a row's `ThreadNode` ran:
 * a thread switch, an arrow key, or one thread's pull request count must reach only the rows whose state changed.
 */
// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useMemo, useSyncExternalStore } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { LinkedPullRequestCount } from "@/features/develop/lib/use-develop";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";

import { useSidebarThreadOrderStore } from "./stores/sidebar-thread-order-store";
import type { BranchNode, LoadingStates, ThreadGroup } from "./types";

const renders = vi.hoisted(() => new Map<string, number>());

/** The route the list is on, with the subscribe/select contract of the router's `useLocation`. */
const route = vi.hoisted(() => {
    const listeners = new Set<() => void>();
    const state = { pathname: "/chat" };

    return {
        set: (pathname: string) => {
            state.pathname = pathname;
            listeners.forEach((listener) => listener());
        },
        state,
        subscribe: (listener: () => void) => {
            listeners.add(listener);

            return () => listeners.delete(listener);
        },
    };
});

/** The pull request counts the list's one query returns. */
const pullRequestCounts = vi.hoisted(() => {
    const listeners = new Set<() => void>();
    const state = { counts: new Map<string, LinkedPullRequestCount>() as ReadonlyMap<string, LinkedPullRequestCount> };

    return {
        set: (counts: ReadonlyMap<string, LinkedPullRequestCount>) => {
            state.counts = counts;
            listeners.forEach((listener) => listener());
        },
        state,
        subscribe: (listener: () => void) => {
            listeners.add(listener);

            return () => listeners.delete(listener);
        },
    };
});

/** What the list's one waiting-chats read answers, and whether the list asked for it each time it rendered. */
const waitingDetails = vi.hoisted(() => {
    const listeners = new Set<() => void>();
    const state = { asked: [] as boolean[], details: undefined as ReadonlyMap<string, unknown> | undefined };

    return {
        set: (details: ReadonlyMap<string, unknown> | undefined) => {
            state.details = details;
            listeners.forEach((listener) => listener());
        },
        state,
        subscribe: (listener: () => void) => {
            listeners.add(listener);

            return () => listeners.delete(listener);
        },
    };
});

/** Whether the viewport is the mobile one, which `useMediaMatch` reports to the list. */
const viewport = vi.hoisted(() => {
    return { mobile: false };
});

vi.mock("rooks", async (importOriginal) => {
    return { ...(await importOriginal<Record<string, unknown>>()), useMediaMatch: () => viewport.mobile };
});

// An admin impersonating the owner hides the chat's archive and delete; these tests act as the owner themselves.
vi.mock("@/features/admin/hooks/use-is-impersonating", () => {
    return { useImpersonating: () => false };
});

// The delete-confirmation setting is read through settings this test does not serve: delete asks, as before the settings load.
vi.mock("./hooks/use-confirm-before-delete", () => {
    return { useConfirmBeforeDelete: () => true };
});

// The options menu reads the follow state; these tests are about the row, not the follow items.
vi.mock("../follows/use-thread-follow", () => {
    return {
        useThreadFollow: () => {
            return { error: null, isPending: false, setState: () => {}, state: undefined };
        },
    };
});

vi.mock("@lingui/core/macro", () => {
    return { msg: (strings: TemplateStringsArray) => strings[0], plural: () => "" };
});

vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray | string, ...values: unknown[]) =>
        typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values);

    return {
        Plural: () => null,
        useLingui: () => {
            return { i18n: { _: (value: string) => value }, t };
        },
    };
});

vi.mock("@neore/backend/api", () => {
    return { api: { chat: { functions: {}, side_chat: { createSideChat: {} } } } };
});

vi.mock("@tanstack/react-router", () => {
    const router = { navigate: async () => {}, preloadRoute: async () => {}, state: { location: route.state } };

    return {
        Link: ({ children, to }: { children: unknown; to: string }) => <a href={to}>{children as never}</a>,
        useLocation: (options?: { select?: (location: { pathname: string }) => unknown }) => {
            const selected = useSyncExternalStore(route.subscribe, () =>
                options?.select ? options.select({ pathname: route.state.pathname }) : route.state.pathname,
            );

            return options?.select ? selected : { pathname: selected };
        },
        useNavigate: () => router.navigate,
        useRouter: () => router,
    };
});

// The row reads the model name from the cached gateway catalog; these tests have none.
vi.mock("@/hooks/use-cached-model-name", () => {
    return { default: (): undefined => undefined };
});

vi.mock("@tanstack/react-query", () => {
    return {
        // Queries answer with nothing: the rows under test read their data from the props and the stores, not from these.
        skipToken: Symbol("skipToken"),
        useMutation: () => {
            return { isPending: false, mutate: () => {}, mutateAsync: async () => {} };
        },
        // No project beyond the list's first page here, so nothing is read by id.
        useQueries: ({ combine }: { combine?: (results: unknown[]) => unknown }) => combine?.([]) ?? [],
        useQuery: () => {
            return { data: undefined, isLoading: false, isPending: false };
        },
        useQueryClient: () => {
            return {};
        },
    };
});

// No listed chat runs on a computer. One map for every render, as the hook keeps it.
vi.mock("./hooks/use-computers", () => {
    const computers = new Map();

    return { useComputers: () => computers };
});

vi.mock("@/lib/lunora/crpc", () => {
    // Every cRPC path answers with options nothing reads: the rows only build mutations from them.
    const entry: object = new Proxy(
        {},
        {
            get: (_target, key) => {
                if (key === "mutationOptions" || key === "queryOptions") {
                    return () => {
                        return {};
                    };
                }

                return key === "queryKey" ? () => [] : entry;
            },
        },
    );

    return {
        createLunoraQueryOptions: () => {
            return {};
        },
        useCRPC: () => entry,
        useLunora: () => {
            return {};
        },
        useLunoraActionOptions: () => {
            return {};
        },
    };
});

vi.mock("@neore/client-runtime", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("@neore/client-runtime")>()),
        forgetUnlockProof: () => {},
        // Called once each time a row renders: the count this test reads.
        useUnlockProof: (threadId: string) => {
            renders.set(threadId, (renders.get(threadId) ?? 0) + 1);

            return undefined;
        },
    };
});

vi.mock("@/features/develop/lib/use-develop", () => {
    return {
        usePullRequestCounts: () => useSyncExternalStore(pullRequestCounts.subscribe, () => pullRequestCounts.state.counts),
    };
});

vi.mock("./hooks/use-waiting-details", () => {
    return {
        useWaitingDetails: (enabled: boolean) => {
            waitingDetails.state.asked.push(enabled);

            return useSyncExternalStore(waitingDetails.subscribe, () => waitingDetails.state.details);
        },
    };
});

vi.mock("@/hooks/use-after-first-paint", () => {
    return { default: () => true };
});

vi.mock("@/features/projects/hooks/use-projects", () => {
    const mutation = { mutateAsync: async () => {} };
    // One array, as the real hook's memo gives: a fresh one per render would hand every row a new context value.
    const noProjects: never[] = [];

    return {
        useDeleteProject: () => mutation,
        useMoveThreadToProject: () => mutation,
        usePinProject: () => mutation,
        useProjectList: () => {
            return { hasMore: false, projects: noProjects };
        },
        useProjects: () => noProjects,
        useUnpinProject: () => mutation,
        useUpdateProjectOrder: () => mutation,
    };
});

const threadIds = [1, 2, 3, 4, 5].map((index) => `00000000-0000-4000-8000-00000000000${index}`);
const groups: ThreadGroup[] = [
    {
        groupType: "today",
        threads: threadIds.map(
            (threadId) =>
                ({
                    branchPoint: 0,
                    branchType: "root",
                    children: [],
                    createdAt: 0,
                    depth: 0,
                    status: "idle",
                    threadId,
                    title: threadId,
                }) as unknown as BranchNode,
        ),
        title: "Today",
    } as unknown as ThreadGroup,
];

/** The same five threads with the third one waiting for an answer. */
const waitingGroups: ThreadGroup[] = [
    {
        ...groups[0],
        threads: (groups[0] as ThreadGroup).threads.map((thread) =>
            thread.threadId === threadIds[2] ? { ...thread, awaitingInput: "question" as const } : thread,
        ),
    } as ThreadGroup,
];

/** A root thread with one branch under it, and a plain root after it: the rows a nested highlight shows on. */
const [parentId, childId, plainId] = [6, 7, 8].map((index) => `00000000-0000-4000-8000-00000000000${index}`) as [string, string, string];
const node = (threadId: string, depth: number, children: BranchNode[] = []): BranchNode =>
    ({
        branchPoint: 0,
        branchType: depth === 0 ? "root" : "branch",
        children,
        createdAt: 0,
        depth,
        status: "idle",
        threadId,
        title: threadId,
    }) as unknown as BranchNode;
const nestedGroups: ThreadGroup[] = [
    { groupType: "today", threads: [node(parentId, 0, [node(childId, 1)]), node(plainId, 0)], title: "Today" } as unknown as ThreadGroup,
];

/** Which thread groups the list gets: the flat five, or the parent with its branch. */
const groupsInUse = vi.hoisted(() => {
    return { archived: false, nested: false, unloaded: false, waiting: false };
});

vi.mock("./hooks/use-thread-groups", () => {
    const flat = { isPlaceholderData: false, threadGroups: groups, threadsData: {} };
    const waiting = { isPlaceholderData: false, threadGroups: waitingGroups, threadsData: {} };
    const nested = { isPlaceholderData: false, threadGroups: nestedGroups, threadsData: {} };
    const unloaded = { isPlaceholderData: false, threadGroups: [], threadsData: undefined };
    const archived = {
        isPlaceholderData: false,
        threadGroups: [{ groupType: "archived", isCollapsed: true, threads: [], title: "Archived" }],
        threadsData: {},
    };

    return {
        default: () => {
            if (groupsInUse.unloaded) {
                return unloaded;
            }

            if (groupsInUse.archived) {
                return archived;
            }

            if (groupsInUse.waiting) {
                return waiting;
            }

            return groupsInUse.nested ? nested : flat;
        },
    };
});

// The real handlers close over the open thread (deleting it moves the route): new functions each time it changes.
vi.mock("./hooks/use-thread-handlers", () => {
    const handlersFor = (currentThreadId: string | undefined) => {
        const handler = () => currentThreadId;

        return {
            handleBulkDeleteThreads: async () => {},
            handleCreateBranch: handler,
            handleDeleteThread: handler,
            handleDownloadThread: handler,
            handlePinThread: handler,
            handleUnpinThread: handler,
            updateThread: handler,
        };
    };
    const useThreadHandlersStub = (_setLoadingStates: unknown, currentThreadId?: string) => useMemo(() => handlersFor(currentThreadId), [currentThreadId]);

    return { default: useThreadHandlersStub };
});

vi.mock("@/lib/toast", () => {
    return { showError: () => {}, showInfo: () => {}, showSuccess: () => {}, showWarning: () => {} };
});

vi.mock("@/hooks/use-has-opened", () => {
    return { useHasOpened: () => false };
});

vi.mock("@/components/delete-confirmation-dialog", () => {
    return { default: () => null };
});

vi.mock("@/features/chat/core/stores/prompt-queue-store", () => {
    return {
        usePromptQueueStore: {
            getState: () => {
                return { setPaused: () => {} };
            },
        },
    };
});

vi.mock("@/features/chat/lock/thread-lock-dialog", () => {
    return { ThreadLockDialog: () => null };
});

vi.mock("@/features/chat/tags/thread-categories", () => {
    return { THREAD_CATEGORY_LABELS: {} };
});

vi.mock("@/features/chat/tags/thread-tag-chips", () => {
    return { default: () => null };
});

vi.mock("@/features/chat/tags/thread-tags-menu", () => {
    return { ThreadTagsMenuItems: () => null, default: () => null };
});

vi.mock("@/features/projects/components/move-to-project-dialog", () => {
    return { default: () => null };
});

vi.mock("./message-search-matches", () => {
    return { default: () => null };
});

vi.mock("./group-header", () => {
    return { default: () => null };
});

vi.mock("./rename-thread-dialog", () => {
    return { default: () => null };
});

vi.mock("./snooze-until-dialog", () => {
    return { default: () => null };
});

const { useThreadListUIStore } = await import("./stores/thread-list-ui-store");
const { default: HierarchicalThreadList } = await import("./hierarchical-thread-list");

const loadingStates: LoadingStates = {
    archiving: new Set(),
    branching: new Set(),
    deleting: new Set(),
    downloading: new Set(),
    pinning: new Set(),
    reordering: false,
};

const listProps = {
    collapsedGroups: new Set(),
    collapsedProjects: new Set(),
    expandedThreads: new Set<string>(),
    isSearchLoading: false,
    isSelectionMode: false,
    lastSelectedIndex: -1,
    loadingStates,
    messageSearchResults: undefined,
    onExitSelectionMode: () => {},
    searchQuery: "",
    searchType: "threads",
    selectedThreadIds: new Set<string>(),
    setLastSelectedIndex: () => {},
    setLoadingStates: () => {},
    setSelectedThreadIds: () => {},
    setShowKeyboardHelp: () => {},
    showKeyboardHelp: false,
    threadRelationships: [],
    threadSearchResults: undefined,
    toggleExpanded: () => {},
    toggleGroupCollapsed: () => {},
} as unknown as Omit<Parameters<typeof HierarchicalThreadList>[0], "currentThreadId">;

/** The rows that rendered while `change` ran. */
const rowsUpdatedBy = (change: () => void, ids: ReadonlyArray<string> = threadIds): string[] => {
    renders.clear();
    act(change);

    return ids.filter((threadId) => renders.has(threadId));
};

const [first, second, third] = threadIds as [string, string, string];

beforeEach(() => {
    // The drag-and-drop context constructs its observer with `new`; the shared setup's stub is not a constructor.
    vi.stubGlobal(
        "ResizeObserver",
        class {
            disconnect = vi.fn();

            observe = vi.fn();

            unobserve = vi.fn();
        },
    );
    groupsInUse.archived = false;
    groupsInUse.nested = false;
    groupsInUse.unloaded = false;
    groupsInUse.waiting = false;
    route.set(`/chat/${first}`);
    pullRequestCounts.set(new Map());
    waitingDetails.set(undefined);
    waitingDetails.state.asked = [];
});

afterEach(() => {
    cleanup();
    useUIStateStore.getState().setSidebarStates({ left: { isMobileOpen: false, isOpen: true } });
    vi.unstubAllGlobals();
});

describe("the sidebar thread list", () => {
    it("follows the mobile drawer's flag on a mobile viewport, and not the desktop one", () => {
        viewport.mobile = true;
        useUIStateStore.getState().setSidebarStates({ left: { isMobileOpen: false, isOpen: true } });

        try {
            const { unmount } = render(<HierarchicalThreadList {...listProps} currentThreadId={first} />);

            expect(useSidebarThreadOrderStore.getState().order).toStrictEqual([]);

            act(() => useUIStateStore.getState().setSidebarStates({ left: { isMobileOpen: true, isOpen: false } }));
            expect(useSidebarThreadOrderStore.getState().order).toStrictEqual(threadIds);
            unmount();
        } finally {
            viewport.mobile = false;
        }
    });

    it("publishes its order only while the left sidebar is shown, so send and next never opens a hidden thread", () => {
        useUIStateStore.getState().setSidebarStates({ left: { isMobileOpen: false, isOpen: false } });
        render(<HierarchicalThreadList {...listProps} currentThreadId={first} />);

        expect(useSidebarThreadOrderStore.getState().order).toStrictEqual([]);

        act(() => useUIStateStore.getState().setSidebarStates({ left: { isMobileOpen: false, isOpen: true } }));
        expect(useSidebarThreadOrderStore.getState().order).toStrictEqual(threadIds);

        act(() => useUIStateStore.getState().setSidebarStates({ left: { isMobileOpen: false, isOpen: false } }));
        expect(useSidebarThreadOrderStore.getState().order).toStrictEqual([]);

        // A drawer opened on mobile and left open across a resize to desktop is not the visible list: the desktop flag decides there.
        act(() => useUIStateStore.getState().setSidebarStates({ left: { isMobileOpen: true, isOpen: false } }));
        expect(useSidebarThreadOrderStore.getState().order).toStrictEqual([]);
    });

    it("drops a selected thread the list no longer shows, so bulk delete never takes it", () => {
        const setSelectedThreadIds = vi.fn();

        render(
            <HierarchicalThreadList
                {...listProps}
                currentThreadId={first}
                selectedThreadIds={new Set([first, "hidden-thread"])}
                setSelectedThreadIds={setSelectedThreadIds}
            />,
        );

        const update = setSelectedThreadIds.mock.calls[0]?.[0] as (previous: Set<string>) => Set<string>;

        expect([...update(new Set([first, "hidden-thread"]))]).toStrictEqual([first]);
    });

    it("shows no section counts while no list is loaded, not the last list's", () => {
        useThreadListUIStore.setState({ sectionCounts: { active: 4, archived: 1, snoozed: 0 } });
        groupsInUse.unloaded = true;

        render(<HierarchicalThreadList {...listProps} currentThreadId={first} />);

        expect(useThreadListUIStore.getState().sectionCounts).toStrictEqual({ active: 0, archived: 0, snoozed: 0 });
    });

    it("opens a section picked before the list had loaded, once it has", () => {
        const toggleGroupCollapsed = vi.fn();
        const list = (currentThreadId: string) => (
            <HierarchicalThreadList {...listProps} currentThreadId={currentThreadId} toggleGroupCollapsed={toggleGroupCollapsed} />
        );

        useThreadListUIStore.getState().setSectionFilter(["archived"]);
        groupsInUse.unloaded = true;

        try {
            const { rerender } = render(list(first));

            expect(toggleGroupCollapsed).not.toHaveBeenCalled();

            groupsInUse.unloaded = false;
            groupsInUse.archived = true;
            // The list is memoized: another open chat makes it render again.
            rerender(list(second));
            rerender(list(first));

            expect(toggleGroupCollapsed.mock.calls).toStrictEqual([["archived", undefined]]);
        } finally {
            useThreadListUIStore.setState({ sectionFilter: ["active"], sectionsToOpen: [] });
        }
    });

    it("leaves a collapsed section shut when the filter is a restored one, as on a reload", () => {
        const toggleGroupCollapsed = vi.fn();

        groupsInUse.archived = true;

        try {
            render(<HierarchicalThreadList {...listProps} currentThreadId={first} toggleGroupCollapsed={toggleGroupCollapsed} />);
            // What reading the saved choice does to the store: the filter alone.
            act(() => useThreadListUIStore.setState({ sectionFilter: ["archived"] }));

            expect(toggleGroupCollapsed).not.toHaveBeenCalled();

            act(() => useThreadListUIStore.getState().setSectionFilter(["archived"], ["archived"]));

            expect(toggleGroupCollapsed).toHaveBeenCalledTimes(1);
        } finally {
            useThreadListUIStore.setState({ sectionFilter: ["active"], sectionsToOpen: [] });
        }
    });

    it("keeps a selection gathered across searches while searching", () => {
        const setSelectedThreadIds = vi.fn();

        render(
            <HierarchicalThreadList
                {...listProps}
                currentThreadId={first}
                searchQuery="plan"
                selectedThreadIds={new Set([first, "hidden-thread"])}
                setSelectedThreadIds={setSelectedThreadIds}
            />,
        );

        expect(setSelectedThreadIds).not.toHaveBeenCalled();
    });

    it("leaves a selection of shown threads as it is", () => {
        const setSelectedThreadIds = vi.fn();

        render(
            <HierarchicalThreadList
                {...listProps}
                currentThreadId={first}
                selectedThreadIds={new Set([first, second])}
                setSelectedThreadIds={setSelectedThreadIds}
            />,
        );

        expect(setSelectedThreadIds).not.toHaveBeenCalled();
    });

    it("re-renders only the row it leaves and the row it opens on a thread switch", () => {
        const { rerender } = render(<HierarchicalThreadList {...listProps} currentThreadId={first} />);

        // The list's owner reads the same route, so the new thread reaches the list as a prop in the same change.
        const updatedRows = rowsUpdatedBy(() => {
            route.set(`/chat/${second}`);
            rerender(<HierarchicalThreadList {...listProps} currentThreadId={second} />);
        });

        expect(updatedRows).toStrictEqual([first, second]);
    });

    it("re-renders only the row the arrow key leaves and the row it reaches", async () => {
        const user = userEvent.setup();

        render(<HierarchicalThreadList {...listProps} currentThreadId={first} />);

        // The first press starts keyboard navigation on the first row.
        await user.keyboard("{ArrowDown}");

        expect(rowsUpdatedBy(() => fireEvent.keyDown(document.body, { key: "ArrowDown" }))).toStrictEqual([first, second]);
        expect(rowsUpdatedBy(() => fireEvent.keyDown(document.body, { key: "ArrowDown" }))).toStrictEqual([second, third]);
    });

    it("highlights the row the arrow keys select, by its thread, and no other", async () => {
        const user = userEvent.setup();

        const { container } = render(<HierarchicalThreadList {...listProps} currentThreadId={first} />);
        // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access -- the highlight is only a class
        const highlighted = () => [...container.querySelectorAll<HTMLElement>("[data-thread-id]")].filter((row) => row.classList.contains("ring-2"));

        await user.keyboard("{ArrowDown}");
        await user.keyboard("{ArrowDown}");

        expect(highlighted().map((row) => row.dataset.threadId)).toStrictEqual([second]);
    });

    it("re-renders only the row whose linked pull request count changed", () => {
        render(<HierarchicalThreadList {...listProps} currentThreadId={first} />);

        expect(rowsUpdatedBy(() => pullRequestCounts.set(new Map([[third, { count: 1, open: 1 }]])))).toStrictEqual([third]);
    });

    it("re-renders only the row whose waiting details changed", () => {
        render(<HierarchicalThreadList {...listProps} currentThreadId={first} />);

        expect(rowsUpdatedBy(() => waitingDetails.set(new Map([[third, { count: 2, preview: "Which plan?", since: 1, threadId: third }]])))).toStrictEqual([
            third,
        ]);
    });

    it("leaves a row alone when the answer hands it a new object with the same content, as when an earlier chat was answered", () => {
        const detail = (threadId: string, count: number) => {
            return { count, preview: "Which plan?", since: 1, threadId };
        };

        render(<HierarchicalThreadList {...listProps} currentThreadId={first} />);
        act(() =>
            waitingDetails.set(
                new Map([
                    [second, detail(second, 1)],
                    [third, detail(third, 1)],
                ]),
            ),
        );

        expect(
            rowsUpdatedBy(() =>
                waitingDetails.set(
                    new Map([
                        [second, detail(second, 2)],
                        [third, detail(third, 1)],
                    ]),
                ),
            ),
        ).toStrictEqual([second]);
    });

    it("asks for the waiting details only while a listed chat waits", () => {
        const { unmount } = render(<HierarchicalThreadList {...listProps} currentThreadId={first} />);

        expect(waitingDetails.state.asked).not.toContain(true);
        unmount();

        groupsInUse.waiting = true;
        render(<HierarchicalThreadList {...listProps} currentThreadId={first} />);

        expect(waitingDetails.state.asked.at(-1)).toBe(true);
    });

    describe("with a branch open under its parent", () => {
        const nestedIds = [parentId, childId, plainId];
        const nestedProps = { ...listProps, expandedThreads: new Set([parentId]) };
        /** The classes of a row's own box, by thread. */
        const classesOf = (container: HTMLElement, threadId: string) =>
            // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access -- the highlight is only a class on the row's box
            container.querySelector(`[data-thread-id="${CSS.escape(threadId)}"]`)?.className.split(" ") ?? [];

        beforeEach(() => {
            groupsInUse.nested = true;
            route.set(`/chat/${plainId}`);
        });

        it("marks the branch as the open thread, not its parent, and re-renders only the rows that change", () => {
            const { container, rerender } = render(<HierarchicalThreadList {...nestedProps} currentThreadId={plainId} />);

            const updatedRows = rowsUpdatedBy(() => {
                route.set(`/chat/${childId}`);
                rerender(<HierarchicalThreadList {...nestedProps} currentThreadId={childId} />);
            }, nestedIds);

            expect(updatedRows).toStrictEqual([childId, plainId]);
            expect(classesOf(container, childId)).toContain("bg-surface-row-active");
            expect(classesOf(container, parentId)).not.toContain("bg-surface-row-active");
            expect(classesOf(container, plainId)).not.toContain("bg-surface-row-active");
        });

        it("moves the arrow keys' highlight from the parent onto its branch, re-rendering only those two rows", async () => {
            const user = userEvent.setup();

            const { container } = render(<HierarchicalThreadList {...nestedProps} currentThreadId={plainId} />);

            // The first press selects the parent; the next one reaches the branch under it.
            await user.keyboard("{ArrowDown}");

            expect(rowsUpdatedBy(() => fireEvent.keyDown(document.body, { key: "ArrowDown" }), nestedIds)).toStrictEqual([parentId, childId]);
            expect(classesOf(container, childId)).toContain("ring-2");
            expect(classesOf(container, parentId)).not.toContain("ring-2");
        });
    });
});
