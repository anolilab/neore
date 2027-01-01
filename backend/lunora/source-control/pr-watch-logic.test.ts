import { describe, expect, it } from "vitest";

import {
    approvalsOf,
    decideWatch,
    PR_WATCH_MAX_REPEATED_FAILURES,
    PR_WATCH_MAX_WAKES,
    PR_WATCH_NO_CHECKS_MS,
    PR_WATCH_WAKE_COOLDOWN_MS,
    type PullRequestObservation,
    type PullRequestWatchState,
    stateOf,
    storedWatchOf,
} from "./pr-watch-logic";

const NOW = 1_000_000_000;

const quiet: PullRequestObservation = {
    checks: "passing",
    failingCheckNames: [],
    headSha: "aaa",
    mergeable: "clean",
    rebaseNeeded: false,
    reviews: [],
    state: "open",
    watcherLogin: "dev",
};

const baselined: PullRequestWatchState = { baselined: true, extended: true, headSha: "aaa", rebaseHeadSha: "", wakes: 0 };

describe("decideWatch", () => {
    it("ends the watch when the pull request is no longer open", () => {
        expect(decideWatch(baselined, { ...quiet, state: "closed" }, NOW)).toStrictEqual({ action: "end", reason: "closed", state: baselined });
        // Merged before the watch ever read it open: nothing to tell.
        expect(decideWatch({}, { ...quiet, state: "merged" }, NOW)).toStrictEqual({ action: "end", reason: "closed", state: {} });
    });

    it("records the baseline silently, even when checks fail and a review exists", () => {
        const decision = decideWatch({}, { ...quiet, checks: "failing", failingCheckNames: ["ci"], reviews: [{ authorLogin: "a", id: "r1" }] }, NOW);

        expect(decision.action).toBe("baseline");
        expect(decision.state).toStrictEqual({
            baselined: true,
            checksHeadSha: "aaa",
            extended: true,
            headSha: "aaa",
            rebaseHeadSha: "",
            reviewId: "r1",
        });
    });

    it("says once at the start that the branch conflicts, and nothing else that is already so", () => {
        const conflicting = { ...quiet, checks: "failing" as const, mergeable: "conflicting" as const };
        const first = decideWatch({ wakes: 1 }, conflicting, NOW);

        expect(first).toMatchObject({
            action: "wake",
            reasons: ["conflict"],
            state: { baselined: true, checksHeadSha: "aaa", conflictHeadSha: "aaa", wakes: 2 },
        });
        expect(decideWatch(first.state, conflicting, NOW + PR_WATCH_WAKE_COOLDOWN_MS).action).toBe("none");
    });

    it("keeps no undefined keys in the baseline of a quiet pull request", () => {
        expect(decideWatch({}, quiet, NOW)).toStrictEqual({
            action: "baseline",
            state: { baselined: true, extended: true, headSha: "aaa", rebaseHeadSha: "" },
        });
    });

    it("a restart keeps the wake count, so it cannot reset the cap", () => {
        expect(decideWatch({ wakes: 3 }, quiet, NOW)).toStrictEqual({
            action: "baseline",
            state: { baselined: true, extended: true, headSha: "aaa", rebaseHeadSha: "", wakes: 3 },
        });
    });

    it("wakes once for failing checks on a new head, and not again for the same head", () => {
        const failing = { ...quiet, checks: "failing" as const, failingCheckNames: ["ci"], headSha: "bbb" };
        const first = decideWatch(baselined, failing, NOW);

        expect(first).toMatchObject({ action: "wake", reasons: ["checks"], state: { checksHeadSha: "bbb", headSha: "bbb", wakes: 1 } });

        if (first.action !== "wake") {
            throw new Error("expected a wake");
        }

        expect(decideWatch(first.state, failing, NOW + PR_WATCH_WAKE_COOLDOWN_MS + 1).action).toBe("none");
    });

    it("wakes on failing checks even when the host sent no check names", () => {
        expect(decideWatch(baselined, { ...quiet, checks: "failing", failingCheckNames: [], headSha: "bbb" }, NOW)).toMatchObject({
            action: "wake",
            reasons: ["checks"],
        });
    });

    it("does not wake on pending or passing checks", () => {
        expect(decideWatch(baselined, { ...quiet, checks: "pending" }, NOW).action).toBe("none");
        expect(decideWatch(baselined, { ...quiet, checks: "passing" }, NOW).action).toBe("none");
    });

    it("wakes on a conflict, and treats an unknown mergeability as no change", () => {
        expect(decideWatch(baselined, { ...quiet, mergeable: "conflicting" }, NOW)).toMatchObject({
            action: "wake",
            reasons: ["conflict"],
            state: { conflictHeadSha: "aaa" },
        });
        expect(decideWatch(baselined, { ...quiet, mergeable: "unknown" }, NOW)).toStrictEqual({ action: "none", state: { ...baselined, headSha: "aaa" } });
    });

    it("wakes on a review by someone else that is newer than the one seen", () => {
        expect(
            decideWatch(
                { ...baselined, reviewId: "r1" },
                {
                    ...quiet,
                    reviews: [
                        { authorLogin: "dev", id: "r3" },
                        { authorLogin: "reviewer", id: "r2" },
                        { authorLogin: "reviewer", id: "r1" },
                    ],
                },
                NOW,
            ),
        ).toMatchObject({ action: "wake", reasons: ["review"], state: { reviewId: "r2" } });
    });

    it("wakes on the first review by someone else when none was seen at the baseline", () => {
        expect(decideWatch(baselined, { ...quiet, reviews: [{ authorLogin: "reviewer", id: "r2" }] }, NOW)).toMatchObject({
            action: "wake",
            reasons: ["review"],
            state: { reviewId: "r2" },
        });
    });

    it("does not wake on the watcher's own review, and does not move the seen review", () => {
        expect(
            decideWatch(
                { ...baselined, reviewId: "r1" },
                {
                    ...quiet,
                    reviews: [
                        { authorLogin: "dev", id: "r3" },
                        { authorLogin: "reviewer", id: "r1" },
                    ],
                },
                NOW,
            ),
        ).toStrictEqual({
            action: "none",
            state: { ...baselined, headSha: "aaa", reviewId: "r1" },
        });
    });

    it("wakes on a review newer than a seen one that lies deep in the list, past the first page", () => {
        const listed = Array.from({ length: 250 }, (_, index) => {
            return { authorLogin: "reviewer", id: `r${String(250 - index)}` };
        });

        expect(decideWatch({ ...baselined, reviewId: "r100" }, { ...quiet, reviews: listed }, NOW)).toMatchObject({
            action: "wake",
            reasons: ["review"],
            state: { reviewId: "r250" },
        });
    });

    it("clears the seen review when it was deleted and nobody else's review is listed, so the next review by someone else wakes", () => {
        const cleared = decideWatch({ ...baselined, reviewId: "r5" }, { ...quiet, reviews: [{ authorLogin: "dev", id: "r6" }] }, NOW);

        expect(cleared.action).toBe("none");
        expect(cleared.state.reviewId).toBeUndefined();

        expect(
            decideWatch(
                cleared.state,
                {
                    ...quiet,
                    reviews: [
                        { authorLogin: "reviewer", id: "r7" },
                        { authorLogin: "dev", id: "r6" },
                    ],
                },
                NOW,
            ),
        ).toMatchObject({ action: "wake", reasons: ["review"], state: { reviewId: "r7" } });
    });

    it("re-baselines silently when the seen review left the list, so a later review still wakes", () => {
        const decision = decideWatch(
            { ...baselined, reviewId: "r5" },
            {
                ...quiet,
                reviews: [
                    { authorLogin: "reviewer", id: "r2" },
                    { authorLogin: "reviewer", id: "r1" },
                ],
            },
            NOW,
        );

        expect(decision).toStrictEqual({ action: "none", state: { ...baselined, headSha: "aaa", reviewId: "r2" } });

        expect(
            decideWatch(
                decision.state,
                {
                    ...quiet,
                    reviews: [
                        { authorLogin: "reviewer", id: "r3" },
                        { authorLogin: "reviewer", id: "r2" },
                    ],
                },
                NOW,
            ),
        ).toMatchObject({ action: "wake", reasons: ["review"], state: { reviewId: "r3" } });
    });

    it("combines every reason seen in one read into one wake", () => {
        expect(
            decideWatch(
                baselined,
                {
                    ...quiet,
                    checks: "failing",
                    failingCheckNames: ["ci"],
                    headSha: "ccc",
                    mergeable: "conflicting",
                    reviews: [{ authorLogin: "reviewer", id: "r9" }],
                },
                NOW,
            ),
        ).toMatchObject({ action: "wake", reasons: ["checks", "conflict", "review"], state: { wakes: 1 } });
    });

    it("keeps an occurrence seen during the cooldown as pending, and delivers it after the cooldown even if the head moved on", () => {
        const recent = { ...baselined, lastWakeAt: NOW - 1000, wakes: 1 };
        const during = decideWatch(recent, { ...quiet, checks: "failing", failingCheckNames: ["ci"], headSha: "bbb" }, NOW);

        expect(during).toStrictEqual({
            action: "none",
            state: { ...recent, checksHeadSha: "bbb", headSha: "bbb", pending: ["checks"] },
        });

        if (during.action !== "none") {
            throw new Error("expected the wake to wait");
        }

        const later = decideWatch(during.state, { ...quiet, headSha: "ccc" }, NOW + PR_WATCH_WAKE_COOLDOWN_MS + 1);

        expect(later).toMatchObject({ action: "wake", reasons: ["checks"], state: { pending: undefined, wakes: 2 } });
    });

    it("ends a capped watch on its next read, even a quiet one", () => {
        const capped = { ...baselined, wakes: PR_WATCH_MAX_WAKES };

        expect(decideWatch(capped, quiet, NOW)).toStrictEqual({ action: "end", reason: "cap", state: capped });
        expect(decideWatch(capped, { ...quiet, mergeable: "conflicting" }, NOW)).toStrictEqual({ action: "end", reason: "cap", state: capped });
    });

    it("does nothing for a quiet read after a baseline", () => {
        expect(decideWatch(baselined, quiet, NOW)).toStrictEqual({ action: "none", state: { ...baselined, headSha: "aaa" } });
    });
});

describe("a seen review beyond a truncated read", () => {
    const listed = [
        { authorLogin: "dev", id: "109", submittedAt: 9000 },
        { authorLogin: "bob", id: "108", submittedAt: 6000 },
        { authorLogin: "amy", id: "107", submittedAt: 8000 },
    ];
    const marked = { ...baselined, reviewId: "50" };
    const present = { seenReviewBeyondRead: "present", seenReviewSubmittedAt: 5000 } as const;

    it("wakes for a review submitted after the seen one and marks the newest by submission time, not list position", () => {
        const decision = decideWatch(marked, { ...quiet, reviews: listed, ...present }, NOW);

        expect(decision).toMatchObject({ action: "wake", reasons: ["review"], state: { reviewId: "107" } });
    });

    it("does not wake for a review submitted before the seen one", () => {
        const decision = decideWatch(marked, { ...quiet, reviews: [{ authorLogin: "bob", id: "1", submittedAt: 4000 }], ...present }, NOW);

        expect(decision).toMatchObject({ action: "none", state: { reviewId: "50" } });
    });

    it("wakes, and moves the marker, for a review submitted in the same second as the seen one (a spurious wake over a missed review)", () => {
        const decision = decideWatch(marked, { ...quiet, reviews: [{ authorLogin: "bob", id: "1", submittedAt: 5000 }], ...present }, NOW);

        expect(decision).toMatchObject({ action: "wake", reasons: ["review"], state: { reviewId: "1" } });
    });

    it("does not take a review with no submission time for newer", () => {
        const decision = decideWatch(marked, { ...quiet, reviews: [{ authorLogin: "bob", id: "1" }], ...present }, NOW);

        expect(decision).toMatchObject({ action: "none", state: { reviewId: "50" } });
    });

    it("re-baselines silently when the seen review was found deleted", () => {
        const decision = decideWatch(marked, { ...quiet, reviews: listed, seenReviewBeyondRead: "gone" }, NOW);

        expect(decision).toMatchObject({ action: "none", state: { reviewId: "108" } });
    });

    it("neither wakes nor moves the marker when the seen review could not be looked up", () => {
        const decision = decideWatch(marked, { ...quiet, reviews: listed, seenReviewBeyondRead: "unknown" }, NOW);

        expect(decision).toMatchObject({ action: "none", state: { reviewId: "50" } });
    });

    it("does not wake for the watcher's own reviews alone, even when the seen review exists", () => {
        const decision = decideWatch(marked, { ...quiet, reviews: [listed[0]!], ...present }, NOW);

        expect(decision.action).toBe("none");
    });

    it("still re-baselines silently when the list is complete and the marker is gone", () => {
        const decision = decideWatch(marked, { ...quiet, reviews: listed }, NOW);

        expect(decision).toMatchObject({ action: "none", state: { reviewId: "108" } });
    });
});

describe("a listed seen review in a list sorted by submission time", () => {
    const seen = { authorLogin: "bob", id: "5", submittedAt: 5000 };
    const marked = { ...baselined, reviewId: "5" };

    it("wakes, and moves the marker, for a review above it with an equal time (one-second resolution)", () => {
        const decision = decideWatch(marked, { ...quiet, reviews: [{ authorLogin: "amy", id: "6", submittedAt: 5000 }, seen] }, NOW);

        expect(decision).toMatchObject({ action: "wake", reasons: ["review"], state: { reviewId: "6" } });
    });

    it("does not wake for a review below it, whatever its time", () => {
        const decision = decideWatch(marked, { ...quiet, reviews: [seen, { authorLogin: "amy", id: "4", submittedAt: 5000 }] }, NOW);

        expect(decision).toMatchObject({ action: "none", state: { reviewId: "5" } });
    });

    it("wakes for a strictly later one", () => {
        const decision = decideWatch(marked, { ...quiet, reviews: [{ authorLogin: "amy", id: "6", submittedAt: 5001 }, seen] }, NOW);

        expect(decision).toMatchObject({ action: "wake", reasons: ["review"], state: { reviewId: "6" } });
    });
});

describe("the watcher's own reviews", () => {
    const own = { authorLogin: "Dev", id: "r9" };

    it("do not wake, whatever the letter case of the login", () => {
        const decision = decideWatch(baselined, { ...quiet, reviews: [own], watcherLogin: "dev" }, NOW);

        expect(decision.action).toBe("none");
        expect(decision.state.reviewId).toBeUndefined();
    });

    it("are not taken as the baseline's seen review", () => {
        expect(decideWatch({}, { ...quiet, reviews: [own], watcherLogin: "DEV" }, NOW).state.reviewId).toBeUndefined();
    });

    it("do not hide a later review by someone else", () => {
        const decision = decideWatch(
            { ...baselined, reviewId: "r1" },
            { ...quiet, reviews: [{ authorLogin: "bob", id: "r10" }, own, { authorLogin: "bob", id: "r1" }] },
            NOW,
        );

        expect(decision).toMatchObject({ action: "wake", reasons: ["review"], state: { reviewId: "r10" } });
    });

    it("may wake when the login is missing: every review newer than the marker counts as someone else's", () => {
        for (const watcherLogin of ["", "  "]) {
            const decision = decideWatch(
                { ...baselined, reviewId: "r1" },
                { ...quiet, reviews: [own, { authorLogin: "bob", id: "r2" }, { authorLogin: "bob", id: "r1" }], watcherLogin },
                NOW,
            );

            expect(decision).toMatchObject({ action: "wake", reasons: ["review"], state: { reviewId: "r9" } });
        }
    });

    it("do not wake with the login known, even when one was missing on an earlier read", () => {
        const reviews = [own, { authorLogin: "bob", id: "r2" }];
        const known = decideWatch({ ...baselined, reviewId: "r2" }, { ...quiet, reviews, watcherLogin: "dev" }, NOW);

        expect(known.action).toBe("none");
    });

    it("is not lost after a baseline with no review, whether the login is missing or back", () => {
        const first = decideWatch({}, { ...quiet, reviews: [], watcherLogin: "" }, NOW);
        const review = [{ authorLogin: "bob", id: "r1" }];

        expect(first.state.reviewId).toBeUndefined();
        // Login still missing: the review is counted as someone else's and wakes.
        expect(decideWatch(first.state, { ...quiet, reviews: review, watcherLogin: "" }, NOW)).toMatchObject({
            action: "wake",
            reasons: ["review"],
            state: { reviewId: "r1" },
        });
        // Login back: the same review wakes the same way.
        expect(decideWatch(first.state, { ...quiet, reviews: review, watcherLogin: "dev" }, NOW)).toMatchObject({
            action: "wake",
            reasons: ["review"],
            state: { reviewId: "r1" },
        });
    });

    it("with no login at the baseline, mark the newest review silently", () => {
        const reviews = [{ authorLogin: "bob", id: "r3" }, own];

        expect(decideWatch({}, { ...quiet, reviews, watcherLogin: "" }, NOW)).toMatchObject({ action: "baseline", state: { reviewId: "r3" } });
    });

    it("do not stop a missing login from waking for checks", () => {
        expect(decideWatch(baselined, { ...quiet, checks: "failing", watcherLogin: "" }, NOW)).toMatchObject({ action: "wake", reasons: ["checks"] });
    });
});

describe("storedWatchOf and stateOf", () => {
    it("round-trips the decision's state through the row's two stored fields", () => {
        const state = { baselined: true, checksHeadSha: "a", headSha: "b", lastWakeAt: 5, pending: ["checks", "review"] as const, reviewId: "r1", wakes: 2 };
        const stored = storedWatchOf({ ...state, pending: [...state.pending], startedAt: 1 });

        expect(stored.watch).toStrictEqual({ baselined: true, checksHeadSha: "a", headSha: "b", lastWakeAt: 5, reviewId: "r1", startedAt: 1, wakes: 2 });
        expect(stored.watchPending).toStrictEqual(["checks", "review"]);
        expect(stateOf(stored)).toStrictEqual({ ...state, pending: [...state.pending] });
    });

    it("keeps no pending key when none is stored", () => {
        const stored = storedWatchOf({ startedAt: 1, wakes: 1 });

        expect(stored).toStrictEqual({ watch: { startedAt: 1, wakes: 1 }, watchPending: undefined });
        expect(stateOf({ watch: stored.watch })).toStrictEqual({ wakes: 1 });
    });
});

describe("decideWatch: passing, settled, base, approval and merge", () => {
    const running: PullRequestObservation = { ...quiet, checks: "pending", checksSettled: false };
    const green: PullRequestObservation = { ...quiet, checksSettled: true };
    const red: PullRequestObservation = { ...quiet, checks: "failing", checksSettled: true, failingCheckNames: ["ci"] };
    const seen = decideWatch({}, { ...running, approvals: "", baseKey: "main@m1" }, NOW).state;

    const reasonsOf = (decision: ReturnType<typeof decideWatch>): string[] => (decision.action === "wake" ? decision.reasons : []);
    /** Past any cooldown of the decision before. */
    const later = (step: number): number => NOW + step * PR_WATCH_WAKE_COOLDOWN_MS;

    it("wakes once per head when its checks pass, and not for checks that passed before the watch started", () => {
        const passed = decideWatch(seen, { ...green, baseKey: "main@m1" }, NOW);

        expect(reasonsOf(passed)).toStrictEqual(["passed"]);
        expect(decideWatch(passed.state, green, later(1)).action).toBe("none");
        expect(reasonsOf(decideWatch(passed.state, { ...green, headSha: "bbb" }, later(1)))).toStrictEqual(["passed"]);
        expect(decideWatch(decideWatch({}, green, NOW).state, green, later(1)).action).toBe("none");
    });

    it("says nothing passed while no check has run", () => {
        expect(decideWatch(seen, { ...quiet, checksSettled: false }, NOW).action).toBe("none");
    });

    it("wakes again when the remaining checks finish after a failure", () => {
        const failed = decideWatch(seen, { ...red, checksSettled: false }, NOW);

        expect(reasonsOf(failed)).toStrictEqual(["checks"]);
        expect(reasonsOf(decideWatch(failed.state, red, later(1)))).toStrictEqual(["settled"]);
        // Already finished when the failure was seen: the failure's wake says it all.
        const atOnce = decideWatch(seen, red, NOW);

        expect(reasonsOf(atOnce)).toStrictEqual(["checks"]);
        expect(decideWatch(atOnce.state, red, later(1)).action).toBe("none");
    });

    it("wakes once per head when the base branch moves, and records the new head's base silently", () => {
        const moved = decideWatch(seen, { ...running, baseKey: "main@m2" }, NOW);

        expect(reasonsOf(moved)).toStrictEqual(["base"]);
        expect(decideWatch(moved.state, { ...running, baseKey: "main@m3" }, later(1)).action).toBe("none");

        const pushed = decideWatch(moved.state, { ...running, baseKey: "main@m3", headSha: "bbb" }, later(1));

        expect(pushed.action).toBe("none");
        expect(reasonsOf(decideWatch(pushed.state, { ...running, baseKey: "release@m3", headSha: "bbb" }, later(2)))).toStrictEqual(["base"]);
    });

    it("wakes when the approvals change, not when they could not all be listed", () => {
        const approved = decideWatch(seen, { ...running, approvals: "a:approved" }, NOW);

        expect(reasonsOf(approved)).toStrictEqual(["approval"]);
        expect(decideWatch(approved.state, running, later(1)).action).toBe("none");
        expect(reasonsOf(decideWatch(approved.state, { ...running, approvals: "" }, later(1)))).toStrictEqual(["approval"]);
    });

    it("records the new keys silently for a watch started before they existed", () => {
        const old = { baselined: true, headSha: "aaa" };
        const first = decideWatch(old, { ...green, approvals: "a:approved", baseKey: "main@m1" }, NOW);

        expect(first).toMatchObject({ action: "none", state: { extended: true, passedHeadSha: "aaa" } });
    });

    it("wakes for a merge, keeps the watch until that was delivered, then ends it", () => {
        const merged: PullRequestObservation = { ...quiet, state: "merged" };
        const woke = decideWatch({ ...seen, pending: ["checks"] }, merged, NOW);

        expect(reasonsOf(woke)).toStrictEqual(["merged"]);
        // Not delivered yet (the poll stores the reason as pending).
        expect(reasonsOf(decideWatch({ ...woke.state, lastWakeAt: undefined, pending: ["merged"] }, merged, later(1)))).toStrictEqual(["merged"]);
        expect(decideWatch(woke.state, merged, later(1))).toMatchObject({ action: "end", reason: "closed" });
    });
});

describe("decideWatch: checks that fail again on the same commit", () => {
    const failing = (...failingChecks: string[]): PullRequestObservation => {
        return { ...quiet, checks: "failing", checksSettled: true, failingChecks };
    };
    const running: PullRequestObservation = { ...quiet, checks: "pending", checksSettled: false, failingChecks: [] };
    const green: PullRequestObservation = { ...quiet, checksSettled: true, failingChecks: [] };

    /** The reasons of each read, one cooldown apart, from a watch that saw the checks running. */
    const wakesOf = (...reads: PullRequestObservation[]): string[][] => {
        let { state } = decideWatch({}, running, NOW);

        return reads.map((read, index) => {
            const decision = decideWatch(state, read, NOW + index * PR_WATCH_WAKE_COOLDOWN_MS);

            state = decision.state;

            return decision.action === "wake" ? decision.reasons : [];
        });
    };

    it.each([
        ["a re-run seen while it ran", [failing("ci"), running, failing("ci")]],
        ["a re-run that began and ended between two reads: the host gives it another id", [failing("1"), failing("2")]],
        ["another check, which had passed before", [failing("1"), failing("1", "2")]],
    ])("wakes again for %s", (_case, reads) => {
        expect(wakesOf(...reads).at(-1)).toStrictEqual(["checks"]);
    });

    it("waits for the re-run to be over, and tells its failures once", () => {
        const partly = { ...failing("4"), checksSettled: false };

        expect(
            wakesOf(failing("1", "2", "3"), partly, { ...failing("4", "5"), checksSettled: false }, failing("4", "5", "6"), failing("4", "5", "6")),
        ).toStrictEqual([["checks"], [], [], ["checks"], []]);
    });

    it("says nothing while the same failure stands, also when a late check runs beside it or one of them passes", () => {
        expect(wakesOf(failing("1", "2"), { ...failing("1", "2"), checksSettled: false }, failing("1", "2"), failing("1"))).toStrictEqual([
            ["checks"],
            [],
            [],
            [],
        ]);
    });

    it("stops telling a check that keeps flapping, and tells the pass after the last failure told", () => {
        const flaps = Array.from({ length: PR_WATCH_MAX_REPEATED_FAILURES + 2 }, () => [failing("ci"), running]).flat();
        const told = wakesOf(...flaps, green, running, failing("ci"), green);

        expect(told.flat().filter((reason) => reason === "checks")).toHaveLength(PR_WATCH_MAX_REPEATED_FAILURES + 1);
        expect(told.flat().at(-1)).toBe("passed");
    });

    it("starts over with a new commit", () => {
        const pushed = { ...failing("9"), headSha: "bbb" };

        expect(wakesOf(failing("1"), failing("2"), pushed, { ...pushed, failingChecks: ["10"] }).flat()).toStrictEqual([
            "checks",
            "checks",
            "checks",
            "checks",
        ]);
    });

    it("records what already failed silently for a watch that ran before it was kept", () => {
        const old = { ...baselined, checksHeadSha: "aaa", settledHeadSha: "aaa" };
        const first = decideWatch(old, failing("1"), NOW);

        expect(first.action).toBe("none");
        expect(decideWatch(first.state, failing("2"), NOW)).toMatchObject({ action: "wake", reasons: ["checks"] });
    });

    it("drops a pass that waits out the cooldown once the commit fails again", () => {
        const waiting = decideWatch({ ...baselined, checksHeadSha: "aaa", failedChecks: [], lastWakeAt: NOW }, green, NOW + 1);

        expect(waiting.state.pending).toStrictEqual(["passed"]);
        expect(decideWatch(waiting.state, failing("2"), NOW + 2).state.pending).toStrictEqual(["checks"]);
    });
});

describe("decideWatch: a pull request without checks", () => {
    const bare: PullRequestObservation = { ...quiet, checksSettled: false, noChecks: true };
    const soon = NOW + PR_WATCH_NO_CHECKS_MS - 1;
    const late = NOW + PR_WATCH_NO_CHECKS_MS;
    const start = decideWatch({}, bare, NOW);

    it("says once that no check has started, after waiting for one to be reported, and not again for later commits", () => {
        expect(start.action).toBe("baseline");

        const waited = decideWatch(start.state, bare, soon);

        expect(waited.action).toBe("none");

        const told = decideWatch(waited.state, bare, late);

        expect(told).toMatchObject({ action: "wake", reasons: ["unchecked"], state: { uncheckedHeadSha: "aaa" } });

        const pushed = decideWatch(told.state, { ...bare, headSha: "bbb" }, late * 2);

        expect(pushed.action).toBe("none");
        expect(decideWatch(pushed.state, { ...bare, headSha: "bbb" }, late * 3).action).toBe("none");
    });

    it("says nothing when the checks are only late, and counts anew from a push", () => {
        const pushed = decideWatch(start.state, { ...bare, headSha: "bbb" }, soon);

        expect(decideWatch(pushed.state, { ...bare, headSha: "bbb" }, late).action).toBe("none");
        expect(decideWatch(start.state, { ...quiet, checks: "pending", noChecks: false }, late).action).toBe("none");
    });

    it("tells a commit without checks in a repository that had some before", () => {
        const told = decideWatch(start.state, bare, late);
        const checked = decideWatch(told.state, { ...quiet, checks: "pending", headSha: "bbb", noChecks: false }, late * 2);
        const pushed = decideWatch(checked.state, { ...bare, headSha: "ccc" }, late * 3);

        expect(decideWatch(pushed.state, { ...bare, headSha: "ccc" }, late * 4)).toMatchObject({ action: "wake", reasons: ["unchecked"] });
    });

    it("does not blame missing checks while the branch conflicts: the host may start none until that is solved", () => {
        const conflicting = decideWatch(start.state, { ...bare, mergeable: "conflicting" }, NOW + 1);

        expect(conflicting).toMatchObject({ action: "wake", reasons: ["conflict"] });
        expect(decideWatch(conflicting.state, { ...bare, mergeable: "conflicting" }, late * 2).action).toBe("none");
    });

    it("drops the word that waits out a cooldown once a check starts, and tells it for the next commit that has none", () => {
        const waiting = decideWatch({ ...start.state, lastWakeAt: late }, bare, late);

        expect(waiting.state.pending).toStrictEqual(["unchecked"]);
        expect(decideWatch(waiting.state, { ...quiet, checks: "pending", noChecks: false }, late * 2).action).toBe("none");

        const pushed = decideWatch(waiting.state, { ...bare, headSha: "bbb" }, late * 2);

        expect(pushed.action).toBe("none");
        expect(decideWatch(pushed.state, { ...bare, headSha: "bbb" }, late * 3)).toMatchObject({ action: "wake", reasons: ["unchecked"] });
    });
});

describe("decideWatch: stale and baseline checks", () => {
    const green: PullRequestObservation = { ...quiet, checksSettled: true };

    it("records a passing baseline as settled too, so a later rerun is not reported as the rest finishing", () => {
        const old = { baselined: true, checksHeadSha: "aaa", headSha: "aaa" };

        expect(decideWatch(old, green, NOW).state.settledHeadSha).toBe("aaa");
    });

    it("drops a pass still waiting out the cooldown once a newer head arrives", () => {
        const waiting = { ...baselined, lastWakeAt: NOW, passedHeadSha: "aaa", pending: ["passed" as const] };
        const decision = decideWatch(waiting, { ...quiet, checks: "pending", headSha: "bbb" }, NOW + PR_WATCH_WAKE_COOLDOWN_MS);

        expect(decision.action).toBe("none");
        expect(decision.state.pending).toBeUndefined();
    });
});

describe("approvalsOf", () => {
    it("takes each other reviewer's newest verdict; a comment changes none and a dismissal removes it", () => {
        const reviews = [
            { authorLogin: "Bob", state: "commented" },
            { authorLogin: "bob", state: "approved" },
            { authorLogin: "eve", state: "dismissed" },
            { authorLogin: "eve", state: "approved" },
            { authorLogin: "amy", state: "changes_requested" },
            { authorLogin: "Me", state: "approved" },
        ];

        expect(approvalsOf(reviews, "me")).toBe("amy:changes_requested,bob:approved");
    });
});

describe("decideWatch: a rebase and comments", () => {
    const seen: PullRequestWatchState = { ...baselined, noteAt: 1000 };
    const later = (times: number): number => NOW + times * (PR_WATCH_WAKE_COOLDOWN_MS + 1);
    const behind = { ...quiet, rebaseNeeded: true };

    it("wakes once per head when the host asks for a rebase", () => {
        const first = decideWatch(seen, behind, NOW);

        expect(first).toMatchObject({ action: "wake", reasons: ["rebase"], state: { rebaseHeadSha: "aaa" } });
        expect(decideWatch(first.state, behind, later(1)).action).toBe("none");
        expect(decideWatch(first.state, { ...behind, headSha: "bbb" }, later(1))).toMatchObject({ action: "wake", reasons: ["rebase"] });
    });

    it("wakes once for a comment written or edited after the last one seen", () => {
        const first = decideWatch(seen, { ...quiet, noteAt: 2000 }, NOW);

        expect(first).toMatchObject({ action: "wake", reasons: ["note"], state: { noteAt: 2000 } });
        expect(decideWatch(first.state, { ...quiet, noteAt: 2000 }, later(1)).action).toBe("none");
        // Nothing newer, or the comments could not be read: the time stays.
        expect(decideWatch(first.state, quiet, later(1))).toMatchObject({ action: "none", state: { noteAt: 2000 } });
    });

    it("starts from what is already so, for a new watch and for one that ran before it followed these", () => {
        const already = { ...behind, noteAt: 5000 };

        for (const state of [{}, { baselined: true, extended: true, headSha: "aaa" }]) {
            const decision = decideWatch(state, already, NOW);

            expect(decision.action).not.toBe("wake");
            expect(decision.state).toMatchObject({ noteAt: 5000, rebaseHeadSha: "aaa" });
            expect(decideWatch(decision.state, already, later(1)).action).toBe("none");
        }
    });

    it("takes no baseline from a read the host had not worked out, so a rebase needed all along is not news", () => {
        const first = decideWatch({}, { ...quiet, noteAt: 1000, rebaseNeeded: undefined }, NOW);
        const second = decideWatch(first.state, { ...behind, noteAt: 1000 }, later(1));

        expect(second).toMatchObject({ action: "none", state: { rebaseHeadSha: "aaa" } });
    });

    it("drops a rebase that waited out a cooldown when a push came, and keeps a comment", () => {
        const waiting = decideWatch({ ...seen, lastWakeAt: NOW }, { ...behind, noteAt: 2000 }, NOW + 1);

        expect(waiting.state.pending).toStrictEqual(["rebase", "note"]);
        expect(decideWatch(waiting.state, { ...quiet, headSha: "bbb" }, later(1))).toMatchObject({ action: "wake", reasons: ["note"] });
    });
});
