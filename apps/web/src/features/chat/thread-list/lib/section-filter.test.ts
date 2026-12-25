import { describe, expect, it } from "vitest";

import type { BranchNode, GroupType, ThreadGroup } from "../types";
import { ancestorsOf, countSections, filterGroupsBySection, groupsToOpenOnPick, nextSectionFilter, sanitizeSectionFilter } from "./section-filter";

const node = (threadId: string, children: BranchNode[] = []): BranchNode => {
    return { branchPoint: 0, branchType: "root", children, createdAt: 0, depth: 0, status: "idle", threadId, title: threadId };
};

const group = (groupType: GroupType, threads: BranchNode[], isCollapsed = false): ThreadGroup => {
    return { groupType, isCollapsed, threads, title: groupType };
};

const needsYou = group("needsYou", [node("n1")]);
const toReview = group("toReview", [node("r1")]);
const working = group("working", [node("w1"), node("w2")]);
const pinned = group("pinned", [node("p1")]);
const today = group("today", [node("t1"), node("t2"), node("t3")]);
const snoozed = group("snoozed", [node("s1")]);
const archived = group("archived", [node("a1", [node("a1-child")]), node("a2")], true);
const groups = [needsYou, toReview, working, pinned, today, snoozed, archived];

describe("sanitizeSectionFilter", () => {
    it("keeps known keys in bar order and falls back to Active for anything else", () => {
        expect(sanitizeSectionFilter(["archived", "snoozed", "bogus"])).toEqual(["snoozed", "archived"]);
        expect(sanitizeSectionFilter([])).toEqual(["active"]);
        expect(sanitizeSectionFilter(["bogus"])).toEqual(["active"]);
        // A choice saved while the bar still offered Working: running chats are part of Active.
        expect(sanitizeSectionFilter(["working"])).toEqual(["active"]);
        // So with Needs you, which is a group at the top of Active and no section of its own: alone it is Active, mixed only that key goes.
        expect(sanitizeSectionFilter(["needsYou"])).toEqual(["active"]);
        expect(sanitizeSectionFilter(["needsYou", "archived"])).toEqual(["archived"]);
        expect(sanitizeSectionFilter("archived")).toEqual(["active"]);
        expect(sanitizeSectionFilter(undefined)).toEqual(["active"]);
    });
});

describe("nextSectionFilter", () => {
    it("shows only the clicked section on a plain click", () => {
        expect(nextSectionFilter(["active", "snoozed"], "archived", false)).toEqual(["archived"]);
    });

    it("adds and removes a section on a shift-click, in bar order", () => {
        expect(nextSectionFilter(["archived"], "active", true)).toEqual(["active", "archived"]);
        expect(nextSectionFilter(["active", "archived"], "archived", true)).toEqual(["active"]);
    });

    it("never leaves the filter empty", () => {
        expect(nextSectionFilter(["snoozed"], "snoozed", true)).toEqual(["snoozed"]);
    });
});

describe("countSections", () => {
    it("counts threads per section, with Needs you, To review and Working inside Active", () => {
        expect(countSections(groups)).toEqual({ active: 1 + 1 + 2 + 1 + 3, archived: 2, snoozed: 1 });
    });
});

describe("ancestorsOf", () => {
    it("names the threads above one in its tree, root first, and nothing for a thread elsewhere", () => {
        const tree = node("r", [node("b", [node("leaf")])]);

        expect(ancestorsOf(tree, "leaf")).toEqual(["r", "b"]);
        expect(ancestorsOf(tree, "r")).toEqual([]);
        expect(ancestorsOf(tree, "elsewhere")).toBeUndefined();
    });
});

describe("filterGroupsBySection", () => {
    it("shows Active as everything but Snoozed and Archived, with what waits, what is unread and what is running", () => {
        expect(filterGroupsBySection(groups, ["active"], undefined)).toEqual([needsYou, toReview, working, pinned, today]);
    });

    it("passes unchanged groups through as the same objects", () => {
        const [first, second] = filterGroupsBySection(groups, ["active"], undefined);

        expect(first).toBe(needsYou);
        expect(second).toBe(toReview);
    });

    it("shows one derived section alone, collapsed or not as its own chevron left it", () => {
        const shown = filterGroupsBySection(groups, ["archived"], undefined);

        expect(shown).toEqual([archived]);
    });

    it("shows several sections at once", () => {
        expect(filterGroupsBySection(groups, ["snoozed", "archived"], undefined)).toEqual([snoozed, archived]);
    });

    it("names the collapsed groups a pick newly shows, every one of them, and none it already showed", () => {
        const collapsedSnoozed = group("snoozed", [node("s1")], true);
        const all = [working, collapsedSnoozed, archived, today];

        expect(groupsToOpenOnPick(all, ["snoozed", "archived"])).toEqual([collapsedSnoozed, archived]);
        expect(groupsToOpenOnPick(all, ["snoozed"])).toEqual([collapsedSnoozed]);
        expect(groupsToOpenOnPick(all, [])).toEqual([]);
    });

    it("leaves a collapsed date group under Active as the person left it", () => {
        const collapsedToday = group("today", [node("t1")], true);

        expect(filterGroupsBySection([collapsedToday], ["active", "archived"], undefined)).toEqual([collapsedToday]);
    });

    it("keeps the open thread visible in a hidden group, cut to its own root and open", () => {
        const shown = filterGroupsBySection(groups, ["active"], "a1-child");
        const kept = shown.find((candidate) => candidate.groupType === "archived");

        expect(kept?.isCollapsed).toBe(false);
        expect(kept?.keepsOpenThread).toBe(true);
        expect(kept?.threads.map((thread) => thread.threadId)).toEqual(["a1"]);
        expect(shown.map((candidate) => candidate.groupType)).toEqual(["needsYou", "toReview", "working", "pinned", "today", "archived"]);
    });

    it("hides a hidden group the open thread is not in", () => {
        expect(filterGroupsBySection(groups, ["active"], "t1").map((candidate) => candidate.groupType)).toEqual([
            "needsYou",
            "toReview",
            "working",
            "pinned",
            "today",
        ]);
    });
});
