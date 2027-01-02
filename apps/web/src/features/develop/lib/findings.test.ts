import type { Discussion, ReviewThread } from "@neore/backend/source-control/types";
import { describe, expect, it } from "vitest";

import type { Reading, Sources, Store, StoreFinding } from "./findings";
import {
    applyOverlay,
    canClose,
    canDismiss,
    canOpenAgain,
    canReplyTo,
    coverageOf,
    guideFindingsOf,
    openCountOf,
    OVERLAY_MS,
    plainTitle,
    settledOverlayIds,
    shelvesOf,
    stateOfPaged,
} from "./findings";

const HEAD = "4f2a9c1";

const finding = (id: string, more: Partial<StoreFinding> = {}): StoreFinding => {
    return {
        arrival: "first",
        body: "Body.",
        firstSeenAt: 1000,
        firstSeenSha: HEAD,
        id,
        inReview: false,
        lastReadSha: HEAD,
        line: 10,
        path: "src/a.ts",
        severity: "should_fix",
        side: "new",
        startLine: null,
        state: "open",
        title: `Finding ${id}`,
        ...more,
    };
};

const thread = (id: string, more: Partial<ReviewThread> = {}, body = "Please rename this."): ReviewThread => {
    return {
        canResolve: true,
        canUnresolve: true,
        comments: [{ authorLogin: "ada", body, createdAt: 500, id: `c-${id}` }],
        id,
        isOutdated: false,
        isResolved: false,
        line: 4,
        path: "src/b.ts",
        side: "new",
        startLine: null,
        ...more,
    };
};

const discussion = (id: string, more: Partial<Discussion> = {}): Discussion => {
    return {
        canReply: true,
        canResolve: true,
        canUnresolve: true,
        comments: [{ authorLogin: "ci-bot", body: "**Heads up**: the bundle grew.", createdAt: 700, id: `c-${id}`, isBot: true }],
        id,
        isResolvable: true,
        isResolved: false,
        ...more,
    };
};

const reading = (more: Partial<Reading> = {}): Reading => {
    return { at: 1, headSha: HEAD, leftOut: 0, previousHeadSha: null, readCount: 9, source: "cloud", total: 12, unread: [], ...more };
};

const store = (findings: StoreFinding[], more: Partial<Store> = {}): Store => {
    return { findings, reading: reading(), threads: [], ...more };
};

const run = (input: { discussions?: Discussion[]; store?: Store | null; threads?: ReviewThread[] }) =>
    shelvesOf({ discussions: input.discussions ?? [], fallbackTitle: "Comment", store: input.store ?? null, threads: input.threads ?? [] });

const ids = (rows: { id: string }[]) => rows.map((row) => row.id);

describe("shelvesOf: the open shelf", () => {
    it("puts the worst first, then the newest arrival, then path and line, with comments last", () => {
        const shelves = run({
            discussions: [discussion("d1")],
            store: store([
                finding("minor", { severity: "minor" }),
                finding("old-must", { firstSeenAt: 100, severity: "must_fix" }),
                finding("new-must", { firstSeenAt: 900, severity: "must_fix" }),
                finding("same-b", { firstSeenAt: 50, path: "src/b.ts" }),
                finding("same-a-late", { firstSeenAt: 50, line: 30, path: "src/a.ts" }),
                finding("same-a", { firstSeenAt: 50, line: 5, path: "src/a.ts" }),
                finding("plain", { severity: null }),
            ]),
            threads: [thread("t1")],
        });

        expect(ids(shelves.open)).toEqual(["new-must", "old-must", "same-a", "same-a-late", "same-b", "minor", "plain", "d1", "t1"]);
    });

    it("keeps a thread the person dismissed here under Open while the host still shows it open", () => {
        const shelves = run({ store: store([], { threads: [{ at: 1, note: "n", reason: "accepted", threadId: "t1" }] }), threads: [thread("t1")] });

        expect(shelves.open[0]?.standing).toEqual({ kind: "posted", note: "n", reason: "accepted" });
        expect(shelves.dismissed).toEqual([]);
    });

    it("leaves a comment on the whole change that the host does not track out", () => {
        const shelves = run({ discussions: [discussion("remark", { isResolvable: false }), discussion("d2")] });

        expect(ids(shelves.open)).toEqual(["d2"]);
    });
});

describe("shelvesOf: settled and dismissed", () => {
    it("lists fixed, left and host-resolved ones as settled, and says which", () => {
        const shelves = run({
            discussions: [discussion("d1", { isResolved: true })],
            store: store([finding("a", { settledSha: "aaa1111", state: "fixed" }), finding("b", { state: "left" })]),
            threads: [thread("t1", { isResolved: true })],
        });

        expect(shelves.settled.map((row) => row.standing.kind).toSorted((a, b) => a.localeCompare(b))).toEqual(["fixed", "left", "resolved", "resolved"]);
        expect(shelves.settled.find((row) => row.id === "a")?.standing).toEqual({ kind: "fixed", sha: "aaa1111" });
        expect(shelves.open).toEqual([]);
    });

    it("lets a recorded dismissal win over the host's resolved", () => {
        const shelves = run({
            store: store([finding("a", { dismissal: { at: 1, note: "", reason: "later" }, state: "dismissed" })], {
                threads: [{ at: 1, note: "", reason: "not_a_problem", threadId: "t1" }],
            }),
            threads: [thread("t1", { isResolved: true })],
        });

        expect(ids(shelves.dismissed).toSorted((a, b) => a.localeCompare(b))).toEqual(["a", "t1"]);
        expect(shelves.settled).toEqual([]);
    });

    it("counts since the last push only for findings settled on the reading's head after another head", () => {
        const findings = [
            finding("a", { settledSha: HEAD, state: "fixed" }),
            finding("b", { settledSha: "older", state: "fixed" }),
            finding("c", { settledSha: HEAD, state: "left" }),
        ];

        const since = (more: Partial<Reading> | null): number => {
            const read = more === null ? null : reading(more);

            return run({ store: store(findings, { reading: read }) }).sinceLastPush;
        };

        expect(since({ previousHeadSha: "3e1d2b0" })).toBe(2);
        expect(since({ previousHeadSha: null })).toBe(0);
        expect(since({ previousHeadSha: HEAD })).toBe(0);
        expect(since(null)).toBe(0);
    });

    it("counts an open finding as new since the last push only when it is new and the reading follows another commit", () => {
        const findings = [
            finding("a", { arrival: "new" }),
            finding("b", { arrival: "late" }),
            finding("c", { arrival: "new", firstSeenSha: "older" }),
            finding("d", { arrival: "new", settledSha: HEAD, state: "fixed" }),
        ];
        const since = (more: Partial<Reading>): number => run({ store: store(findings, { reading: reading(more) }) }).newSinceLastPush;

        expect(since({ previousHeadSha: "3e1d2b0" })).toBe(1);
        expect(since({ previousHeadSha: null })).toBe(0);
        expect(since({ previousHeadSha: HEAD })).toBe(0);
    });
});

describe("shelvesOf: what a row says", () => {
    it.each<[string, Partial<StoreFinding>, Partial<Reading> | null, unknown, unknown]>([
        ["new on the reading's head", { arrival: "new" }, {}, "new", null],
        ["seen only now on the reading's head", { arrival: "late" }, {}, "late", null],
        ["first arrival says nothing", { arrival: "first" }, {}, null, null],
        ["new, but from an earlier head", { arrival: "new", firstSeenSha: "older" }, {}, null, null],
        ["not read again since an earlier commit", {}, {}, null, null],
        ["not read again since an earlier commit", { lastReadSha: "older" }, {}, null, "older"],
        ["a settled one is not 'not read again'", { lastReadSha: "older", state: "fixed" }, {}, null, null],
        ["no reading, nothing to compare with", { arrival: "new", lastReadSha: "older" }, null, null, null],
    ])("%s", (_name, more, readingMore, arrival, notRead) => {
        const shelves = run({ store: store([finding("a", more)], { reading: readingMore === null ? null : reading(readingMore) }) });
        const row = [...shelves.open, ...shelves.settled][0];

        expect(row?.arrival).toBe(arrival);
        expect(row?.notReadSince).toBe(notRead);
    });

    it("makes no severity up for people or bots, and names who wrote it", () => {
        const shelves = run({ discussions: [discussion("d1")], threads: [thread("t1")] });

        expect(shelves.open.every((row) => row.severity === null)).toBe(true);
        expect(shelves.open.find((row) => row.id === "d1")?.author).toEqual({ isBot: true, kind: "person", login: "ci-bot" });
        expect(run({ threads: [thread("t1")] }).open[0]?.author).toEqual({ isBot: false, kind: "person", login: "ada" });
        const own = run({ store: store([finding("a")]) });

        expect(own.open[0]?.author).toEqual({ kind: "neore" });
    });

    it("gives a finding of Neore's the store's title and a comment its first line as plain text", () => {
        const shelves = run({ discussions: [discussion("d1")], store: store([finding("a", { title: "A receipt can be sent twice" })]) });

        expect(shelves.open.find((row) => row.id === "a")?.title).toBe("A receipt can be sent twice");
        expect(shelves.open.find((row) => row.id === "d1")?.title).toBe("Heads up: the bundle grew.");
    });
});

describe("plainTitle", () => {
    it.each<[string, string, string]>([
        ["takes marks off", "## **Rename** the `helper` [here](https://example.com/x)", "Rename the helper here"],
        ["skips leading blank and fenced lines", "\n\n```ts\nconst a = 1;\n```\nThen the real one", "Then the real one"],
        ["drops html and comments", "<!-- note -->\n<b>Bold</b> move", "Bold move"],
        ["takes a quote mark off", "> quoted text\nmore", "quoted text"],
        ["keeps snake_case", "use snake_case_name here", "use snake_case_name here"],
        ["falls back when nothing is left", "```\ncode only\n```", "Comment"],
        ["falls back on an empty text", " ".repeat(3), "Comment"],
        ["strips hidden characters", "a\u{200B}b", "ab"],
    ])("%s", (_name, text, expected) => {
        expect(plainTitle(text, "Comment")).toBe(expected);
    });

    it("cuts a long first line at about 100 characters at a word", () => {
        const title = plainTitle(`${"word ".repeat(40)}end`, "Comment");

        expect(title.length).toBeLessThanOrEqual(101);
        expect(title.endsWith("…")).toBe(true);
    });
});

describe("openCountOf", () => {
    const ready: Sources = { discussions: "ready", store: "ready", threads: "ready" };
    const shelves = run({ store: store([finding("a", { severity: "must_fix" }), finding("b")]), threads: [thread("t1")] });

    it.each<[string, Sources, unknown]>([
        ["all read", ready, { count: 3, mustFix: 1, state: "known" }],
        ["a source still loading", { ...ready, threads: "loading" }, { count: 0, mustFix: 0, state: "loading" }],
        ["a source cut", { ...ready, threads: "partial" }, { count: 3, mustFix: 1, state: "at_least" }],
        ["a source failed", { ...ready, discussions: "failed" }, { count: 3, mustFix: 1, state: "at_least" }],
        ["a source the host has not", { ...ready, discussions: "off" }, { count: 3, mustFix: 1, state: "known" }],
    ])("%s", (_name, sources, expected) => {
        expect(openCountOf(shelves, sources)).toEqual(expected);
    });

    it("says nothing at all, not zero, when a source failed and none is found", () => {
        expect(openCountOf(run({}), { ...ready, store: "failed" })).toEqual({ count: 0, mustFix: 0, state: "unknown" });
        expect(openCountOf(run({}), ready)).toEqual({ count: 0, mustFix: 0, state: "known" });
    });
});

describe("coverageOf", () => {
    it("has nothing before a reading", () => {
        expect(coverageOf(null, HEAD)).toEqual({ kind: "none" });
    });

    it("does not know which files a computer's agent read", () => {
        expect(coverageOf(reading({ readCount: null, source: "host" }), "other")).toEqual({ kind: "computer", newer: true, sha: HEAD });
    });

    it("counts what was read, what was not, and what the host would not list", () => {
        const coverage = coverageOf(reading({ leftOut: 2, readCount: 9, total: 14, unread: [{ path: "pnpm-lock.yaml", state: "mechanical" }] }), HEAD);

        expect(coverage).toMatchObject({ kind: "counted", newer: false, notListed: 2, notRead: 5, read: 9, total: 14 });
    });

    it("keeps the count of a cut list", () => {
        const coverage = coverageOf(reading({ readCount: 1, total: 300, unread: [{ path: "a", state: "cut" }], unreadCount: 40 }), HEAD);

        expect(coverage).toMatchObject({ hidden: 39, notRead: 299 });
    });
});

describe("guideFindingsOf", () => {
    it("lists the open ones that have a line, and none of the comments on the whole change", () => {
        const shelves = run({
            discussions: [discussion("d1")],
            store: store([finding("a", { severity: "must_fix" })]),
            threads: [thread("t1", { line: null })],
        });

        expect(guideFindingsOf(shelves).map((entry) => entry.id)).toEqual(["finding:a"]);
    });
});

describe("what the host lets the person do", () => {
    const rowsOf = (input: { discussions?: Discussion[]; store?: Store | null; threads?: ReviewThread[] }) => run(input).open;
    const both = { replies: true, resolve: true };

    it.each<[string, { discussions?: Discussion[]; store?: Store; threads?: ReviewThread[] }, { replies: boolean; resolve: boolean }, boolean, boolean]>([
        ["a finding of Neore's is dismissed without the host", { store: store([finding("a")]) }, { replies: false, resolve: false }, true, false],
        ["a thread needs the reply and the resolve", { threads: [thread("t")] }, both, true, true],
        ["a thread without replies has no dismissal", { threads: [thread("t")] }, { replies: false, resolve: true }, false, false],
        ["a thread without resolve has no dismissal", { threads: [thread("t")] }, { replies: true, resolve: false }, false, true],
        ["a thread the person may not resolve has none", { threads: [thread("t", { canResolve: false })] }, both, false, true],
        ["a comment that takes no reply has none", { discussions: [discussion("d", { canReply: false })] }, both, false, false],
        ["a comment on the whole change", { discussions: [discussion("d")] }, both, true, true],
    ])("%s", (_name, input, host, dismissable, replyable) => {
        const [row] = rowsOf(input);

        expect(canDismiss(row as never, host)).toBe(dismissable);
        expect(canReplyTo(row as never, host)).toBe(replyable);
    });

    it("lets a recorded thread be closed, and a dismissed one opened again, only where the host allows it", () => {
        const [posted] = run({ store: store([], { threads: [{ at: 1, note: "", reason: "later", threadId: "t" }] }), threads: [thread("t")] }).open;

        expect(canDismiss(posted as never, both)).toBe(false);
        expect(canClose(posted as never, both)).toBe(true);
        expect(canClose(posted as never, { replies: true, resolve: false })).toBe(false);
        expect(canOpenAgain(posted as never, { replies: true, resolve: false })).toBe(false);
        expect(canOpenAgain(posted as never, both)).toBe(true);
    });

    it("leaves a thread open, to be dismissed again, while nobody knows whether the reply to it was posted", () => {
        const recorded = { at: 1, isReplyUnsure: true as const, note: "", reason: "later" as const, threadId: "t" };
        const [row] = run({ store: store([], { threads: [recorded] }), threads: [thread("t")] }).open;

        expect(row).toMatchObject({ isReplyUnsure: true, standing: { kind: "open" } });
        expect(canDismiss(row as never, both)).toBe(true);
    });
});

describe("stateOfPaged", () => {
    const query = (pages: { status: string }[] | undefined, more: Partial<Parameters<typeof stateOfPaged>[0]> = {}) => {
        return { data: pages === undefined ? undefined : { pages }, hasNextPage: false, isError: false, isPending: false, ...more };
    };

    it.each<[string, Parameters<typeof stateOfPaged>[0], string]>([
        ["a read still pending is loading", query(undefined, { isPending: true }), "loading"],
        ["more pages to come is loading", query([{ status: "ok" }], { hasNextPage: true }), "loading"],
        ["every page read is ready", query([{ status: "ok" }, { status: "ok" }]), "ready"],
        ["some pages refused is partial", query([{ status: "ok" }, { status: "rate_limited" }]), "partial"],
        ["no page read is failed", query([{ status: "host_error" }]), "failed"],
        ["a thrown read with nothing is failed", query(undefined, { isError: true }), "failed"],
        ["a thrown read after pages is partial", query([{ status: "ok" }], { isError: true }), "partial"],
    ])("%s", (_name, input, expected) => {
        expect(stateOfPaged(input)).toBe(expected);
    });
});

describe("the person's own steps over the store", () => {
    const storeOf = (findings: StoreFinding[]): Store => {
        return { findings, reading: null, threads: [] };
    };

    it("shows a dismissal before the server says it, and a reopening without its reason", () => {
        const dismissed = applyOverlay(storeOf([finding("a")]), { a: { at: 5, note: "later", reason: "later", to: "dismissed" } });

        expect(dismissed?.findings[0]).toMatchObject({ dismissal: { at: 5, note: "later", reason: "later" }, state: "dismissed" });

        const reopened = applyOverlay(storeOf([finding("a", { dismissal: { at: 1, note: "", reason: "accepted" }, state: "dismissed" })]), {
            a: { at: 6, to: "open" },
        });

        expect(reopened?.findings[0]?.state).toBe("open");
        expect(reopened?.findings[0]?.dismissal).toBeUndefined();
    });

    it("hands the store back as it is when nothing was done, or nothing is loaded", () => {
        const data = storeOf([finding("a")]);

        expect(applyOverlay(data, {})).toBe(data);
        expect(applyOverlay(null, { a: { at: 1, to: "open" } })).toBeNull();
    });

    it("drops a step once the server caught up or it was shown long enough", () => {
        const overlay = { a: { at: 1000, to: "open" as const }, b: { at: 1000, to: "open" as const }, c: { at: 1000, to: "open" as const } };
        const server = [
            { id: "a", state: "open" as const },
            { id: "b", state: "dismissed" as const },
        ];

        expect(settledOverlayIds(overlay, server, 1000 + OVERLAY_MS - 1)).toEqual(["a"]);
        expect(settledOverlayIds(overlay, server, 1000 + OVERLAY_MS)).toEqual(["a", "b", "c"]);
    });
});

describe("a finding that went to the host with the review", () => {
    it("stands on the second shelf, not among the open ones", () => {
        const shelves = shelvesOf({
            discussions: [],
            fallbackTitle: "Comment",
            store: { findings: [finding("a", { state: "posted" }), finding("b")], reading: null, threads: [] },
            threads: [],
        });

        expect(shelves.open.map((row) => row.id)).toEqual(["b"]);
        expect(shelves.settled.map((row) => [row.id, row.standing.kind])).toEqual([["a", "sent"]]);
        expect(canDismiss(shelves.settled[0] as never, { replies: true, resolve: true })).toBe(false);
    });
});
