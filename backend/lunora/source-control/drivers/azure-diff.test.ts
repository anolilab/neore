/** The patch made for a host that sends none: it has to be one git would take, and stay bounded on any two files. */
import { describe, expect, it } from "vitest";

import { decodeBoth, diffLines, isBinary } from "./azure-diff";

const lines = (...values: (number | string)[]): string => values.map((value) => `${String(value)}\n`).join("");
const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, index) => from + index);

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@$/u;
const LINE_START = /(?<=\n)/u;

/** Applies a patch the way git does: every line it names must be where it says, and the counts must add up. */
const applyPatch = (before: string, patch: string): string => {
    const old = before.split(LINE_START).filter((line) => line !== "");
    const result: string[] = [];
    const rows = patch.split("\n");
    let at = 0;
    let index = 0;

    while (index < rows.length) {
        const [, start, removed = "1", added = "1"] = HUNK.exec(rows[index] as string) as RegExpExecArray;
        const from = Number(start) - (removed === "0" ? 0 : 1);

        result.push(...old.slice(at, from));
        at = from;
        index += 1;

        let [wantOld, wantNew] = [Number(removed), Number(added)];

        while (wantOld > 0 || wantNew > 0) {
            const row = rows[index] as string;
            const bare = rows[index + 1]?.startsWith("\\") === true;
            const text = `${row.slice(1)}${bare ? "" : "\n"}`;

            index += bare ? 2 : 1;

            if (row.startsWith("+")) {
                wantNew -= 1;
                result.push(text);
                continue;
            }

            expect(old[at]).toBe(text);
            at += 1;
            wantOld -= 1;

            if (row.startsWith(" ")) {
                wantNew -= 1;
                result.push(text);
            }
        }
    }

    return [...result, ...old.slice(at)].join("");
};

describe(diffLines, () => {
    it("writes a hunk with three lines around the change", () => {
        expect(diffLines(lines(...range(1, 9)), lines(1, 2, 3, 4, "five", 6, 7, 8, 9))).toEqual({
            additions: 1,
            deletions: 1,
            patch: "@@ -2,7 +2,7 @@\n 2\n 3\n 4\n-5\n+five\n 6\n 7\n 8",
        });
    });

    it.each([
        ["a new file", "", "a\nb\n", "@@ -0,0 +1,2 @@\n+a\n+b"],
        ["a deleted file", "a\n", "", "@@ -1 +0,0 @@\n-a"],
        ["a last line that gained its line end", "a\nb", "a\nb\n", "@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+b"],
        ["changed line ends", "a\r\n", "a\n", "@@ -1 +1 @@\n-a\r\n+a"],
    ])("writes %s as git does", (_name, before, after, patch) => {
        expect(diffLines(before, after).patch).toBe(patch);
    });

    it("has nothing to say about the same text", () => {
        expect(diffLines("a\nb", "a\nb")).toEqual({ additions: 0, deletions: 0, patch: null });
    });

    it("joins changes whose surroundings touch, and keeps apart those that are further away", () => {
        const text = range(1, 30);
        const changed = (...at: number[]): string => lines(...text.map((value) => (at.includes(value) ? `x${String(value)}` : value)));
        const hunks = (patch: string | null): number => (patch ?? "").split("\n").filter((line) => line.startsWith("@@")).length;

        expect(hunks(diffLines(lines(...text), changed(10, 16)).patch)).toBe(1);
        expect(hunks(diffLines(lines(...text), changed(10, 18)).patch)).toBe(2);
    });

    it("always makes a patch that turns the one text into the other", () => {
        // A fixed sequence, so a failure can be repeated.
        let seed = 7;
        const next = (below: number): number => {
            seed = (seed * 48_271) % 2_147_483_647;

            return seed % below;
        };

        for (let round = 0; round < 400; round += 1) {
            const make = (): string => {
                const text = Array.from({ length: next(25) }, () => `${"abcd".charAt(next(4))}\n`).join("");

                return next(3) === 0 ? text.slice(0, -1) : text;
            };
            const [before, after] = [make(), make()];
            const { additions, deletions, patch } = diffLines(before, after);

            expect(patch === null ? before : applyPatch(before, patch)).toBe(after);
            expect((patch ?? "").split("\n").filter((line) => line.startsWith("+"))).toHaveLength(additions);
            expect((patch ?? "").split("\n").filter((line) => line.startsWith("-"))).toHaveLength(deletions);
        }
    });

    it("shows a file rewritten past its bound as replaced, which is still a correct patch", () => {
        const before = lines("same", ...range(1, 40_000).map((value) => `old ${String(value)}`));
        const after = lines("same", ...range(1, 40_000).map((value) => `new ${String(value)}`));
        const { additions, deletions, patch } = diffLines(before, after);

        expect([additions, deletions]).toEqual([40_000, 40_000]);
        expect(applyPatch(before, patch ?? "")).toBe(after);
    });
});

describe(isBinary, () => {
    it("goes by a zero near the start, as git does", () => {
        expect(isBinary(new Uint8Array([80, 78, 71, 0, 1]))).toBe(true);
        expect(isBinary(new TextEncoder().encode("plain text"))).toBe(false);
    });
});

describe(decodeBoth, () => {
    const bytes = (...values: number[]): Uint8Array => new Uint8Array(values);

    it("shows a change between two bytes that are no UTF-8, and a file only saved in another encoding", () => {
        const [umlaut, accent] = [bytes(0x67, 0xfc, 0x0a), bytes(0x67, 0xe9, 0x0a)];

        expect(diffLines(...decodeBoth(umlaut, accent)).patch).toBe("@@ -1 +1 @@\n-g\u{FC}\n+g\u{E9}");
        expect(diffLines(...decodeBoth(umlaut, new TextEncoder().encode("g\u{FC}\n")))).toMatchObject({ additions: 1, deletions: 1 });
    });

    it("reads UTF-8 as it is, byte order mark included", () => {
        expect(decodeBoth(bytes(0xef, 0xbb, 0xbf, 0xc3, 0xbc), bytes())).toEqual(["\u{FEFF}\u{FC}", ""]);
    });
});
