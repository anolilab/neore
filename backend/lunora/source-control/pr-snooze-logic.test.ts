import { describe, expect, it } from "vitest";

import type { PullRequestSnoozeState } from "./pr-snooze-logic";
import { decideSnooze, FIRST_LOOK_GRACE_MS } from "./pr-snooze-logic";
import type { PullRequestObservation } from "./pr-watch-logic";

/** Not a whole second, as the host's times are. */
const SINCE = 1_700_000_000_400;

const read = (extra: Partial<PullRequestObservation> = {}): PullRequestObservation => {
    return {
        approvals: "",
        checks: "pending",
        checksSettled: false,
        failingCheckNames: [],
        headSha: "sha-1",
        mergeable: "clean",
        reviews: [],
        state: "open",
        updatedAt: SINCE - 60_000,
        watcherLogin: "me",
        ...extra,
    };
};

const seen: PullRequestSnoozeState = { approvals: "", checks: "running", conflicting: false, headSha: "sha-1", reviewAt: 0, since: SINCE };
const passed = { checks: "passing", checksSettled: true } as const;
const failed = { checks: "failing", checksSettled: true } as const;
const failing = { checks: "failing", checksSettled: false } as const;
const review = (authorLogin: string, submittedAt: number) => {
    return { reviews: [{ authorLogin, id: String(submittedAt), submittedAt }] };
};

describe("a look after the first", () => {
    it.each<[string, Partial<PullRequestObservation>, string]>([
        ["a new commit", { headSha: "sha-2" }, "commit"],
        ["a conflict that appears", { mergeable: "conflicting" }, "conflict"],
        ["checks that finish well", passed, "checks_passed"],
        ["checks that finish badly", failed, "checks_failed"],
        ["a check that fails while others run", failing, "checks_failed"],
        ["a review by someone else", review("bob", 1), "review"],
        ["an approval that is taken back or given", { approvals: "bob:approved" }, "review"],
        ["a comment by someone else", { noteAt: SINCE + 60_000 }, "comment"],
        ["a merge", { state: "merged" }, "merged"],
        ["a close", { state: "closed" }, "closed"],
    ])("ends the snooze for %s", (_name, observed, reason) => {
        expect(decideSnooze(seen, read(observed))).toEqual({ action: "wake", reason });
    });

    it.each<[string, Partial<PullRequestSnoozeState>, Partial<PullRequestObservation>]>([
        ["nothing at all", {}, {}],
        ["a label, which moves only the host's own time", {}, { updatedAt: SINCE + 60_000 }],
        ["checks that merely start", { checks: "passed" }, {}],
        ["a failed check that runs again", { checks: "failed" }, failing],
        ["the base branch moving", {}, { baseKey: "main@new" }],
        ["the person's own review", {}, review("Me", SINCE + 60_000)],
        ["their own verdict, while the host does not say who they are", {}, { approvals: "me:approved", watcherLogin: "" }],
        ["a merge check the host has not finished", {}, { mergeable: "unknown" }],
        ["a conflict the first look could not rule out", { conflicting: undefined }, { mergeable: "conflicting" }],
    ])("is kept through %s", (_name, before, observed) => {
        expect(decideSnooze({ ...seen, ...before }, read(observed)).action).toBe("keep");
    });

    it("tells checks that run again and finish the same way, once it has seen them run", () => {
        const running = decideSnooze({ ...seen, checks: "passed" }, read());

        expect(running).toMatchObject({ action: "keep", state: { checks: "running" } });
        expect(decideSnooze((running as { state: PullRequestSnoozeState }).state, read(passed))).toEqual({ action: "wake", reason: "checks_passed" });
    });
});

describe("the first look", () => {
    const fresh: PullRequestSnoozeState = { since: SINCE };

    it("records what is already so, and reports none of it", () => {
        const observed = read({ ...failed, ...review("bob", SINCE - 5000), approvals: "bob:changes_requested", mergeable: "conflicting" });

        expect(decideSnooze(fresh, observed)).toEqual({
            action: "keep",
            state: { approvals: "bob:changes_requested", checks: "failed", conflicting: true, headSha: "sha-1", reviewAt: SINCE - 5000, since: SINCE },
        });
    });

    // The host's times are whole seconds: what came in the second of the snooze reads as before it, and still counts.
    const sameSecond = SINCE - 400;

    it.each<[string, Partial<PullRequestObservation>, string]>([
        ["a review", review("bob", sameSecond), "review"],
        ["a comment", { noteAt: sameSecond }, "comment"],
        ["checks that finished", { ...passed, checksFinishedAt: sameSecond }, "checks_passed"],
        ["a push, of which the host gives only that something changed", { headSha: "sha-9", updatedAt: SINCE + FIRST_LOOK_GRACE_MS + 1 }, "updated"],
        ["a merge", { endedAt: sameSecond, state: "merged" }, "merged"],
    ])("does not lose %s that landed between the snooze and the look", (_name, observed, reason) => {
        expect(decideSnooze(fresh, read(observed))).toEqual({ action: "wake", reason });
    });

    it("does not take what the person did just before the snooze for a change, though the host's clock is ahead", () => {
        expect(decideSnooze(fresh, read({ updatedAt: SINCE + FIRST_LOOK_GRACE_MS })).action).toBe("keep");
    });

    it("tells a pull request that had ended before the snooze from one that ended after it", () => {
        expect(decideSnooze(fresh, read({ endedAt: SINCE - 60_000, state: "merged" }))).toEqual({ action: "over", reason: "merged" });
    });
});
