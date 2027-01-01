import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { isRealTrack, loadReal, MARKER, PROMPT_LIMITS_MS } from "./real";
import { EVALS_ROOT } from "./tasks";

interface Rules {
    validateManifest: (manifest: unknown) => string[];
    validateSet: (manifests: unknown[], options?: { pilot?: boolean }) => string[];
}

const rules = (await import(pathToFileURL(path.join(EVALS_ROOT, "real", "manifest.mjs")).href)) as Rules;

const SHA = "a".repeat(40);
const HASH = "b".repeat(64);

/** A manifest that satisfies every rule; a test breaks one rule at a time. */
const manifest = (changes: Record<string, unknown> = {}): Record<string, unknown> => {
 return {
    canary: "NEORE-EVAL-CANARY-0b9c7d2e-1f3a-4c5b-8d6e-7a9f0c1d2e3f",
    changedSourceLines: 30,
    contentHash: HASH,
    failing: ["TestParseRepeated"],
    files: { other: ["CHANGES.md"], source: ["flag.go", "ipmask.go"] },
    hidden: ["flag_test.go"],
    id: "a-go-flag-repeat",
    kind: "multi-file",
    language: "go",
    licence: { copyright: "Copyright (c) 2012 Alex Ogier", file: "LICENSE", spdx: "BSD-3-Clause" },
    mergeCommit: SHA,
    mergedAt: "2026-12-17",
    mergeFilesSha256: HASH,
    modelCutoff: "2026-10-31",
    parent: SHA,
    passingSample: ["TestParse"],
    prompt: "Parsing the arguments of a command line twice with one flag set leaves the position of the first dash from the previous parse in place, so a program that parses again reads the wrong arguments after the dash. Make a second parse start clean.",
    pullRequest: 539,
    repository: "spf13/pflag",
    reviewedAgainstPrompt: true,
    schema: 1,
    test: { command: ["go", "test", "-json", "./..."] },
    track: "a",
    ...changes,
};
};

describe("the rules a manifest is held to", () => {
    it("accepts one that satisfies them all", () => {
        expect(rules.validateManifest(manifest())).toEqual([]);
    });

    it.each([
        ["a merge on the cutoff day, which the model may have seen", { mergedAt: "2026-10-31" }, "mergedAt is a date after 2026-10-31"],
        ["a cutoff that is not the recorded one", { modelCutoff: "2026-06-01" }, "modelCutoff is 2026-10-31"],
        ["a licence that is not permissive", { licence: { copyright: "x", file: "LICENSE", spdx: "GPL-3.0-only" } }, "licence is one of"],
        ["a short parent", { parent: "abc123" }, "parent is a 40-digit commit"],
        ["a multi-file task of one small file", { changedSourceLines: 4, files: { source: ["flag.go"] } }, "a multi-file task changes at least 2 non-test files"],
        ["a calibration task of two files", { kind: "calibration" }, "a calibration task changes one source file"],
        ["a prompt that names the pull request", { prompt: `${manifest().prompt as string} See https://github.com/spf13/pflag/pull/539 for the discussion.` }, "the prompt names no address"],
        ["a prompt nobody compared with the tests", { reviewedAgainstPrompt: false }, "a person read the prompt and the tests side by side"],
        ["no failing test", { failing: [] }, "failing names the tests"],
        ["a hidden path that climbs out", { hidden: ["../outside_test.go"] }, "hidden must be a list"],
        ["a Rust task with four dependencies", { dependencies: 4, language: "rust" }, "a Rust task has at most 3 dependencies"],
        ["a made-up canary", { canary: "SECRET" }, "canary is a NEORE-EVAL-CANARY- string"],
        ["a test command that is not a list", { test: { command: "go test" } }, "test.command"],
    ])("refuses %s", (_name, changes, fragment) => {
        expect(rules.validateManifest(manifest(changes)).join("; ")).toContain(fragment);
    });

    it("holds a set to a quarter of calibration tasks, and none in the pilot", () => {
        const multi = [manifest({ id: "a-one-aaa" }), manifest({ id: "a-two-bbb" }), manifest({ id: "a-three-ccc" }), manifest({ id: "a-four-ddd" })];
        const calibration = manifest({ changedSourceLines: 2, files: { source: ["flag.go"] }, id: "a-five-eee", kind: "calibration" });

        expect(rules.validateSet([...multi, calibration])).toEqual([]);
        expect(rules.validateSet([...multi, calibration, { ...calibration, id: "a-six-fff" }]).join("; ")).toContain("at most a quarter");
        expect(rules.validateSet([...multi, calibration], { pilot: true }).join("; ")).toContain("the pilot has no calibration tasks");
        expect(rules.validateSet([multi[0], multi[0]]).join("; ")).toContain("is used twice");
    });
});

describe("the marker of a built folder", () => {
    it("records a task under the track of its manifest", async () => {
        const { markerEntry } = (await import(pathToFileURL(path.join(EVALS_ROOT, "real", "build.mjs")).href)) as {
            markerEntry: (manifest: { id: string; track: string }, treeSha256: string) => { id: string; track: string; treeSha256: string };
        };

        expect(markerEntry({ id: "a-go-flag-repeat", track: "a" }, HASH)).toEqual({ id: "a-go-flag-repeat", track: "a", treeSha256: HASH });
        expect(markerEntry({ id: "b-py-long-session", track: "b" }, HASH)).toEqual({ id: "b-py-long-session", track: "b", treeSha256: HASH });
    });
});

describe("the tasks of the harder tracks", () => {
    const folder = mkdtempSync(path.join(tmpdir(), "neore-real-test-"));

    afterAll(() => rmSync(folder, { force: true, recursive: true }));

    const build = (name: string, options: { manifest?: Record<string, unknown>; marker?: object | null; spec?: Record<string, unknown>; track?: string } = {}): string => {
        const root = path.join(folder, name);
        const id = "a-go-flag-repeat";
        const task = path.join(root, "tasks", id);

        mkdirSync(task, { recursive: true });
        mkdirSync(path.join(root, "repos", id), { recursive: true });
        writeFileSync(path.join(task, "task.json"), JSON.stringify({ check: "check.mjs", id, prompts: ["fix it"], repo: id, tags: ["ta", "real", "go"], timeoutMs: 900_000 }));
        writeFileSync(path.join(task, "check.mjs"), "");
        writeFileSync(path.join(task, "real.json"), JSON.stringify({ language: "go", requireImage: true, schema: 1, ...options.spec }));
        writeFileSync(path.join(task, "guard.txt"), "");
        writeFileSync(path.join(task, "manifest.json"), JSON.stringify(options.manifest ?? manifest()));

        if (options.marker !== null) {
            writeFileSync(path.join(root, MARKER), JSON.stringify(options.marker ?? { schema: 1, tasks: [{ id, track: options.track ?? "a", treeSha256: HASH }] }));
        }

        return root;
    };

    it("loads a built folder, with the prompt limit of its track", async () => {
        const loaded = await loadReal(["a"], build("good"));

        expect(loaded.tasks.map((task) => [task.id, task.promptTimeoutMs])).toEqual([["a-go-flag-repeat", PROMPT_LIMITS_MS.a]]);
    });

    it("refuses a folder that was not built, a marker that does not name the task, and a missing folder", async () => {
        await expect(loadReal(["a"], build("no-marker", { marker: null }))).rejects.toThrow("not a built folder");
        await expect(loadReal(["a"], build("other-marker", { marker: { schema: 1, tasks: [] } }))).rejects.toThrow("does not name it as a task of track a");
        await expect(loadReal(["a"], undefined)).rejects.toThrow("name the folder build.mjs wrote");
        await expect(loadReal(["a"], path.join(folder, "nowhere"))).rejects.toThrow("not a built folder");
    });

    it("refuses a task whose manifest breaks a rule or whose check does not need the image", async () => {
        const late = build("late", { manifest: manifest({ mergedAt: "2026-09-01" }) });
        const hostCheck = build("host-check", { spec: { requireImage: false } });

        await expect(loadReal(["a"], late)).rejects.toThrow("mergedAt is a date after");
        await expect(loadReal(["a"], hostCheck)).rejects.toThrow("require the check image");
    });

    it("names a task the marker lists and the folder lacks", async () => {
        const root = build("missing", { marker: { schema: 1, tasks: [{ id: "a-go-flag-repeat", track: "a", treeSha256: HASH }, { id: "a-py-gone-away", track: "a", treeSha256: HASH }] } });

        await expect(loadReal(["a"], root)).rejects.toThrow("a-py-gone-away: named by the marker");
    });

    it("loads the first-party fixtures of track C from the repository: twenty-eight (four to a language, and harder ones: five in Go, five in Python and two in TypeScript, plus the two earlier ones), each with a limit", async () => {
        const { tasks } = await loadReal(["c"]);

        expect(tasks).toHaveLength(28);

        for (const [tag, count] of [["go", 9], ["py", 9], ["rs", 4], ["ts", 6]] as const) {
            expect(tasks.filter((task) => task.tags.includes(tag))).toHaveLength(count);
        }

        expect(tasks.filter((task) => task.tags.includes("hard")).map((task) => task.id)).toEqual(["c-go-05-request-id", "c-go-06-expiry-instant", "c-go-07-namespaces", "c-go-08-tombstones", "c-go-09-compaction", "c-py-05-pipeline-kinds", "c-py-06-spreadsheet-export", "c-py-07-quarantine", "c-py-08-checkpoint", "c-py-09-retry", "c-ts-05-suppress", "c-ts-06-delivery-failures"]);

        expect(tasks.every((task) => task.tags.includes("tc") && task.promptTimeoutMs === PROMPT_LIMITS_MS.c)).toBe(true);
    });

    it("knows the three tracks, and no other", () => {
        expect(["a", "b", "c"].every(isRealTrack)).toBe(true);
        expect(isRealTrack("d")).toBe(false);
    });
});
