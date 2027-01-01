import { describe, expect, it } from "vitest";

import type { Standing } from "./readiness";
import { baseStanding, checksStanding, overallStanding, reviewsStanding } from "./readiness";

const read = <T>(answer: T | undefined) => {
    return { answer, loading: false };
};

const checks = (state: "failing" | "none" | "passing" | "pending", complete = true) => read({ rollup: { complete, state } });
const reviews = (approvals: number, changesRequested: number, complete = true, earlierApprovals = 0, undatedApprovals = 0) =>
    read({ approvals, changesRequested, complete, earlierApprovals, undatedApprovals });

describe("the rows of the readiness card", () => {
    it.each<[string, Standing, Standing]>([
        ["passing checks", checksStanding(checks("passing")), "ready"],
        ["failing checks, even in a cut list", checksStanding(checks("failing", false)), "blocked"],
        ["running checks", checksStanding(checks("pending")), "waiting"],
        ["passing checks in a cut list", checksStanding(checks("passing", false)), "unread"],
        ["checks the account may not list", checksStanding(checks("none", false)), "unread"],
        ["no checks at all", checksStanding(checks("none")), "note"],
        ["checks that could not be read", checksStanding(read(undefined)), "unread"],
        ["an approval", reviewsStanding(reviews(1, 0)), "ready"],
        ["reviews still being read", reviewsStanding({ answer: undefined, loading: true }), "loading"],
        ["a request for changes beside an approval", reviewsStanding(reviews(1, 1)), "blocked"],
        ["an approval with reviews left unread", reviewsStanding(reviews(1, 0, false)), "unread"],
        ["an approval of an earlier commit only", reviewsStanding(reviews(0, 0, true, 1)), "attention"],
        ["an approval of a commit the host does not name", reviewsStanding(reviews(0, 0, true, 0, 1)), "attention"],
        ["an approval of this commit beside an earlier one", reviewsStanding(reviews(1, 0, true, 1)), "ready"],
        ["no review", reviewsStanding(reviews(0, 0)), "note"],
        ["reviews that could not be read", reviewsStanding(read(undefined)), "unread"],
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
