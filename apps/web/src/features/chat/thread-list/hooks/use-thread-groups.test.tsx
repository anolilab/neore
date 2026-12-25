import { act, render, renderHook } from "@testing-library/react";
import { startTransition, Suspense, use, useLayoutEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { GroupType } from "../types";
import useThreadGroups from "./use-thread-groups";

const state: {
    isPlaceholderData: boolean;
    projects: { _id: string; createdAt: number; title: string }[];
    projectsAnswered: boolean;
    /** What `getResumableThreadIds` answers; undefined is a read not answered yet. */
    resumable: { complete: boolean; threadIds: string[] } | undefined;
    /** The "Settle idle chats after" setting. */
    settleDays: number | undefined;
} = { isPlaceholderData: true, projects: [], projectsAnswered: false, resumable: { complete: true, threadIds: [] }, settleDays: undefined };

const NOW = Date.now();
const composite = {
    collectedThreads: [] as Record<string, unknown>[],
    pinnedThreads: [],
    relationships: [],
    tags: [],
    temporaryThreads: { page: [] as Record<string, unknown>[] },
    threadCollections: [] as Record<string, unknown>[],
    threadOrders: [],
    threads: {
        page: [
            { _id: "t1", _creationTime: NOW, createdAt: NOW, projectId: "p1", status: "active", title: "In project" },
            { _id: "t2", _creationTime: NOW, createdAt: NOW, status: "active", title: "Loose" },
            { _id: "t3", _creationTime: NOW, createdAt: NOW, projectId: "p1", status: "archived", title: "Old project chat" },
        ],
    },
};

const lingui = vi.hoisted(() => {
    return {
        t: (strings: TemplateStringsArray | { message: string }, ...values: unknown[]) =>
            "message" in strings ? strings.message : String.raw({ raw: strings }, ...values),
    };
});

// The "Runs on" filter's own read is not part of these tests: off unless a test sets its answer.
const runner = vi.hoisted(() => {
    return { answer: { filter: undefined, isPending: false, threadIds: undefined, threads: [] } as Record<string, unknown> };
});

vi.mock("./use-runner-filter", () => {
    return { useRunnerFilter: () => runner.answer };
});

vi.mock("@lingui/react/macro", () => {
    return {
        // One `t` for every render, as Lingui's is for a locale.
        useLingui: () => lingui,
    };
});

/** How many times the nodes were deep-compared with the previous build's. */
const shareCalls = vi.hoisted(() => {
    return { count: 0 };
});

vi.mock("../lib/share-unchanged-nodes", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../lib/share-unchanged-nodes")>();

    return {
        ...actual,
        shareUnchangedNodes: (...args: Parameters<typeof actual.shareUnchangedNodes>) => {
            shareCalls.count += 1;

            return actual.shareUnchangedNodes(...args);
        },
    };
});
vi.mock("@tanstack/react-query", async (importOriginal) => {
    const { replaceEqualDeep } = await importOriginal<typeof import("@tanstack/react-query")>();

    return {
        // The node sharing uses the real one.
        replaceEqualDeep,
        skipToken: Symbol("skip"),
        useQuery: (options: { resumable?: boolean }) => {
            if (options.resumable) {
                return { data: state.resumable };
            }

            return { data: composite, isPlaceholderData: state.isPlaceholderData };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
                    composite: {
                        getResumableThreadIds: {
                            queryOptions: () => {
                                return { resumable: true };
                            },
                        },
                        getThreadListData: {
                            queryOptions: () => {
                                return {};
                            },
                        },
                    },
                },
            };
        },
        useLunoraAuth: () => {
            return { isAuthenticated: true, isLoading: false };
        },
    };
});
vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUserSettings: () => {
            return { data: { settleIdleChatsAfterDays: state.settleDays } };
        },
    };
});
vi.mock("@/features/projects/hooks/use-projects", () => {
    return {
        useProjectList: () => {
            return { isAnswered: state.projectsAnswered, projects: state.projects };
        },
    };
});
vi.mock("@/features/chat/core/stores/thread-store-hooks", () => {
    const pins = new Map();
    const statuses = new Map();
    const deletions = new Set();

    return {
        useOptimisticDeletions: () => deletions,
        useOptimisticPins: () => pins,
        useOptimisticStatuses: () => statuses,
    };
});
const boundaries = vi.hoisted(() => {
    return { dayKey: "k", sevenDaysAgo: 0, thirtyDaysAgo: 0, today: 0, yesterday: 0 };
});

vi.mock("../contexts/date-boundaries-context", () => {
    return { useDateBoundaries: () => boundaries };
});
vi.mock("../stores/thread-list-ui-store", () => {
    return { selectSelectedTagIds: () => [], useThreadListUIStore: () => [] };
});
vi.mock("./use-thread-list-cache", () => {
    return { usePersistThreadList: () => {}, useThreadListPlaceholder: () => undefined };
});

const groupsFor = (collapsed: GroupType[] = [], openThreadId?: string) => {
    const { result } = renderHook(() =>
        useThreadGroups(new Set<GroupType>(collapsed), new Set<string>(), "", "threads", undefined, [], undefined, undefined, openThreadId),
    );

    return result.current.threadGroups;
};

const titles = (groups: ReturnType<typeof groupsFor>, title: string) => groups.find((group) => group.title === title)?.threads.map((thread) => thread.title);

describe("project chats while the project list is unavailable", () => {
    beforeEach(() => {
        state.isPlaceholderData = true;
        state.projects = [];
        state.projectsAnswered = false;
    });

    it("keeps stored project chats in a stable group instead of dropping them or dating them", () => {
        const view = groupsFor();

        expect(titles(view, "Projects")).toEqual(["In project"]);
        expect(titles(view, "Today")).toEqual(["Loose"]);
    });

    it("marks the stand-in group read-only and sends archived project chats to the archive", () => {
        const view = groupsFor();

        expect(view.find((group) => group.title === "Projects")?.isPlaceholder).toBe(true);
        expect(titles(view, "Projects")).toEqual(["In project"]);
        expect(titles(view, "Archived")).toEqual(["Old project chat"]);
    });

    it("regroups them under their project once the list answers", () => {
        state.projectsAnswered = true;
        state.projects = [{ _id: "p1", createdAt: 1, title: "Work" }];
        const view = groupsFor();

        expect(titles(view, "Projects")).toBeUndefined();
        expect(titles(view, "Work")).toEqual(["In project"]);
    });

    it("sends an archived temporary chat to the archive, and keeps an active one in Temporary", () => {
        state.isPlaceholderData = false;
        composite.temporaryThreads.page = [
            { _id: "tmp1", _creationTime: NOW, createdAt: NOW, expiresAt: NOW + 3_600_000, isTemporary: true, status: "active", title: "Scratch" },
            { _id: "tmp2", _creationTime: NOW, createdAt: NOW, expiresAt: NOW + 3_600_000, isTemporary: true, status: "archived", title: "Old scratch" },
        ];

        try {
            const view = groupsFor();

            expect(titles(view, "Temporary")).toEqual(["Scratch"]);
            expect(titles(view, "Archived")).toContain("Old scratch");
        } finally {
            composite.temporaryThreads.page = [];
        }
    });

    it("sends a loaded project's archived chats to the archive, not out of the list", () => {
        state.isPlaceholderData = false;
        state.projectsAnswered = true;
        state.projects = [{ _id: "p1", createdAt: 1, title: "Work" }];
        const view = groupsFor();

        expect(titles(view, "Work")).toEqual(["In project"]);
        expect(titles(view, "Archived")).toEqual(["Old project chat"]);
    });

    it("does not hold anything once the real thread list has arrived", () => {
        state.isPlaceholderData = false;
        const view = groupsFor();

        expect(titles(view, "Projects")).toBeUndefined();
        expect(titles(view, "Today")?.toSorted((x, y) => x.localeCompare(y))).toEqual(["In project", "Loose"]);
    });
});

/** The titles in each block of "Recent", one block per date section it stands for. */
const blocksOf = (groups: ReturnType<typeof groupsFor>) =>
    groups.find((group) => group.title === "Recent")?.orderBlocks?.map((block) => block.map((thread) => thread.title));

describe("date sections", () => {
    const original = composite.threads.page;
    const DAY = 86_400_000;

    beforeEach(() => {
        state.isPlaceholderData = false;
        state.projects = [];
        state.projectsAnswered = true;
        Object.assign(boundaries, { sevenDaysAgo: NOW - 7 * DAY, thirtyDaysAgo: NOW - 30 * DAY, today: NOW - 6 * 3_600_000 });
    });

    afterEach(() => {
        composite.threads.page = original;
        Object.assign(boundaries, { sevenDaysAgo: 0, thirtyDaysAgo: 0, today: 0 });
    });

    it("buckets a chat by its last activity, not by when it was created", () => {
        composite.threads.page = [
            {
                _id: "a",
                _creationTime: 1,
                createdAt: NOW - 90 * DAY,
                lastReplyAt: NOW - 3_600_000,
                lastViewedAt: NOW,
                status: "active",
                title: "Old but replied",
            },
            { _id: "b", _creationTime: 1, createdAt: NOW - 90 * DAY, lastUserMessageAt: NOW - 3 * DAY, status: "active", title: "Touched this week" },
            { _id: "c", _creationTime: 1, createdAt: NOW - 2 * 3_600_000, status: "active", title: "New row, stale update" },
            { _id: "d", _creationTime: 1, createdAt: NOW - 45 * DAY, status: "active", title: "Untouched" },
            { _id: "e", _creationTime: 1, createdAt: NOW - 15 * DAY, status: "active", title: "Mid month" },
        ] as never;
        const view = groupsFor();

        // Five chats in four date sections are one "Recent" list; its blocks are the sections, newest first.
        expect(blocksOf(view)).toEqual([["Old but replied", "New row, stale update"], ["Touched this week"], ["Mid month"], ["Untouched"]]);
    });

    it("keeps a chat in its old group when it is only organised: reordered, unpinned or its settings changed", () => {
        composite.threads.page = [
            {
                _id: "a",
                _creationTime: 1,
                createdAt: NOW - 90 * DAY,
                lastReplyAt: NOW - 40 * DAY,
                order: 1,
                status: "active",
                title: "Reordered",
                updatedAt: NOW,
            },
            {
                _id: "b",
                _creationTime: 1,
                createdAt: NOW - 20 * DAY,
                lastReplyAt: NOW - 15 * DAY,
                status: "active",
                title: "Unpinned",
                updatedAt: NOW - 60_000,
            },
        ] as never;
        const view = groupsFor();

        expect(blocksOf(view)).toEqual([["Unpinned"], ["Reordered"]]);
        expect(titles(view, "Today")).toBeUndefined();
    });

    it("puts the people of a shared chat on its node, and none on a chat without", () => {
        composite.threads.page = [
            { _id: "a", _creationTime: 1, createdAt: NOW, status: "active", title: "Shared" },
            { _id: "b", _creationTime: 1, createdAt: NOW, status: "active", title: "Private" },
        ] as never;
        (composite as Record<string, unknown>).participants = [{ count: 2, people: [{ name: "Ada", userId: "u1" }], threadId: "a" }];

        try {
            const today = groupsFor().find((group) => group.title === "Today");

            expect(today?.threads.find((thread) => thread.title === "Shared")?.participants?.count).toBe(2);
            expect(today?.threads.find((thread) => thread.title === "Private")?.participants).toBeUndefined();
        } finally {
            delete (composite as Record<string, unknown>).participants;
        }
    });
});

describe("Recent", () => {
    const original = composite.threads.page;
    const DAY = 86_400_000;
    /** An active chat last touched `days` ago, so it lands in Today (0), Last 7 days (3), Last month (15) or Older (45). */
    const chat = (id: string, days: number, extra: Record<string, unknown> = {}) => {
        return { _id: id, _creationTime: 1, createdAt: NOW - days * DAY - 60_000, status: "active", title: id, ...extra };
    };
    /** `count` chats cycling through the four date sections, the first of each section the newest. */
    const spread = (count: number) =>
        Array.from({ length: count }, (_, index) => {
            const days = [0, 3, 15, 45][index % 4] ?? 0;

            return chat(`c${index}`, days, { createdAt: NOW - days * DAY - 60_000 - index * 1000 });
        });
    const headings = (groups: ReturnType<typeof groupsFor>) => groups.map((group) => group.title);

    beforeEach(() => {
        state.isPlaceholderData = false;
        state.projects = [];
        state.projectsAnswered = true;
        Object.assign(boundaries, { sevenDaysAgo: NOW - 7 * DAY, thirtyDaysAgo: NOW - 30 * DAY, today: NOW - 6 * 3_600_000 });
    });

    afterEach(() => {
        composite.threads.page = original;
        Object.assign(boundaries, { sevenDaysAgo: 0, thirtyDaysAgo: 0, today: 0 });
    });

    it("lists a short list under one heading, the date sections' own order, newest first", () => {
        composite.threads.page = spread(6).toReversed() as never;

        const view = groupsFor();

        expect(headings(view)).toEqual(["Recent"]);
        expect(view[0]?.threads.map((thread) => thread.title)).toEqual(["c0", "c4", "c1", "c5", "c2", "c3"]);
        expect(view[0]?.groupType).toBe("recent");
    });

    it("keeps the date headings of a long list", () => {
        composite.threads.page = spread(11) as never;

        expect(headings(groupsFor())).toEqual(["Today", "Last 7 days", "Last month", "Older"]);
    });

    it("leaves a single date section under its own heading", () => {
        composite.threads.page = [chat("a", 0), chat("b", 0), chat("c", 0)] as never;

        expect(headings(groupsFor())).toEqual(["Today"]);
    });

    it("splits above ten chats, merges again only at eight, and holds the shape in between", () => {
        composite.threads.page = spread(10) as never;
        const { rerender, result } = renderHook(() =>
            useThreadGroups(new Set<GroupType>(), new Set<string>(), "", "threads", undefined, [], undefined, undefined),
        );
        const shape = () => (headings(result.current.threadGroups).includes("Recent") ? "merged" : "split");
        const resize = (count: number) => {
            composite.threads.page = spread(count) as never;
            rerender();
        };

        expect(shape()).toBe("merged");
        resize(11);
        expect(shape()).toBe("split");
        resize(10);
        expect(shape()).toBe("split");
        resize(9);
        expect(shape()).toBe("split");
        resize(8);
        expect(shape()).toBe("merged");
        resize(10);
        expect(shape()).toBe("merged");
        resize(11);
        expect(shape()).toBe("split");
    });

    it("does not carry the stored copy's shape into the live list: both decide by their own count", () => {
        // The stored copy lists chats the live list files under Needs you or Working, so its count can be the larger one.
        composite.threads.page = spread(11) as never;
        state.isPlaceholderData = true;
        const { rerender, result } = renderHook(() =>
            useThreadGroups(new Set<GroupType>(), new Set<string>(), "", "threads", undefined, [], undefined, undefined),
        );

        expect(headings(result.current.threadGroups)).toEqual(["Today", "Last 7 days", "Last month", "Older"]);

        composite.threads.page = spread(9) as never;
        state.isPlaceholderData = false;
        rerender();

        expect(headings(result.current.threadGroups)).toEqual(["Recent"]);
    });

    it("has its own collapsed state: a folded date section does not hide it, and is still folded when the list splits", () => {
        composite.threads.page = spread(6) as never;

        expect(groupsFor(["today", "older"])[0]?.isCollapsed).toBe(false);
        expect(groupsFor(["recent"])[0]?.isCollapsed).toBe(true);

        composite.threads.page = spread(12) as never;

        expect(groupsFor(["today", "recent"]).map((group) => [group.title, group.isCollapsed])).toEqual([
            ["Today", true],
            ["Last 7 days", false],
            ["Last month", false],
            ["Older", false],
        ]);
    });
});

describe("derived sections", () => {
    const original = composite.threads.page;

    beforeEach(() => {
        state.isPlaceholderData = false;
        state.projects = [{ _id: "p1", createdAt: 1, title: "Work" }];
        state.projectsAnswered = true;
    });

    afterEach(() => {
        composite.threads.page = original;
    });

    it("lists Needs you and Working first and Snoozed last, taking those threads out of the groups between", () => {
        composite.threads.page = [
            { _id: "a", _creationTime: NOW, createdAt: NOW, awaitingInput: "question", status: "active", title: "Waiting" },
            { _id: "b", _creationTime: NOW, createdAt: NOW, projectId: "p1", status: "running", title: "Busy project chat" },
            { _id: "c", _creationTime: NOW, createdAt: NOW, snoozedUntil: Date.now() + 3_600_000, status: "active", title: "Later" },
            { _id: "d", _creationTime: NOW, createdAt: NOW, status: "active", title: "Plain" },
        ] as never;
        const view = groupsFor();

        expect(view.map((group) => group.title)).toEqual(["Needs you", "Working", "Work", "Today", "Snoozed"]);
        expect(titles(view, "Needs you")).toEqual(["Waiting"]);
        expect(titles(view, "Working")).toEqual(["Busy project chat"]);
        expect(titles(view, "Work")).toEqual([]);
        expect(titles(view, "Today")).toEqual(["Plain"]);
        expect(view.filter((group) => group.isPlaceholder).map((group) => group.title)).toEqual(["Needs you", "Working", "Snoozed"]);
    });

    it("lists unread replies under To review, between Needs you and Working, project chats included", () => {
        composite.threads.page = [
            { _id: "a", _creationTime: NOW, awaitingInput: "question", createdAt: NOW, status: "active", title: "Waiting" },
            { _id: "b", _creationTime: NOW, createdAt: NOW, projectId: "p1", status: "running", title: "Busy" },
            { _id: "c", _creationTime: NOW, createdAt: NOW, lastReplyAt: NOW, projectId: "p1", status: "active", title: "Finished" },
            { _id: "d", _creationTime: NOW, createdAt: NOW, lastReplyAt: NOW, lastViewedAt: NOW + 1, status: "active", title: "Read" },
        ] as never;
        const view = groupsFor();

        expect(view.map((group) => group.title)).toEqual(["Needs you", "To review", "Working", "Work", "Today"]);
        expect(titles(view, "To review")).toEqual(["Finished"]);
        expect(titles(view, "Today")).toEqual(["Read"]);
        // Its chats are all listed above, so the project does not read as an empty one.
        expect(view.find((group) => group.title === "Work")).toMatchObject({ isEmptiedBySections: true, threads: [] });
    });

    it("asks for no review from the stored copy, which does not know what was read, nor holds the open chat from it", () => {
        const stored = { _id: "a", _creationTime: NOW, createdAt: NOW, lastReplyAt: NOW, status: "active", title: "Read before" };

        state.isPlaceholderData = true;
        composite.threads = { ...composite.threads, page: [stored, { ...stored, _id: "b", title: "Not open" }] as never };
        const { rerender, result } = renderHook(() =>
            useThreadGroups(new Set<GroupType>(), new Set<string>(), "", "threads", undefined, [], undefined, undefined, "a"),
        );

        expect(titles(result.current.threadGroups, "To review")).toBeUndefined();

        state.isPlaceholderData = false;
        composite.threads = { ...composite.threads, page: [{ ...stored, lastViewedAt: NOW + 1 }] as never };
        rerender();

        expect(titles(result.current.threadGroups, "To review")).toBeUndefined();
        expect(titles(result.current.threadGroups, "Today")).toEqual(["Read before"]);
    });

    it("holds an unread chat opened by the page load itself, once the live list says it is unread", () => {
        const chat = { _id: "a", _creationTime: NOW, createdAt: NOW, lastReplyAt: NOW, status: "active", title: "Finished" };

        state.isPlaceholderData = true;
        composite.threads = { ...composite.threads, page: [chat] as never };
        const { rerender, result } = renderHook(() =>
            useThreadGroups(new Set<GroupType>(), new Set<string>(), "", "threads", undefined, [], undefined, undefined, "a"),
        );

        state.isPlaceholderData = false;
        composite.threads = { ...composite.threads, page: [{ ...chat }] as never };
        rerender();
        expect(titles(result.current.threadGroups, "To review")).toEqual(["Finished"]);

        composite.threads = { ...composite.threads, page: [{ ...chat, lastViewedAt: NOW + 1 }] as never };
        rerender();
        expect(titles(result.current.threadGroups, "To review")).toEqual(["Finished"]);
    });

    it("ends the hold when the next chat is one this list does not show, and holds the first again for a new reply", () => {
        const chat = { _id: "a", _creationTime: NOW, createdAt: NOW, lastReplyAt: NOW, status: "active", title: "Finished" };
        const show = (fields: object) => {
            composite.threads = { ...composite.threads, page: [{ ...chat, ...fields }] as never };
        };

        show({});
        const { rerender, result } = renderHook(
            ({ open }: { open: string }) => useThreadGroups(new Set<GroupType>(), new Set<string>(), "", "threads", undefined, [], undefined, undefined, open),
            { initialProps: { open: "a" } },
        );

        show({ lastViewedAt: NOW + 1 });
        rerender({ open: "shared-by-someone" });
        rerender({ open: "a" });
        expect(titles(result.current.threadGroups, "To review")).toBeUndefined();

        rerender({ open: "shared-by-someone" });
        show({ lastReplyAt: NOW + 2, lastViewedAt: NOW + 1 });
        rerender({ open: "shared-by-someone" });
        rerender({ open: "a" });
        show({ lastReplyAt: NOW + 2, lastViewedAt: NOW + 3 });
        rerender({ open: "a" });
        expect(titles(result.current.threadGroups, "To review")).toEqual(["Finished"]);
    });

    it("keeps an unread chat in To review while it is open and read, and lets it go when another chat opens", () => {
        const unread = { _id: "a", _creationTime: NOW, createdAt: NOW, lastReplyAt: NOW, status: "active", title: "Finished" };
        const other = { _id: "b", _creationTime: NOW, createdAt: NOW, status: "active", title: "Other" };

        composite.threads.page = [unread, other] as never;
        const { rerender, result } = renderHook(
            ({ open }: { open: string }) => useThreadGroups(new Set<GroupType>(), new Set<string>(), "", "threads", undefined, [], undefined, undefined, open),
            { initialProps: { open: "b" } },
        );

        expect(titles(result.current.threadGroups, "To review")).toEqual(["Finished"]);

        rerender({ open: "a" });
        expect(titles(result.current.threadGroups, "To review")).toEqual(["Finished"]);

        // Opening it marks it read.
        composite.threads = { ...composite.threads, page: [{ ...unread, lastViewedAt: NOW + 1 }, other] as never };
        rerender({ open: "a" });
        expect(titles(result.current.threadGroups, "To review")).toEqual(["Finished"]);

        rerender({ open: "b" });
        expect(titles(result.current.threadGroups, "To review")).toBeUndefined();
        expect(titles(result.current.threadGroups, "Today")).toContain("Finished");
    });

    it("opens Snoozed collapsed and expands it once the stored state says so", () => {
        composite.threads.page = [
            { _id: "c", _creationTime: NOW, createdAt: NOW, snoozedUntil: Date.now() + 3_600_000, status: "active", title: "Later" },
        ] as never;

        expect(groupsFor().find((group) => group.title === "Snoozed")?.isCollapsed).toBe(true);
        expect(groupsFor(["snoozed"]).find((group) => group.title === "Snoozed")?.isCollapsed).toBe(false);
    });

    it("hides the sections while empty and returns an elapsed snooze to its group", () => {
        composite.threads.page = [{ _id: "c", _creationTime: NOW, createdAt: NOW, snoozedUntil: Date.now() - 1, status: "active", title: "Back" }] as never;
        const view = groupsFor();

        expect(view.map((group) => group.title)).toEqual(["Work", "Today"]);
        expect(titles(view, "Today")).toEqual(["Back"]);
    });

    it("moves an idle chat to a shut Settled group after the chosen days, and a reply moves it back", () => {
        const DAY = 24 * 3_600_000;

        composite.threads.page = [
            { _id: "quiet", _creationTime: 1, createdAt: 1, lastReplyAt: NOW - 8 * DAY, lastViewedAt: NOW - 8 * DAY, status: "active", title: "Quiet" },
            { _id: "asks", _creationTime: 1, awaitingInput: "approval", createdAt: 1, lastReplyAt: NOW - 8 * DAY, status: "active", title: "Asks" },
        ] as never;

        const settled = () => groupsFor().find((group) => group.groupType === "settled");

        expect(settled()).toBeUndefined();

        state.settleDays = 7;

        expect(settled()?.isCollapsed).toBe(true);
        expect(settled()?.threads.map((thread) => thread.threadId)).toEqual(["quiet"]);

        composite.threads.page = [{ ...composite.threads.page[0], lastReplyAt: NOW }] as never;

        expect(settled()).toBeUndefined();

        state.settleDays = undefined;
    });

    it("keeps a quiet chat in place until its youngest branch is quiet too, then moves it on its own", () => {
        const DAY = 24 * 3_600_000;

        vi.useFakeTimers({ now: NOW });
        composite.threads.page = [
            { _id: "root", _creationTime: 1, createdAt: 1, lastReplyAt: NOW - 10 * DAY, lastViewedAt: NOW, status: "active", title: "Root" },
            { _id: "branch", _creationTime: 1, createdAt: 1, lastReplyAt: NOW - 5 * DAY, lastViewedAt: NOW, status: "active", title: "Branch" },
        ] as never;
        composite.relationships = [{ branchType: "branch", parentThreadId: "root", threadId: "branch" }] as never;
        state.settleDays = 7;

        try {
            const { result } = renderHook(() => useThreadGroups(new Set<GroupType>(), new Set<string>(), "", "threads", undefined, [], undefined, undefined));
            const isSettled = () => result.current.threadGroups.some((group) => group.groupType === "settled");

            expect(isSettled()).toBe(false);

            act(() => {
                vi.advanceTimersByTime(2 * DAY + 1000);
            });

            expect(isSettled()).toBe(true);
        } finally {
            state.settleDays = undefined;
            composite.relationships = [];
            vi.useRealTimers();
        }
    });

    it("marks a snoozed stateless root idle when its snooze ends, with no regular snoozed root to wake the timer", () => {
        vi.useFakeTimers();
        vi.setSystemTime(NOW);

        // Real timers come back even when an assertion fails, so no later test runs on the fake clock.
        try {
            composite.threads.page = [
                {
                    _id: "s",
                    _creationTime: NOW,
                    createdAt: NOW,
                    lastReplyAt: NOW - 10,
                    snoozedUntil: NOW + 60_000,
                    statelessMode: true,
                    status: "active",
                    title: "Stateless",
                },
            ] as never;
            const { result } = renderHook(() => useThreadGroups(new Set<GroupType>(), new Set<string>(), "", "threads", undefined, [], undefined, undefined));
            const idleOf = () => result.current.threadGroups.find((group) => group.title === "Stateless")?.threads[0]?.isIdle;

            expect(idleOf()).toBe(false);

            act(() => {
                vi.advanceTimersByTime(60_100);
            });

            expect(idleOf()).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });

    describe("idle chats", () => {
        const finished = (id: string) => {
            return { _id: id, _creationTime: NOW, createdAt: NOW, lastReplyAt: NOW - 10, status: "active", title: `Chat ${id}` };
        };
        const idleOf = (id: string) => {
            const nodes = groupsFor().flatMap((group) => group.threads);

            return nodes.find((node) => node.threadId === id)?.isIdle;
        };

        beforeEach(() => {
            composite.threads.page = [finished("a"), finished("b")] as never;
        });

        afterEach(() => {
            state.resumable = { complete: true, threadIds: [] };
        });

        it("marks a finished chat idle once the read says nothing will resume it", () => {
            expect(idleOf("a")).toBe(true);
        });

        it("keeps a chat that a recurring task or a running pull request watch will write to out of idle", () => {
            state.resumable = { complete: true, threadIds: ["b"] };

            expect(idleOf("a")).toBe(true);
            expect(idleOf("b")).toBe(false);
        });

        it("marks nothing idle before the read answers, or when it was cut short", () => {
            state.resumable = undefined;

            expect(idleOf("a")).toBe(false);

            state.resumable = { complete: false, threadIds: ["b"] };

            expect(idleOf("a")).toBe(false);
        });
    });
});

describe("node identity across rebuilds", () => {
    const original = composite.threads.page;

    beforeEach(() => {
        state.isPlaceholderData = false;
        state.projects = [{ _id: "p1", createdAt: 1, title: "Work" }];
        state.projectsAnswered = true;
        composite.threads.page = [
            { _id: "a", _creationTime: NOW, createdAt: NOW, status: "active", title: "First" },
            { _id: "b", _creationTime: NOW, createdAt: NOW, projectId: "p1", status: "active", title: "Second" },
            { _id: "c", _creationTime: NOW, createdAt: NOW, status: "active", title: "Third" },
        ] as never;
    });

    afterEach(() => {
        composite.threads.page = original;
    });

    const nodesOf = (groups: ReturnType<typeof groupsFor>) => new Map(groups.flatMap((group) => group.threads).map((node) => [node.threadId, node]));

    it("keeps every other thread's node when one thread's status changes, so only that row re-renders", () => {
        const collapsedGroups = new Set<GroupType>();
        const collapsedProjects = new Set<string>();
        const { rerender, result } = renderHook(() => useThreadGroups(collapsedGroups, collapsedProjects, "", "threads", undefined, [], undefined, undefined));
        const before = nodesOf(result.current.threadGroups);

        // A live push is a freshly decoded page: every thread object is new, and one of them changed.
        composite.threads.page = (structuredClone(composite.threads.page) as { _id: string; status: string }[]).map((thread) =>
            thread._id === "c" ? { ...thread, status: "running" } : thread,
        ) as never;
        rerender();
        const after = nodesOf(result.current.threadGroups);

        expect(after.get("a")).toBe(before.get("a"));
        expect(after.get("b")).toBe(before.get("b"));
        expect(after.get("c")).not.toBe(before.get("c"));
        expect(after.get("c")?.status).toBe("running");
    });

    it("keeps every node when a rebuild changes nothing in them", () => {
        const collapsedGroups = new Set<GroupType>();
        const collapsedProjects = new Set<string>();
        const { rerender, result } = renderHook(() => useThreadGroups(collapsedGroups, collapsedProjects, "", "threads", undefined, [], undefined, undefined));
        const before = nodesOf(result.current.threadGroups);

        composite.threads.page = structuredClone(composite.threads.page);
        rerender();
        const after = nodesOf(result.current.threadGroups);

        expect([...after.keys()]).toStrictEqual([...before.keys()]);

        for (const [threadId, node] of after) {
            expect(node).toBe(before.get(threadId));
        }
    });

    it("compares with the list on screen, not with a render React threw away", async () => {
        const collapsedGroups = new Set<GroupType>();
        const collapsedProjects = new Set<string>();
        const harness: { abandon?: () => void; groups?: ReturnType<typeof groupsFor>; push?: () => void } = {};
        // A render that suspends here never commits: the transition that asked for it is thrown away.
        const never = new Promise<never>(() => {});
        const Pending = ({ abandon }: { abandon: boolean }) => {
            if (abandon) {
                use(never);
            }

            return null;
        };
        const List = () => {
            const { threadGroups } = useThreadGroups(collapsedGroups, collapsedProjects, "", "threads", undefined, [], undefined, undefined);

            // Only what commits is on screen.
            useLayoutEffect(() => {
                harness.groups = threadGroups;
            });

            return null;
        };
        const Host = () => {
            const [abandon, setAbandon] = useState(false);
            const [, setPush] = useState(0);

            useLayoutEffect(() => {
                harness.abandon = () => startTransition(() => setAbandon(true));
                harness.push = () => setPush((value) => value + 1);
            }, []);

            return (
                <Suspense fallback={null}>
                    <List />
                    <Pending abandon={abandon} />
                </Suspense>
            );
        };
        const { page } = composite.threads;

        render(<Host />);
        const before = nodesOf(harness.groups ?? []);

        // A push changes "c", and the only render that read it is thrown away...
        composite.threads.page = (structuredClone(page) as { _id: string; status: string }[]).map((thread) =>
            thread._id === "c" ? { ...thread, status: "running" } : thread,
        ) as never;
        await act(async () => {
            harness.abandon?.();
        });

        // ...then the next push brings "c" back as it is on screen: its row keeps its node.
        composite.threads.page = structuredClone(page);
        act(() => {
            harness.push?.();
        });
        const after = nodesOf(harness.groups ?? []);

        expect(after.get("c")?.status).toBe("active");
        expect(after.get("c")).toBe(before.get("c"));
        expect(after.get("a")).toBe(before.get("a"));
    });

    it("commits once per push: keeping the shared nodes adds no render to the screen", () => {
        const collapsedGroups = new Set<GroupType>();
        const collapsedProjects = new Set<string>();
        const commits = { count: 0 };
        const List = () => {
            useThreadGroups(collapsedGroups, collapsedProjects, "", "threads", undefined, [], undefined, undefined);

            useLayoutEffect(() => {
                commits.count += 1;
            });

            return null;
        };
        const { rerender } = render(<List />);

        expect(commits.count).toBe(1);

        composite.threads.page = (structuredClone(composite.threads.page) as { _id: string; status: string }[]).map((thread) =>
            thread._id === "c" ? { ...thread, status: "running" } : thread,
        ) as never;
        rerender(<List />);

        expect(commits.count).toBe(2);
    });

    it("compares an unchanged push once, and nothing on the renders after it", () => {
        const collapsedGroups = new Set<GroupType>();
        const collapsedProjects = new Set<string>();
        const { rerender, result } = renderHook(() => useThreadGroups(collapsedGroups, collapsedProjects, "", "threads", undefined, [], undefined, undefined));
        const before = nodesOf(result.current.threadGroups);

        // A live push that changes nothing: a fresh page, equal to the one on screen.
        composite.threads.page = structuredClone(composite.threads.page);
        shareCalls.count = 0;
        rerender();

        expect(shareCalls.count).toBe(1);

        // Renders after it bring no new build: nothing is compared again.
        shareCalls.count = 0;
        rerender();
        rerender();

        expect(shareCalls.count).toBe(0);

        const after = nodesOf(result.current.threadGroups);

        for (const [threadId, node] of after) {
            expect(node).toBe(before.get(threadId));
        }
    });

    it("compares a changed push once, not again in React's retry after it keeps the result", () => {
        const collapsedGroups = new Set<GroupType>();
        const collapsedProjects = new Set<string>();
        const { rerender, result } = renderHook(() => useThreadGroups(collapsedGroups, collapsedProjects, "", "threads", undefined, [], undefined, undefined));

        composite.threads.page = (structuredClone(composite.threads.page) as { _id: string; status: string }[]).map((thread) =>
            thread._id === "c" ? { ...thread, status: "running" } : thread,
        ) as never;
        shareCalls.count = 0;
        rerender();

        expect(shareCalls.count).toBe(1);
        expect(nodesOf(result.current.threadGroups).get("c")?.status).toBe("running");
    });
});

describe("the chats of one computer", () => {
    const off = runner.answer;
    const kid = { _creationTime: NOW, _id: "kid", createdAt: NOW, runner: "host", status: "running", title: "On the laptop" };
    const listedTitles = (): (string | undefined)[] => {
        const { result } = renderHook(() => useThreadGroups(new Set<GroupType>(), new Set<string>(), "", "threads", undefined, [], undefined, undefined));

        return result.current.threadGroups.flatMap((group) => group.threads.map((thread) => thread.title));
    };

    beforeEach(() => {
        state.isPlaceholderData = false;
        composite.relationships = [{ branchPoint: 0, branchType: "continuation", parentThreadId: "root", threadId: "kid" }] as never;
        runner.answer = { filter: "laptop", isPending: false, threadIds: new Set(["kid"]), threads: [kid] };
    });

    afterEach(() => {
        composite.relationships = [];
        runner.answer = off;
    });

    it("keeps the cloud chat a chat on that computer goes on from", () => {
        composite.threads.page = [
            { _creationTime: NOW, _id: "root", createdAt: NOW, status: "active", title: "Handed over" },
            { _creationTime: NOW, _id: "cloud", createdAt: NOW, status: "active", title: "Cloud only" },
        ] as never;

        expect(listedTitles()).toEqual(["Handed over"]);
    });

    it("lists that chat as a row of its own when the one it came from is past the page", () => {
        composite.threads.page = [];

        expect(listedTitles()).toEqual(["On the laptop"]);
    });
});

describe("search hits linked to a pull request", () => {
    afterEach(() => {
        composite.relationships = [];
    });

    it("lists a linked branch first as its own row, even under a parent the search also found, and only once", () => {
        // `child` is a branch of `parent`; both match, and only `child` is linked to the pull request.
        composite.relationships = [{ branchPoint: 0, parentThreadId: "parent", threadId: "child" }] as never;
        const searchResults = {
            page: [
                { _creationTime: NOW, _id: "parent", createdAt: NOW, status: "active", title: "Parent 42" },
                {
                    _creationTime: NOW,
                    _id: "child",
                    createdAt: NOW,
                    linkedPullRequest: { number: 42, repository: "octo/hello" },
                    status: "active",
                    title: "Branch",
                },
            ],
        };
        const { result } = renderHook(() => useThreadGroups(new Set<GroupType>(), new Set<string>(), "42", "threads", undefined, [], searchResults, undefined));
        const [group] = result.current.threadGroups;

        expect(group?.threads.map((thread) => thread.threadId)).toStrictEqual(["child", "parent"]);
        expect(group?.threads[0]?.linkedPullRequest).toStrictEqual({ number: 42, repository: "octo/hello" });
        expect(group?.threads[1]).toMatchObject({ children: [] });
    });
});

describe("a search that finds a sub-agent's chat", () => {
    it("lists it after the person's own, though it is newer and holds more matches", () => {
        const page = [
            { _creationTime: NOW, _id: "sub", createdAt: NOW, relevantMessages: [{}, {}], status: "active", tags: ["sub-agent"], title: "Sub-agent: invoice" },
            { _creationTime: NOW - 1000, _id: "own", createdAt: NOW - 1000, relevantMessages: [{}], status: "active", tags: ["chat"], title: "Invoice" },
        ];
        const { result } = renderHook(() =>
            useThreadGroups(new Set<GroupType>(), new Set<string>(), "invoice", "messages", undefined, [], undefined, { page } as never),
        );

        expect(result.current.threadGroups[0]?.threads.map((thread) => thread.threadId)).toStrictEqual(["own", "sub"]);
    });
});

describe("the order of linked search hits", () => {
    it("keeps the order the search gave them, newest link first, over the threads' own ages", () => {
        const linked = { number: 7, repository: "octo/hello" };
        const searchResults = {
            page: [
                {
                    _creationTime: NOW - 60_000,
                    _id: "older-thread",
                    createdAt: NOW - 60_000,
                    linkedPullRequest: linked,
                    status: "active",
                    title: "Linked last week",
                },
                { _creationTime: NOW, _id: "newer-thread", createdAt: NOW, linkedPullRequest: linked, status: "active", title: "Linked long ago" },
            ],
        };
        const { result } = renderHook(() => useThreadGroups(new Set<GroupType>(), new Set<string>(), "7", "threads", undefined, [], searchResults, undefined));

        expect(result.current.threadGroups[0]?.threads.map((thread) => thread.threadId)).toStrictEqual(["older-thread", "newer-thread"]);
    });
});

describe("collections", () => {
    const originalPage = composite.threads.page;
    const DAY = 86_400_000;
    const collection = { _id: "c1", color: "blue", createdAt: 1, name: "Release", updatedAt: 1 };
    const chat = (id: string, overrides: Record<string, unknown> = {}) => {
        return { _id: id, _creationTime: NOW, createdAt: NOW, status: "active", title: id, ...overrides };
    };
    const section = (view: ReturnType<typeof groupsFor>) => view.find((group) => group.groupType === "threadCollection");

    beforeEach(() => {
        state.isPlaceholderData = false;
        state.projects = [{ _id: "p1", createdAt: 1, title: "Work" }];
        state.projectsAnswered = true;
        Object.assign(boundaries, { sevenDaysAgo: NOW - 7 * DAY, thirtyDaysAgo: NOW - 30 * DAY, today: NOW - 6 * 3_600_000 });
        composite.threadCollections = [collection];
    });

    afterEach(() => {
        composite.threads.page = originalPage;
        composite.collectedThreads = [];
        composite.threadCollections = [];
        composite.relationships = [];
        Object.assign(boundaries, { sevenDaysAgo: 0, thirtyDaysAgo: 0, today: 0 });
    });

    it("shows a collected chat once, inside its collection, and in no other section", () => {
        composite.threads.page = [
            chat("a", { collectionId: "c1", projectId: "p1" }),
            chat("b", { awaitingInput: "question", collectionId: "c1" }),
            chat("c", { collectionId: "c1", status: "running" }),
            chat("loose"),
        ] as never;
        const view = groupsFor();
        const everywhere = view.flatMap((group) => group.threads.map((thread) => thread.threadId));

        expect(everywhere.filter((id) => id === "a")).toHaveLength(1);
        expect(everywhere.toSorted((x, y) => x.localeCompare(y))).toEqual(["a", "b", "c", "loose"]);
        const members = section(view)?.threads.map((thread) => thread.threadId) ?? [];

        expect(members.toSorted((x, y) => x.localeCompare(y))).toEqual(["a", "b", "c"]);
        expect(view.some((group) => group.groupType === "needsYou" || group.groupType === "working")).toBe(false);
        expect(titles(view, "Work")).toEqual([]);
    });

    it("keeps every chat of a collection under a category filter, so what its Archive all acts on is what it lists", () => {
        composite.threads.page = [
            chat("a", { category: "work", collectionId: "c1" }),
            chat("b", { collectionId: "c1" }),
            chat("other", { category: "play" }),
            chat("loose"),
        ] as never;
        const { result } = renderHook(() => useThreadGroups(new Set<GroupType>(), new Set<string>(), "", "threads", "work", [], undefined, undefined));
        const view = result.current.threadGroups;
        const members = section(view)?.threads.map((thread) => thread.threadId) ?? [];

        expect(members.toSorted((x, y) => x.localeCompare(y))).toEqual(["a", "b"]);
        expect(titles(view, "Today")).toBeUndefined();
    });

    it("keeps a collected chat's project: nothing about the collection moves it", () => {
        composite.threads.page = [chat("a", { collectionId: "c1", projectId: "p1" })] as never;

        expect(section(groupsFor())?.threads[0]?.projectId).toBe("p1");
    });

    it("brings a member that sits past the page, once, and ignores the page's own copy of it", () => {
        composite.threads.page = [chat("a", { collectionId: "c1" })] as never;
        composite.collectedThreads = [chat("a", { collectionId: "c1" }), chat("far", { collectionId: "c1", createdAt: 5 })];

        const members = section(groupsFor())?.threads.map((thread) => thread.threadId) ?? [];

        expect(members.toSorted((x, y) => x.localeCompare(y))).toEqual(["a", "far"]);
    });

    it("leaves a chat ungrouped when its collection is not known", () => {
        composite.threads.page = [chat("a", { collectionId: "gone" })] as never;
        const view = groupsFor();

        expect(section(view)?.threads).toEqual([]);
        expect(titles(view, "Today")).toEqual(["a"]);
    });

    it("shows an empty collection, so a thread can be dropped on it", () => {
        composite.threads.page = [chat("loose")] as never;

        expect(section(groupsFor())).toMatchObject({ collection: { archivedCount: 0, id: "c1" }, threads: [], title: "Release" });
    });

    it("sends an archived member to Archived and keeps count of it, and keeps a snoozed one inside, last", () => {
        composite.threads.page = [
            chat("live", { collectionId: "c1", lastReplyAt: NOW - 1000 }),
            chat("sleeping", { collectionId: "c1", lastReplyAt: NOW, snoozedUntil: Date.now() + 3_600_000 }),
            chat("done", { collectionId: "c1", status: "archived" }),
        ] as never;
        const view = groupsFor();

        expect(section(view)?.threads.map((thread) => thread.threadId)).toEqual(["live", "sleeping"]);
        expect(section(view)?.collection?.archivedCount).toBe(1);
        expect(titles(view, "Archived")).toEqual(["done"]);
        expect(view.some((group) => group.groupType === "snoozed")).toBe(false);
    });

    it("reads the most urgent state, and how many chats wait on the person", () => {
        composite.threads.page = [
            chat("a", { awaitingInput: "question", collectionId: "c1" }),
            chat("b", { awaitingInput: "approval", collectionId: "c1" }),
            chat("c", { collectionId: "c1", status: "running" }),
        ] as never;

        expect(section(groupsFor())?.collection).toMatchObject({ status: "needsYou", waiting: 2 });
    });

    it("counts a run that also asks as working, and a running continuation as its root's work", () => {
        composite.threads.page = [chat("a", { awaitingInput: "question", collectionId: "c1", status: "running" }), chat("kid", { status: "running" })] as never;
        composite.relationships = [{ branchPoint: 0, branchType: "continuation", parentThreadId: "a", threadId: "kid" }] as never;

        expect(section(groupsFor())?.collection).toMatchObject({ status: "working", waiting: 0 });
    });

    it("does not read the open chat's reply as unread", () => {
        composite.threads.page = [chat("a", { collectionId: "c1", lastReplyAt: 10, lastViewedAt: 5 })] as never;

        expect(section(groupsFor())?.collection?.status).toBe("unread");
        expect(section(groupsFor([], "a"))?.collection?.status).toBe("idle");
    });

    it("shows no status while the list is the stored copy, whose read state is missing", () => {
        state.isPlaceholderData = true;
        composite.threads.page = [chat("a", { collectionId: "c1", lastReplyAt: 10 })] as never;
        const header = section(groupsFor())?.collection;

        expect(header).toBeDefined();
        expect(header?.status).toBeUndefined();
        expect(header?.waiting).toBeUndefined();
    });

    it("tolerates a stored copy that has no collections at all", () => {
        state.isPlaceholderData = true;
        const { collectedThreads, threadCollections } = composite;

        Object.assign(composite, { collectedThreads: undefined, threadCollections: undefined });

        try {
            composite.threads.page = [chat("a", { collectionId: "c1" })] as never;

            expect(section(groupsFor())).toBeUndefined();
        } finally {
            Object.assign(composite, { collectedThreads, threadCollections });
        }
    });

    it("sits after Working and before the projects, pinned collections first", () => {
        composite.threadCollections = [
            collection,
            { _id: "c2", color: "red", createdAt: 2, name: "Pinned one", pinnedAt: 9, updatedAt: 2 },
            { _id: "c3", color: "green", createdAt: 3, name: "Busy", updatedAt: 3 },
        ];
        composite.threads.page = [
            chat("w", { status: "running" }),
            chat("x", { collectionId: "c1", createdAt: 1, lastReplyAt: NOW - 5000 }),
            chat("y", { collectionId: "c3", createdAt: 1, lastReplyAt: NOW - 100 }),
            chat("z", { collectionId: "c2", createdAt: 1, lastReplyAt: NOW - 9000 }),
            chat("loose", { projectId: "p1" }),
        ] as never;

        expect(groupsFor().map((group) => group.title)).toEqual(["Working", "Pinned one", "Busy", "Release", "Work"]);
    });

    it("raises none of it in a search: results stay flat", () => {
        composite.threads.page = [chat("a", { collectionId: "c1" })] as never;
        const { result } = renderHook(() =>
            useThreadGroups(new Set<GroupType>(), new Set<string>(), "a", "threads", undefined, [], { page: composite.threads.page }, undefined),
        );

        expect(result.current.threadGroups.map((group) => group.title)).toEqual(["Search Results (1)"]);
    });
});
