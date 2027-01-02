import { describe, expect, it } from "vitest";

import type { Reading } from "./findings";
import { readingCoverageOf } from "./reading-coverage";

const HEAD = "a".repeat(40);

const reading = (more: Partial<Reading> = {}): Reading =>
    ({ at: 1, hashes: [], headSha: HEAD, leftOut: 0, previousHeadSha: null, readCount: 12, source: "cloud", total: 12, unread: [], ...more }) as Reading;

describe("readingCoverageOf", () => {
    it.each<[string, Reading | null, unknown]>([
        ["no reading", null, { kind: "none" }],
        ["a reading of every file", reading(), { kind: "full" }],
        ["a reading of another commit", reading({ headSha: "b".repeat(40) }), { kind: "earlier" }],
        ["a reading on a computer", reading({ readCount: null }), { kind: "computer" }],
        ["a reading on a computer of another commit", reading({ headSha: "b".repeat(40), readCount: null }), { kind: "earlier" }],
        [
            "part of the files",
            reading({ readCount: 9, unread: [{ path: "a", state: "cut" }] as Reading["unread"] }),
            { considered: 12, kind: "partial", read: 9 },
        ],
        [
            "files left out on purpose are not missing",
            reading({
                readCount: 10,
                unread: [
                    { path: "a", state: "mechanical" },
                    { path: "b", state: "mechanical" },
                ] as Reading["unread"],
            }),
            { kind: "full" },
        ],
        ["files the host would not list", reading({ leftOut: 3 }), { considered: 15, kind: "partial", read: 12 }],
        [
            "a cut list of unread files",
            reading({ readCount: 10, unread: [{ path: "a", state: "mechanical" }] as Reading["unread"], unreadCount: 4 }),
            { considered: 11, kind: "partial", read: 10 },
        ],
    ])("%s", (_name, input, expected) => {
        expect(readingCoverageOf(input, HEAD)).toEqual(expected);
    });
});
