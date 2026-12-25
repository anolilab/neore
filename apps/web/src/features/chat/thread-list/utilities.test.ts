import { describe, expect, it } from "vitest";

import type { BranchNode, GroupType, ThreadGroup } from "./types";
import {
    buildMatchSnippet,
    getGroupType,
    isDragBlocked,
    isGroupFullySelected,
    isInPlaceholderGroup,
    selectedPinnedThreadIds,
    selectThreadIdsByDate,
} from "./utilities";

describe("getGroupType", () => {
    it("should return groupType when available", () => {
        const group = { groupType: "pinned" as GroupType, title: "Anything" } as ThreadGroup;

        expect(getGroupType(group)).toBe("pinned");
    });

    it("should prefer groupType over title match", () => {
        const group = { groupType: "today" as GroupType, title: "Archived" } as ThreadGroup;

        expect(getGroupType(group)).toBe("today");
    });

    it("should return 'project' when projectId is set", () => {
        const group = { projectId: "proj_123", title: "My Project" } as ThreadGroup;

        expect(getGroupType(group)).toBe("project");
    });

    describe("title-based fallback", () => {
        const cases: [string, GroupType][] = [
            ["Archived", "archived"],
            ["Last 7 days", "last7days"],
            ["Last month", "lastMonth"],
            ["Pinned", "pinned"],
            ["Temporary", "temporary"],
            ["Today", "today"],
        ];

        for (const [title, expected] of cases) {
            it(`should return '${expected}' for title '${title}'`, () => {
                const group = { title } as ThreadGroup;

                expect(getGroupType(group)).toBe(expected);
            });
        }

        it("should return 'older' for unknown titles", () => {
            expect(getGroupType({ title: "Unknown" } as ThreadGroup)).toBe("older");
            expect(getGroupType({ title: "" } as ThreadGroup)).toBe("older");
            expect(getGroupType({ title: "Custom Group" } as ThreadGroup)).toBe("older");
        });
    });
});

describe("isGroupFullySelected", () => {
    it("should return true when all threads are selected", () => {
        const groupIds = ["a", "b", "c"];
        const selected = new Set(["a", "b", "c", "d"]);

        expect(isGroupFullySelected(groupIds, selected)).toBe(true);
    });

    it("should return false when some threads are not selected", () => {
        const groupIds = ["a", "b", "c"];
        const selected = new Set(["a", "b"]);

        expect(isGroupFullySelected(groupIds, selected)).toBe(false);
    });

    it("should return false for empty group", () => {
        expect(isGroupFullySelected([], new Set(["a"]))).toBe(false);
    });

    it("should return false when no threads are selected", () => {
        expect(isGroupFullySelected(["a", "b"], new Set())).toBe(false);
    });

    it("should return true for single thread group when selected", () => {
        expect(isGroupFullySelected(["a"], new Set(["a"]))).toBe(true);
    });
});

describe(buildMatchSnippet, () => {
    it("centres the excerpt on the match and marks both cuts", () => {
        const text = `${"a ".repeat(50)}needle${" b".repeat(50)}`;

        expect(buildMatchSnippet(text, "NEEDLE", 4)).toBe("…a a needle b b…");
    });

    it("centres on a quoted phrase, not on its quotation marks", () => {
        expect(buildMatchSnippet(`${"a ".repeat(50)}go live${" b".repeat(50)}`, 'launch "go live"', 4)).toBe("…a a go live b b…");
    });

    it("keeps short text whole and collapses whitespace", () => {
        expect(buildMatchSnippet("find\n  the needle", "needle")).toBe("find the needle");
    });

    it("falls back to the start when the query is not verbatim", () => {
        expect(buildMatchSnippet("abcdefghij", "zzz", 2)).toBe("abcd…");
    });
});

describe("selectThreadIdsByDate", () => {
    // Local midnight, so the day boundaries match what the date inputs mean.
    const at = (year: number, month: number, day: number, hour = 12) => new Date(year, month - 1, day, hour).getTime();
    const thread = (threadId: string, lastActive: number, extra: { isPinned?: boolean } = {}) => {
        return {
            createdAt: lastActive,
            isPinned: extra.isPinned,
            threadId,
        };
    };

    it("selects threads active on or before the to day, including its last moment", () => {
        const threads = [thread("early", at(2026, 10, 1)), thread("edge", at(2026, 10, 15, 23)), thread("late", at(2026, 10, 16, 0))];

        expect(selectThreadIdsByDate(threads, { from: "", to: "2026-10-15" })).toEqual(["early", "edge"]);
    });

    it("treats from as the start of its day and to as inclusive", () => {
        const threads = [
            thread("before", at(2026, 10, 9, 23)),
            thread("first", at(2026, 10, 10, 0)),
            thread("last", at(2026, 10, 12, 23)),
            thread("after", at(2026, 10, 13, 0)),
        ];

        expect(selectThreadIdsByDate(threads, { from: "2026-10-10", to: "2026-10-12" })).toEqual(["first", "last"]);
    });

    it("parses the day as local time, not UTC", () => {
        // 00:30 local on the 10th is the 9th in UTC for any zone east of UTC; the local day must still hold it.
        const threads = [thread("start", at(2026, 10, 10, 0))];

        expect(selectThreadIdsByDate(threads, { from: "2026-10-10", to: "" })).toEqual(["start"]);
    });

    it("uses the latest message activity, as the date groups do, and never updatedAt", () => {
        const threads = [
            { createdAt: at(2026, 1, 1), lastReplyAt: at(2026, 10, 18), threadId: "old-but-replied" },
            { createdAt: at(2026, 1, 1), lastUserMessageAt: at(2026, 10, 19), threadId: "old-but-asked" },
            { createdAt: at(2026, 10, 18), threadId: "new-but-idle" },
            { createdAt: at(2026, 1, 1), threadId: "only-organised", updatedAt: at(2026, 10, 20) },
        ];

        expect(selectThreadIdsByDate(threads, { from: "2026-10-01", to: "" })).toEqual(["old-but-replied", "old-but-asked", "new-but-idle"]);
        expect(selectThreadIdsByDate(threads, { from: "", to: "2026-03-01" })).toEqual(["only-organised"]);
    });

    it("skips pinned threads", () => {
        const october = at(2026, 10, 1);
        const threads = [thread("pinned", october, { isPinned: true }), thread("plain", october)];

        expect(selectThreadIdsByDate(threads, { from: "", to: "2026-10-31" })).toEqual(["plain"]);
    });

    it("selects nothing when neither bound is set", () => {
        const threads = [thread("a", at(2026, 10, 1))];

        expect(selectThreadIdsByDate(threads, { from: "", to: "" })).toEqual([]);
    });
});

describe("isInPlaceholderGroup", () => {
    const groups = [
        { isPlaceholder: true, threads: [{ threadId: "held" }], title: "Projects" },
        { threads: [{ threadId: "free" }], title: "Today" },
    ] as unknown as ThreadGroup[];

    it("flags threads of a placeholder group only, so a drag from or onto them is ignored", () => {
        expect(isInPlaceholderGroup(groups, "held")).toBe(true);
        expect(isInPlaceholderGroup(groups, "free")).toBe(false);
        expect(isInPlaceholderGroup(groups, "project-p1")).toBe(false);
    });
});

describe("isDragBlocked", () => {
    const groups = [
        { isPlaceholder: true, threads: [{ threadId: "held" }], title: "Projects" },
        { threads: [{ threadId: "a" }, { threadId: "b" }], title: "Today" },
    ] as unknown as ThreadGroup[];

    it("blocks every drag while the list is the stored placeholder, so no order is sent", () => {
        expect(isDragBlocked(groups, true, "a", "b")).toBe(true);
    });

    it("lets live data be reordered, except in or onto a stand-in group", () => {
        expect(isDragBlocked(groups, false, "a", "b")).toBe(false);
        expect(isDragBlocked(groups, false, "held", "b")).toBe(true);
        expect(isDragBlocked(groups, false, "a", "held")).toBe(true);
    });

    it("lets a chat be dragged out of To review, but not reordered in it or dropped onto it", () => {
        const review = [
            ...groups,
            { canDragOut: true, groupType: "toReview", isPlaceholder: true, threads: [{ threadId: "r1" }, { threadId: "r2" }], title: "To review" },
        ] as ThreadGroup[];

        expect(isDragBlocked(review, false, "r1", "project-p1")).toBe(false);
        expect(isDragBlocked(review, false, "r1", "r2")).toBe(true);
        expect(isDragBlocked(review, false, "a", "r1")).toBe(true);
    });

    it("blocks every drag in a search group with a linked hit, since a drop saves the whole group's order", () => {
        const searched = [
            {
                threads: [{ linkedPullRequest: { number: 7, repository: "octo/hello" }, threadId: "linked" }, { threadId: "a" }, { threadId: "b" }],
                title: "Search",
            },
        ] as unknown as ThreadGroup[];

        expect(isDragBlocked(searched, false, "a", "linked")).toBe(true);
        expect(isDragBlocked(searched, false, "linked", "a")).toBe(true);
        // Two ordinary rows too: the drop would save the linked hit's search place with them.
        expect(isDragBlocked(searched, false, "a", "b")).toBe(true);
    });
});

describe("selectedPinnedThreadIds", () => {
    const node = (threadId: string, isPinned: boolean, children: BranchNode[] = []) => ({ children, isPinned, threadId }) as unknown as BranchNode;
    const group = (...threads: BranchNode[]) => ({ isCollapsed: true, threads }) as unknown as ThreadGroup;

    it("returns only the selected chats that are pinned", () => {
        const groups = [group(node("a", true), node("b", false), node("c", true))];

        expect(selectedPinnedThreadIds(groups, new Set(["a", "b"]))).toStrictEqual(["a"]);
    });

    it("finds a pinned chat in a collapsed group and among branches, and lists a chat shown twice once", () => {
        const groups = [group(node("a", false, [node("branch", true)])), group(node("branch", true))];

        expect(selectedPinnedThreadIds(groups, new Set(["branch"]))).toStrictEqual(["branch"]);
    });

    it("keeps a selected pinned chat the groups no longer show, as after a changed search", () => {
        const shown = [group(node("b", true))];

        expect(selectedPinnedThreadIds(shown, new Set(["a", "b"]), ["a", "b", "c"])).toStrictEqual(["a", "b"]);
    });

    it("returns nothing when no selected chat is pinned", () => {
        const pinnedNotSelected = [group(node("a", true))];
        const selectedNotPinned = [group(node("a", false))];

        expect(selectedPinnedThreadIds(pinnedNotSelected, new Set(["z"]))).toStrictEqual([]);
        expect(selectedPinnedThreadIds(selectedNotPinned, new Set(["a"]))).toStrictEqual([]);
    });
});
