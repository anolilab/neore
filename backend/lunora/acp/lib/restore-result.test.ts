import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { RESTORE_NOTICE } from "./restore-notice";
import { COMPUTER_RESTORE_PHRASES, isDryRun, namesBlock, parseRestoreOutput, RESTORE_PLAN_MAX_ROWS, restoreKeysOf, restoreModeOf } from "./restore-result";

const TOKEN = "b".repeat(64);
const PHRASES_DECLARATION = /pub const PHRASES: \[&str; \d+\] = \[([^\]]*)\]/u;
const row = (path: string) => {
    return { conflict: false, edited: false, op: "restore", path };
};
const planned = (paths: unknown[]) => JSON.stringify({ paths, phrase: "planned", token: TOKEN });

describe("what the computer signs for a restore", () => {
    it("is the phrase list of the computer's core, in step: a phrase added there is not silently dropped here", () => {
        const source = readFileSync(join(import.meta.dirname, "../../../../packages/device-core/src/acp_checkpoint.rs"), "utf8");
        const block = PHRASES_DECLARATION.exec(source)?.[1] ?? "";
        const phrases = [...block.matchAll(/"([a-z_]+)"/gu)].map((match) => match[1]);

        expect(phrases.length).toBeGreaterThan(0);
        expect([...COMPUTER_RESTORE_PHRASES]).toEqual(phrases);
    });

    it("reads a plan, a finished restore and a bare refusal, and rebuilds each field by field", () => {
        expect(parseRestoreOutput(planned([row("src/a.ts")]))).toEqual({ paths: [row("src/a.ts")], phrase: "planned", token: TOKEN });
        expect(parseRestoreOutput(JSON.stringify({ counts: { restored: 2, skipped: 0 }, phrase: "partly_restored" }))).toEqual({
            counts: { restored: 2, skipped: 0 },
            phrase: "partly_restored",
        });
        expect(parseRestoreOutput(JSON.stringify({ phrase: "too_many" }))).toEqual({ phrase: "too_many" });
    });

    it.each([
        ["nothing", undefined],
        ["text that is no JSON", "not json"],
        ["an array", "[]"],
        ["a key off the shape", JSON.stringify({ extra: 1, phrase: "too_many" })],
        ["a phrase off the list", JSON.stringify({ phrase: "ok" })],
        ["a plan without its token", JSON.stringify({ paths: [], phrase: "planned" })],
        ["a plan whose token is no hash", JSON.stringify({ paths: [], phrase: "planned", token: "xyz" })],
        ["a row with a key too many", planned([{ ...row("a"), extra: true }])],
        ["a path that climbs out", planned([row("../a")])],
        ["an absolute path", planned([row("/etc/passwd")])],
        ["a drive path", planned([row("C:/a")])],
        ["an empty path", planned([row("")])],
        ["a path over 1024 characters", planned([row("a".repeat(1025))])],
        ["more rows than a plan lists", planned(Array.from({ length: RESTORE_PLAN_MAX_ROWS + 1 }, (_, index) => row(`f${String(index)}`)))],
        ["a finished restore with no counts", JSON.stringify({ phrase: "restored" })],
        ["counts that are not whole numbers", JSON.stringify({ counts: { restored: 1.5, skipped: 0 }, phrase: "restored" })],
        ["a list on a refusal", JSON.stringify({ paths: [], phrase: "too_many" })],
        ["a document over 16 KiB", planned(Array.from({ length: 150 }, () => row("a".repeat(120))))],
    ])("drops %s", (_name, text) => {
        expect(parseRestoreOutput(text as string | undefined)).toBeUndefined();
    });

    it("takes the most rows a plan may list, and no more", () => {
        expect(parseRestoreOutput(planned(Array.from({ length: RESTORE_PLAN_MAX_ROWS }, (_, index) => row(`f${String(index)}`))))?.paths).toHaveLength(
            RESTORE_PLAN_MAX_ROWS,
        );
    });
});

describe("the notice that files were restored", () => {
    it("is one fixed sentence that names no path, no file and nothing of the restore", () => {
        expect(RESTORE_NOTICE).toBe(
            "Note from the app: the person put files of the working folder, or single changes in them, back to an earlier state, outside this conversation. Files may differ from what you remember; read a file again before relying on it.",
        );
    });
});

describe("what a restore call asks for", () => {
    it.each([
        [{ kind: "plan" }, { dryRun: true }],
        [
            { kind: "apply", planToken: "t", selected: [0, 2] },
            { dryRun: false, planToken: "t", selected: [0, 2] },
        ],
        [
            { id: "b", kind: "block", redo: false },
            { block: "b", dryRun: false },
        ],
        [
            { id: "b", kind: "block", redo: true },
            { block: "b", dryRun: false, redo: true },
        ],
    ] as const)("signs %j as the keys older computers read, and reads the same back", (ask, keys) => {
        expect(restoreKeysOf(ask)).toStrictEqual(keys);
        expect(restoreModeOf(JSON.stringify(keys))?.kind).toBe(ask.kind);
    });

    it("reads a block's id and redo, and reads input that cannot be read as asking for nothing", () => {
        expect(restoreModeOf({ block: "b", dryRun: false, redo: true })).toStrictEqual({ id: "b", kind: "block", redo: true });
        expect(restoreModeOf("{")).toBeUndefined();
        expect(namesBlock("{")).toBe(false);
        expect(isDryRun("{")).toBe(false);
    });
});
