import { describe, expect, it } from "vitest";

import type { Finding, FoldInput, ProposedFinding, Reading } from "./findings-logic";
import { capFindings, findingKey, fitRow, foldFindings, MAX_FINDINGS, MAX_FINDINGS_BYTES, readingView, titleOf } from "./findings-logic";

const HEAD = "b".repeat(40);
const EARLIER = "a".repeat(40);

const finding = (over: Partial<Finding> = {}): Finding => {
    return {
        arrival: "first",
        body: "Check the null case",
        firstSeenAt: 1,
        firstSeenSha: EARLIER,
        id: "f-1",
        inReview: false,
        lastReadSha: EARLIER,
        line: 3,
        path: "src/a.ts",
        severity: "should_fix",
        side: "new",
        startLine: null,
        state: "open",
        title: "Null case",
        ...over,
    };
};

const proposed = (over: Partial<ProposedFinding> = {}): ProposedFinding => {
    return { body: "Check the null case", line: 3, path: "src/a.ts", severity: "should_fix", side: "new", startLine: null, title: "Null case", ...over };
};

const reading = (over: Partial<Reading> = {}): Reading => {
    return {
        at: 1,
        hashes: [{ hash: "h1", path: "src/a.ts" }],
        headSha: EARLIER,
        leftOut: 0,
        previousHeadSha: null,
        readCount: 1,
        source: "cloud",
        total: 1,
        unread: [],
        ...over,
    };
};

const NEW_ID = /^new-/u;
let counter = 0;

const nextId = (): string => {
    counter += 1;

    return `new-${String(counter)}`;
};

const fold = (over: Partial<FoldInput> = {}) =>
    foldFindings({
        earlier: [],
        found: [],
        hashes: [{ hash: "h1", path: "src/a.ts" }],
        headSha: HEAD,
        leftOut: 0,
        newId: nextId,
        now: 10,
        previous: null,
        sent: [{ path: "src/a.ts", state: "read" }],
        source: "cloud",
        stored: [],
        total: 1,
        ...over,
    });

describe("folding an answer into the findings", () => {
    it("makes a server id for a new finding and counts its arrival as first when nothing was read before", () => {
        const { findings } = fold({ found: [proposed()] });

        expect(findings).toEqual([
            expect.objectContaining({
                arrival: "first",
                firstSeenAt: 10,
                firstSeenSha: HEAD,
                id: expect.stringMatching(NEW_ID),
                lastReadSha: HEAD,
                state: "open",
            }),
        ]);
    });

    it("marks fixed only when the answer says so and the file was read whole", () => {
        const stored = [finding()];

        expect(fold({ earlier: [{ id: "f-1", line: null, state: "fixed" }], stored }).findings[0]).toMatchObject({ settledSha: HEAD, state: "fixed" });
        expect(fold({ earlier: [{ id: "f-1", line: null, state: "fixed" }], sent: [{ path: "src/a.ts", state: "cut" }], stored }).findings[0]).toMatchObject({
            lastReadSha: EARLIER,
            state: "open",
        });
    });

    it("settles nothing on the word of a coding agent, whose reading is not known, and takes the line it points at", () => {
        const answered = (answer: FoldInput["earlier"][number]) => fold({ earlier: [answer], source: "host", stored: [finding()] }).findings[0];

        expect(answered({ id: "f-1", line: null, state: "fixed" })).toMatchObject({ lastReadSha: EARLIER, state: "open" });
        expect(answered({ id: "f-1", line: 7, state: "open" })).toMatchObject({ lastReadSha: HEAD, line: 7 });
        expect(answered({ id: "f-1", line: null, state: "open" })).toMatchObject({ lastReadSha: EARLIER, line: 3 });
    });

    it("leaves a finding open with its last read head when the answer does not mention it", () => {
        expect(fold({ stored: [finding()] }).findings[0]).toMatchObject({ lastReadSha: EARLIER, state: "open" });
    });

    it("moves the read head and takes a shown line when the answer says open on a file that was read", () => {
        const { findings } = fold({ earlier: [{ id: "f-1", line: 7, state: "open" }], stored: [finding()] });

        expect(findings[0]).toMatchObject({ lastReadSha: HEAD, line: 7 });
        expect(fold({ earlier: [{ id: "f-1", line: null, state: "open" }], stored: [finding()] }).findings[0]).toMatchObject({ line: 3 });
    });

    it("says left once the file is gone and the listing was complete, and not when files were left out", () => {
        const gone = [{ path: "src/other.ts", state: "read" as const }];

        expect(fold({ sent: gone, stored: [finding()] }).findings[0]).toMatchObject({ settledSha: HEAD, state: "left" });
        expect(fold({ leftOut: 2, sent: gone, stored: [finding()] }).findings[0]).toMatchObject({ state: "open" });
    });

    it("updates an open finding in place, keeps a dismissed one dismissed, and opens a fixed or left one again", () => {
        const dismissed = finding({ dismissal: { at: 2, note: "", reason: "accepted" }, id: "d", state: "dismissed" });
        const fixed = finding({ id: "x", settledSha: EARLIER, state: "fixed", title: "Other" });
        const open = fold({ found: [proposed({ body: "Now worded better" })], stored: [finding()] }).findings;

        expect(open).toHaveLength(1);
        expect(open[0]).toMatchObject({ body: "Now worded better", id: "f-1", lastReadSha: HEAD });
        expect(fold({ found: [proposed()], stored: [dismissed] }).findings).toEqual([dismissed]);

        const again = fold({ found: [proposed({ title: "other!" })], stored: [fixed] }).findings;

        expect(again).toHaveLength(1);
        expect(again[0]).toMatchObject({ id: "x", state: "open" });
        expect(again[0]).not.toHaveProperty("settledSha");
    });

    it("reads the same finding through case, spacing and punctuation", () => {
        expect(findingKey("a.ts", "new", "Null  case!")).toBe(findingKey("a.ts", "new", "null case"));
        expect(findingKey("a.ts", "new", "x")).not.toBe(findingKey("a.ts", "old", "x"));
    });

    it("takes the first line of the body for a title that is empty", () => {
        expect(titleOf("  ", "First line\nsecond")).toBe("First line");
        expect(fold({ found: [proposed({ title: "" })] }).findings[0]?.title).toBe("Check the null case");
    });

    it.each([
        ["no earlier reading", null, "first"],
        ["the same patch", reading(), "late"],
        ["a different patch", reading({ hashes: [{ hash: "other", path: "src/a.ts" }] }), "new"],
        ["a file that was not in a reading that lists them all", reading({ hashes: [{ hash: "h", path: "src/z.ts" }], total: 1 }), "new"],
        ["a file that may have been cut off the list", reading({ hashes: undefined }), "first"],
        ["a reading whose unread list was cut", reading({ hashes: [{ hash: "h", path: "src/z.ts" }], unreadCount: 40 }), "first"],
        ["a reading that left files out", reading({ hashes: [{ hash: "h", path: "src/z.ts" }], leftOut: 3 }), "first"],
        ["a reading of a computer", reading({ hashes: [{ hash: "h", path: "src/z.ts" }], source: "host" }), "first"],
        ["a file that was in the unread list", reading({ hashes: [], unread: [{ path: "src/a.ts", state: "cut" }] }), "first"],
    ] as const)("counts the arrival against %s", (_name, previous, arrival) => {
        expect(fold({ found: [proposed()], previous }).findings[0]?.arrival).toBe(arrival);
    });

    it("writes what was read: counts from what was sent, and a computer's reading has no count", () => {
        const sent = [
            { path: "src/a.ts", state: "read" as const },
            { path: "src/b.ts", state: "cut" as const },
            { path: "pnpm-lock.yaml", state: "mechanical" as const },
        ];
        const cloud = fold({ previous: reading(), sent, total: 3 }).reading;

        expect(cloud).toMatchObject({
            previousHeadSha: EARLIER,
            readCount: 1,
            unread: [
                { path: "src/b.ts", state: "cut" },
                { path: "pnpm-lock.yaml", state: "mechanical" },
            ],
        });
        expect(fold({ sent, source: "host" }).reading).toMatchObject({ readCount: null, unread: [] });
    });

    it("drops the oldest fixed first, then the oldest dismissed, and never an open one", () => {
        const many = Array.from({ length: MAX_FINDINGS + 2 }, (_, index) => finding({ firstSeenAt: index, id: `o${String(index)}` }));
        const mixed = [
            ...many.slice(0, MAX_FINDINGS - 1),
            finding({ firstSeenAt: 5, id: "dismissed-old", state: "dismissed" }),
            finding({ firstSeenAt: 9, id: "fixed-new", state: "fixed" }),
            finding({ firstSeenAt: 1, id: "left-old", state: "left" }),
        ];
        const kept = capFindings(mixed).map((entry) => entry.id);

        expect(kept).toHaveLength(MAX_FINDINGS);
        expect(kept).not.toContain("left-old");
        expect(kept).not.toContain("fixed-new");
        expect(kept).toContain("dismissed-old");
    });
});

describe("a row that is too large", () => {
    it("drops the hashes first, with the list of unread files intact", () => {
        const hashes = Array.from({ length: 20_000 }, (_, index) => {
            return { hash: "h".repeat(16), path: `packages/some/deep/path/file-${String(index)}.ts` };
        });
        const row = { findings: [finding()], reading: reading({ hashes, unread: [{ path: "x.ts", state: "cut" }] }), threads: [] };
        const fitted = fitRow(row);

        expect(JSON.stringify(row).length).toBeGreaterThan(MAX_FINDINGS_BYTES);
        expect(fitted.reading).not.toHaveProperty("hashes");
        expect(fitted.reading?.unread).toHaveLength(1);
    });

    it("cuts the unread list last but keeps its count, and refuses nothing", () => {
        const unread = Array.from({ length: 20_000 }, (_, index) => {
            return { path: `packages/some/deep/path/file-${String(index)}.ts`, state: "not_sent" as const };
        });
        const fitted = fitRow({ findings: [finding()], reading: reading({ hashes: undefined, unread }), threads: [] });

        expect(fitted.reading).toMatchObject({ unread: [], unreadCount: 20_000 });
        expect(fitted.findings).toHaveLength(1);
    });

    it("gives the page a reading without hashes", () => {
        expect(readingView(reading())).not.toHaveProperty("hashes");
        expect(readingView(null)).toBeNull();
    });
});
