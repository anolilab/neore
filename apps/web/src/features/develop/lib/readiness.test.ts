import { describe, expect, it } from "vitest";

import type { Standing } from "./readiness";
import { baseStanding, bothUnresolved, checksStanding, overallStanding, reviewsStanding, unresolvedOf } from "./readiness";

const read = <T>(answer: T | undefined) => {
    return { answer, loading: false };
};

const checks = (state: "failing" | "none" | "passing" | "pending", complete = true) => read({ rollup: { complete, state } });
const reviews = (approvals: number, changesRequested: number, complete = true, earlierApprovals = 0, undatedApprovals = 0) =>
    read({ approvals, changesRequested, complete, earlierApprovals, undatedApprovals });
const threads = (count: number, complete = true) => read({ complete, count });

describe("the rows of the readiness card", () => {
    it.each<[string, Standing, Standing]>([
        ["passing checks", checksStanding(checks("passing")), "ready"],
        ["failing checks, even in a cut list", checksStanding(checks("failing", false)), "blocked"],
        ["running checks", checksStanding(checks("pending")), "waiting"],
        ["passing checks in a cut list", checksStanding(checks("passing", false)), "unread"],
        ["checks the account may not list", checksStanding(checks("none", false)), "unread"],
        ["no checks at all", checksStanding(checks("none")), "note"],
        ["checks that could not be read", checksStanding(read(undefined)), "unread"],
        ["an approval", reviewsStanding(reviews(1, 0), threads(0)), "ready"],
        ["a request for changes beside an approval", reviewsStanding(reviews(1, 1), read(undefined)), "blocked"],
        ["an approval with reviews left unread", reviewsStanding(reviews(1, 0, false), threads(0)), "unread"],
        ["an approval with an unresolved thread", reviewsStanding(reviews(1, 0), threads(2)), "attention"],
        ["an approval with threads still being read", reviewsStanding(reviews(1, 0), { answer: undefined, loading: true }), "loading"],
        ["an approval with threads that could not be read", reviewsStanding(reviews(1, 0), read(undefined)), "unread"],
        ["an approval with only the first threads read", reviewsStanding(reviews(1, 0), threads(0, false)), "unread"],
        ["an approval of an earlier commit only", reviewsStanding(reviews(0, 0, true, 1), threads(0)), "attention"],
        ["an approval of a commit the host does not name", reviewsStanding(reviews(0, 0, true, 0, 1), threads(0)), "attention"],
        ["an approval of this commit beside an earlier one", reviewsStanding(reviews(1, 0, true, 1), threads(0)), "ready"],
        ["no review", reviewsStanding(reviews(0, 0), threads(0)), "note"],
        ["reviews that could not be read", reviewsStanding(read(undefined), threads(0)), "unread"],
        ["a clean merge, up to date", baseStanding(read("clean"), read(0)), "ready"],
        ["a clean merge, behind", baseStanding(read("clean"), read(3)), "attention"],
        ["a clean merge with an unread comparison", baseStanding(read("clean"), read(undefined)), "unread"],
        ["a conflict", baseStanding(read("conflicting"), read(undefined)), "blocked"],
        ["a branch the rules want up to date", baseStanding(read("behind"), read(undefined)), "waiting"],
        ["a merge the host has not worked out", baseStanding(read("unknown"), read(0)), "unread"],
        ["a merge state that could not be read", baseStanding(read(undefined), read(0)), "unread"],
    ])("%s", (_name, standing, expected) => {
        expect(standing).toBe(expected);
    });

    it("counts unresolved threads only among the pages read, and says when more are left", () => {
        const page = { hasMore: false, status: "ok", threads: [{ isResolved: false }, { isResolved: true }] };

        expect(unresolvedOf(undefined)).toBeUndefined();
        expect(unresolvedOf([{ status: "host_error" }])).toBeUndefined();
        expect(unresolvedOf([page])).toStrictEqual({ complete: true, count: 1 });
        expect(unresolvedOf([{ ...page, hasMore: true }])).toStrictEqual({ complete: false, count: 1 });
        expect(unresolvedOf([page, { status: "rate_limited" }])).toStrictEqual({ complete: false, count: 1 });
    });
});

it("counts the threads in files and in the conversation together, and knows neither while one is unread", () => {
    expect(bothUnresolved({ complete: true, count: 1 }, { complete: false, count: 2 })).toStrictEqual({ complete: false, count: 3 });
    expect(bothUnresolved({ complete: true, count: 0 }, undefined)).toBeUndefined();
});

describe(overallStanding, () => {
    const clean = { draft: false, state: "clean" as const };

    it.each<[ReadonlyArray<Standing>, Parameters<typeof overallStanding>[1], Standing]>([
        [["ready", "note", "ready"], clean, "ready"],
        [["ready", "unread", "ready"], clean, "unread"],
        [["ready", "loading", "ready"], clean, "loading"],
        [["unread", "blocked", "ready"], clean, "blocked"],
        [["ready", "ready", "ready"], { draft: false, state: "blocked" }, "waiting"],
        [["ready", "ready", "ready"], { draft: true, state: "clean" }, "waiting"],
        [["ready", "blocked", "ready"], { draft: true, state: "clean" }, "blocked"],
    ])("%j on %j is %s", (rows, host, expected) => {
        expect(overallStanding(rows, host)).toBe(expected);
    });
});
