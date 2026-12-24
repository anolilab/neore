import { describe, expect, it } from "vitest";

import { STACK_MERGE_MAX, stackChange, stackLanding } from "./stack-merge";
import type { ConfirmedStack, PullRequestStack, StackMember } from "./types";

const open = (number: number, extra: Partial<StackMember> = {}): StackMember => {
    return { draft: false, headSha: `head${String(number)}`, number, state: "open", title: "", ...extra };
};

const stack = (members: StackMember[]): PullRequestStack => {
    return { baseBranch: "main", baseSha: "base1", members, number: 9 };
};

const THREE = stack([open(1), open(2), open(3)]);

const confirmed = (numbers: number[], extra: Partial<ConfirmedStack> = {}): ConfirmedStack => {
    return {
        baseBranch: "main",
        baseSha: "base1",
        pullRequests: numbers.map((number) => {
            return { headSha: `head${String(number)}`, number };
        }),
        stackNumber: 9,
        ...extra,
    };
};

describe("stackLanding", () => {
    it("lands the pull request and every open one below it, from the bottom up, and none above", () => {
        expect(stackLanding(THREE, 2)).toEqual({ landing: [open(1), open(2)], status: "ok" });
    });

    it("leaves out the ones below that have merged already", () => {
        expect(stackLanding(stack([open(1, { state: "merged" }), open(2), open(3)]), 3)).toEqual({ landing: [open(2), open(3)], status: "ok" });
    });

    it.each([
        ["a draft among the ones that land", stack([open(1, { draft: true }), open(2)]), 2, "draft"],
        ["a closed one below", stack([open(1, { state: "closed" }), open(2)]), 2, "closed_below"],
        ["a pull request that is not open", stack([open(1), open(2, { state: "merged" })]), 2, "not_open"],
        ["a pull request not in the stack", THREE, 7, "not_member"],
        ["more than one merge may land", stack(Array.from({ length: STACK_MERGE_MAX + 1 }, (_, index) => open(index + 1))), STACK_MERGE_MAX + 1, "too_many"],
    ])("refuses %s", (_name, current, number, problem) => {
        expect(stackLanding(current, number)).toEqual({ problem, status: "refused" });
    });

    it("does not refuse a draft above the pull request merged: it does not land", () => {
        expect(stackLanding(stack([open(1), open(2), open(3, { draft: true })]), 2)).toMatchObject({ status: "ok" });
    });
});

describe("stackChange", () => {
    it("passes the stack the person confirmed, unchanged", () => {
        expect(stackChange(THREE, 3, confirmed([1, 2, 3]))).toBeUndefined();
    });

    it.each([
        ["no stack any more", null, confirmed([1, 2, 3]), "not_stacked"],
        ["another stack", { ...THREE, number: 10 }, confirmed([1, 2, 3]), "membership"],
        ["a retargeted base", { ...THREE, baseBranch: "release" }, confirmed([1, 2, 3]), "base_moved"],
        ["a base that moved on", { ...THREE, baseSha: "base2" }, confirmed([1, 2, 3]), "base_moved"],
        ["a base commit never confirmed", THREE, confirmed([1, 2, 3], { baseSha: "" }), "base_moved"],
        ["a new member below", stack([open(0), open(1), open(2), open(3)]), confirmed([1, 2, 3]), "membership"],
        ["a member taken out", stack([open(1), open(3)]), confirmed([1, 2, 3]), "membership"],
        ["the order changed", stack([open(2), open(1), open(3)]), confirmed([1, 2, 3]), "membership"],
        ["a confirmed list that leaves one out", THREE, confirmed([2, 3]), "membership"],
        ["a head that moved below", stack([open(1, { headSha: "new" }), open(2), open(3)]), confirmed([1, 2, 3]), "head_moved"],
        ["a member that turned draft", stack([open(1), open(2, { draft: true }), open(3)]), confirmed([1, 2, 3]), "draft"],
    ])("refuses %s", (_name, current, list, change) => {
        expect(stackChange(current, 3, list)).toBe(change);
    });

    it("refuses a member that merged meanwhile: what lands is no longer the list that was confirmed", () => {
        expect(stackChange(stack([open(1, { state: "merged" }), open(2), open(3)]), 3, confirmed([1, 2, 3]))).toBe("membership");
    });
});
