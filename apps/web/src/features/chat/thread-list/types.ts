import type { MemberState, SnoozeWake } from "@neore/client-runtime";

import type { ThreadTag, ThreadTagColor } from "@/features/chat/tags/thread-tag-logic";

export interface ThreadParticipants {
    /** Live grantees read; a floor unless `coverage` is "complete". */
    count: number;
    /** What was read of the chat's grants: all of them, or some (more may exist). */
    coverage: "complete" | "incomplete";
    people: { image?: string; name?: string; userId: string }[];
}

// Type definitions for thread hierarchy
export interface BranchNode {
    /** After an agent switch, the agent's model is the one the thread runs on (`threads.activeAgent`); `model` stays the creation model. */
    activeAgent?: { model?: string };
    autoModel?: boolean; // Chosen by Auto: no single model to name
    /** Set while the thread waits for its owner: a tool approval or a question. Owned threads only. */
    awaitingInput?: "approval" | "question";
    branchPoint: number;
    branchType: string;
    category?: string; // AI-assigned category
    children: BranchNode[];
    /** The person's own collection this chat is filed in (owned chats only). */
    collectionId?: string;
    createdAt: number;
    depth: number;
    expiresAt?: number; // Present if thread is temporary
    /** The coding agent and the computer of a chat with `runner`: its key, its name and the computer's id. Absent on one not known yet, and on a locked chat. */
    hostAgentKey?: string;
    hostAgentLabel?: string;
    hostDeviceId?: string;
    /** A background command of the chat waits for its owner, at the latest until then (`waitOf`). Owned threads only. */
    inputNeededUntil?: number;
    /** A sub-agent's or worker's chat: search lists it after the person's own. */
    isChildRun?: boolean;
    /** Finished and waiting on nothing: shown with a quiet Idle marker, root threads only (`isIdleThread`). */
    isIdle?: boolean;
    isPinned?: boolean;
    lastReplyAt?: number; // When the thread last got a reply (owned threads only)
    lastUserMessageAt?: number; // When a person last sent a message past the thread's first (owned threads only)
    lastViewedAt?: number; // When its owner last opened it after a reply (owned threads only)
    /** A branch or side chat a search lists as its own row (`linkedPullRequest`, `linkedIssue`): it takes no root-only control. */
    linkedChild?: boolean;
    /** The issue a search named, when this thread is linked to it: the row says so. */
    linkedIssue?: string;
    /** The pull request a search named, when this thread is linked to it: the row says so. */
    linkedPullRequest?: { number: number; repository: string };
    lockedAt?: number | null; // Present while the chat has a passcode (`isThreadLocked`)
    model?: string;
    order?: number;
    /** Who else is in this chat (owned chats shared with others): the first few people and the total. */
    participants?: ThreadParticipants;
    projectId?: string; // Project ID if thread belongs to a project
    /** When a pull request linked to the chat was last linked, changed state or merged. */
    pullRequestEventAt?: number;
    relevantMessages?: any[]; // Messages that matched the search query
    runner?: "host"; // Present on a chat that runs on a paired computer (its title is not generated in the cloud)
    /** Something will write to this thread again (a recurring task that keeps it, or a running pull request watch), so it is not idle. Absent while that is not known. */
    scheduled?: boolean;
    snoozedUntil?: number; // Hidden from the main sections until then (owned threads only)
    snoozePullRequestSince?: number; // The snooze ends when a linked pull request changes; `snoozedUntil` is the latest it may last
    /** Why such a snooze ended, until the owner opens the chat. */
    snoozeWake?: SnoozeWake;
    source?: string; // "telegram" | "slack" | "discord" | undefined (web)
    statelessMode?: boolean; // Present if thread is in stateless mode
    status: string;
    /** The title as stored: empty for an untitled chat, where `title` shows the fallback. */
    storedTitle?: string;
    tagIds?: string[]; // User-defined tag ids
    tags?: ThreadTag[]; // `tagIds` resolved against the user's tags, in display order
    threadId: string;
    title: string;
    updatedAt?: number; // Last activity, when the row recorded it
}

/** What a collection's header shows besides its name. */
export interface CollectionSummary {
    /** Members filed in it that are archived: they sit in Archived, and an emptied collection says so. */
    archivedCount: number;
    color: ThreadTagColor;
    /** A lucide icon's name, shown in place of the colour dot. */
    icon?: string;
    id: string;
    pinnedAt?: number;

    /**
     * The most urgent state among the members, and how many chats wait on the person. Both are absent while the list is the stored
     * copy: it holds no read state, so it would show a status the chats do not have.
     */
    status?: MemberState;
    /** The whole section takes a light shade of the colour. */
    tinted?: boolean;
    waiting?: number;
}

export interface ThreadGroup {
    /** Of a read-only group: its chats can still be dragged out, into a project or a collection. They are listed apart from their own project. */
    canDragOut?: boolean;
    /** Set on a collection's section. */
    collection?: CollectionSummary;
    groupType?: GroupType;
    isCollapsed?: boolean;
    /** The project's active chats are all listed in derived sections (Needs you, To review…): it looks empty and is not. */
    isEmptiedBySections?: boolean;
    /** A stand-in or derived group (stored project chats before the project list answers; Needs you, To review, Working, Settled, Snoozed): read-only, nothing in it may be reordered or moved (but see `canDragOut`). */
    isPlaceholder?: boolean;
    /** Shown only to keep the open thread in the list, its section being filtered out: the path down to that thread stays open. */
    keepsOpenThread?: boolean;

    /**
     * Set on "Recent": the chats of each date section it merged, in list order. A drop reorders within one block only, as it did
     * when each was its own section, so the order written never moves a chat across the date sections it will split into again.
     */
    orderBlocks?: BranchNode[][];
    projectColor?: string;
    projectIcon?: string;
    projectId?: string;
    threads: BranchNode[];
    title: string;
}

export type GroupType =
    | "needsYou"
    | "toReview"
    | "working"
    | "settled"
    | "snoozed"
    | "pinned"
    | "temporary"
    | "stateless"
    | "threadCollection"
    | "project"
    | "recent"
    | "today"
    | "last7days"
    | "lastMonth"
    | "older"
    | "archived";

export interface LoadingStates {
    archiving: Set<string>;
    branching: Set<string>;
    deleting: Set<string>;
    downloading: Set<string>;
    pinning: Set<string>;
    reordering: boolean;
}

// Type that accepts both direct values and functional updates (compatible with React's useState and Zustand)
type SetStateFunction<T> = (value: T | ((previous: T) => T)) => void;

export interface HierarchicalThreadListProperties {
    collapsedGroups: Set<GroupType>;
    collapsedProjects: Set<string>;
    expandedThreads: Set<string>;
    /** The asked search failed: the list says so instead of showing every thread. */
    isSearchError?: boolean;
    isSearchLoading: boolean;
    isSelectionMode: boolean;
    lastSelectedIndex: number;
    loadingStates: LoadingStates;
    messageSearchResults: any;
    onExitSelectionMode: () => void;
    searchQuery: string;
    searchType: "threads" | "messages";
    selectedCategory?: string;
    selectedThreadIds: Set<string>;
    setLastSelectedIndex: SetStateFunction<number>;
    setLoadingStates: React.Dispatch<React.SetStateAction<LoadingStates>>;
    setSelectedThreadIds: SetStateFunction<Set<string>>;
    setShowKeyboardHelp: SetStateFunction<boolean>;
    showKeyboardHelp: boolean;
    threadSearchResults: any;
    toggleExpanded: (threadId: string) => void;
    toggleGroupCollapsed: (groupType: GroupType, projectId?: string) => void;
}

// Define a minimal type for threadRelationships to avoid deep type recursion
export type MinimalThreadRelationship = { branchType?: string; parentThreadId?: string; threadId: string };
