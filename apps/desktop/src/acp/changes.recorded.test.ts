/**
 * The change summary of a turn whose states were recorded, over a real store and a temp folder, and of one whose agent reports passages of a file
 * instead of the file (`changes.ts`, "What a file is shown from").
 */
import { linkSync, symlinkSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import type { RecordedReader } from "./changes";
import { MAX_PATCH_BYTES, TurnChanges } from "./changes";
import type { World } from "./testing/checkpoint-world";
import { trackedWorlds } from "./testing/checkpoint-world";
import { excerptHeading } from "./unified-diff";

const world = trackedWorlds();

/** Forty numbered lines, with some of them replaced. */
const numbered = (replaced: Record<number, string> = {}, end = "\n", lineEnd = "\n"): string =>
    `${Array.from({ length: 40 }, (_, index) => replaced[index + 1] ?? `line ${String(index + 1)}`).join(lineEnd)}${end}`;

type Reported = [file: string, oldText: string | null, newText: string];

const report = (changes: TurnChanges, made: World, id: string, ...passages: Reported[]): void => {
    const content = passages.map(([file, oldText, newText]) => {
        return { newText, oldText, path: path.join(made.folder, file), type: "diff" };
    });

    changes.note({ id, kind: "edit", status: "completed" }, { content });
};

const recordedOf =
    (made: World): RecordedReader =>
    async (paths, limits) =>
        await made.checkpoints.turnFiles(made.root, "t1", paths, limits);

/** One turn: the folder is recorded, `work` is the agent (its writes and what it reports), and the folder is recorded again. */
const turn = async (made: World, work: (changes: TurnChanges) => Promise<void> | void, scrub: (text: string) => string = (text) => text) => {
    await made.checkpoints.beforeTurn(made.root, { sessionId: "s1", turnId: "t1" });

    const changes = new TurnChanges(made.folder, scrub);

    await work(changes);
    await made.checkpoints.afterTurn(made.root, "t1");

    return changes;
};

const TWO_BLOCKS = [
    "--- a/a.txt",
    "+++ b/a.txt",
    "@@ -7,7 +7,7 @@",
    " line 7",
    " line 8",
    " line 9",
    "-line 10",
    "+TEN",
    " line 11",
    " line 12",
    " line 13",
    "@@ -27,7 +27,7 @@",
    " line 27",
    " line 28",
    " line 29",
    "-line 30",
    "+THIRTY",
    " line 31",
    " line 32",
    " line 33",
    "",
].join("\n");

const EXCERPTS = [
    "--- a/a.txt",
    "+++ b/a.txt",
    `@@ -1,1 +1,1 @@${excerptHeading(1)}`,
    "-line 10",
    String.raw`\ No newline at end of file`,
    "+TEN",
    String.raw`\ No newline at end of file`,
    `@@ -1,1 +1,1 @@${excerptHeading(2)}`,
    "-line 30",
    String.raw`\ No newline at end of file`,
    "+THIRTY",
    String.raw`\ No newline at end of file`,
    "",
].join("\n");

/** The agent edits two lines of `a.txt` and reports each as the edited passage alone. */
const twoPassages = (made: World) => (changes: TurnChanges) => {
    made.write("a.txt", numbered({ 10: "TEN" }));
    report(changes, made, "1", ["a.txt", "line 10", "TEN"]);
    made.write("a.txt", numbered({ 10: "TEN", 30: "THIRTY" }));
    report(changes, made, "2", ["a.txt", "line 30", "THIRTY"]);
};

describe("a turn whose states were recorded", () => {
    it("shows the file's own blocks, whatever passages the agent reported", async () => {
        const made = world();

        made.write("a.txt", numbered());

        const changes = await turn(made, twoPassages(made));

        await expect(changes.summary(recordedOf(made))).resolves.toEqual({ files: [{ added: 2, path: "a.txt", removed: 2 }], patch: TWO_BLOCKS });
    });

    it("keeps CRLF line endings and a missing final newline as the file has them", async () => {
        const made = world();

        made.write("crlf.txt", "one\r\ntwo\r\nthree\r\n");
        made.write("open.txt", "one\ntwo");

        const changes = await turn(made, (recorder) => {
            made.write("crlf.txt", "one\r\n2\r\nthree\r\n");
            report(recorder, made, "1", ["crlf.txt", "two", "2"]);
            made.write("open.txt", "one\n2");
            report(recorder, made, "2", ["open.txt", "two", "2"]);
        });
        const summary = await changes.summary(recordedOf(made));

        expect(summary?.files).toEqual([
            { added: 1, path: "crlf.txt", removed: 1 },
            { added: 1, path: "open.txt", removed: 1 },
        ]);
        expect(summary?.patch).toContain("@@ -1,3 +1,3 @@\n one\r\n-two\r\n+2\r\n three\r\n");
        expect(summary?.patch).toContain("@@ -1,2 +1,2 @@\n one\n-two\n\\ No newline at end of file\n+2\n\\ No newline at end of file\n");
    });

    it("shows a created file and a deleted one where the agent's own report says the same", async () => {
        const made = world();

        made.write("gone.txt", "was here\n");

        const changes = await turn(made, async (recorder) => {
            made.write("new.txt", "fresh\n");
            report(recorder, made, "1", ["new.txt", null, "fresh\n"]);
            recorder.note({ id: "2", kind: "delete", status: "pending" }, { locations: [{ path: path.join(made.folder, "gone.txt") }] });
            // The delete call's earlier text is read before the file goes.
            await new Promise((resolve) => {
                setTimeout(resolve, 100);
            });
            made.writer.remove("gone.txt", "any");
            recorder.note({ id: "2", kind: "delete", status: "completed" }, {});
        });
        const summary = await changes.summary(recordedOf(made));

        expect(summary?.files).toEqual([
            { added: 0, path: "gone.txt", removed: 1 },
            { added: 1, path: "new.txt", removed: 0 },
        ]);
        expect(summary?.patch).toContain("--- a/gone.txt\n+++ /dev/null\n@@ -1,1 +0,0 @@\n-was here\n");
        expect(summary?.patch).toContain("--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,1 @@\n+fresh\n");
    });

    it.each([
        ["an ignored file", ".gitignore", "a.log"],
        ["a file with a secret's name", undefined, ".env"],
    ])("shows %s from what was reported, never as created or deleted", async (_name, ignore, file) => {
        const made = world();

        if (ignore !== undefined) {
            made.write(ignore, "*.log\n");
        }

        made.write(file, "one\ntwo\n");

        const changes = await turn(made, (recorder) => {
            made.write(file, "one\n2\n");
            report(recorder, made, "1", [file, "two", "2"]);
        });
        const summary = await changes.summary(recordedOf(made));

        expect(summary?.files).toEqual([{ added: 1, path: file, removed: 1 }]);
        expect(summary?.patch).toContain(excerptHeading(1));
        expect(summary?.patch).not.toContain("/dev/null");
    });

    it("shows changes too far apart to match from the reports, not the whole file as rewritten", async () => {
        const made = world();
        const long = (replaced: Record<number, string> = {}): string =>
            `${Array.from({ length: 3000 }, (_, index) => replaced[index + 1] ?? `line ${String(index + 1)}`).join("\n")}\n`;

        made.write("long.txt", long());

        const changes = await turn(made, (recorder) => {
            made.write("long.txt", long({ 5: "FIVE" }));
            report(recorder, made, "1", ["long.txt", "line 5", "FIVE"]);
            made.write("long.txt", long({ 5: "FIVE", 2990: "NEAR THE END" }));
            report(recorder, made, "2", ["long.txt", "line 2990", "NEAR THE END"]);
        });
        const summary = await changes.summary(recordedOf(made));

        expect(summary?.files).toEqual([{ added: 2, path: "long.txt", removed: 2 }]);
        expect(summary?.patch).toContain(excerptHeading(2));
    });

    it("does not show a file that grew past the capture's size cap as deleted", async () => {
        const made = world();

        made.write("big.txt", "small\n");

        const changes = await turn(made, (recorder) => {
            made.write("big.txt", `small\n${"x".repeat(5 * 1024 * 1024)}\n`);
            report(recorder, made, "1", ["big.txt", "small", "small"]);
            report(recorder, made, "2", ["big.txt", "", "x\n"]);
        });
        const summary = await changes.summary(recordedOf(made));

        expect(summary?.patch).not.toContain("+++ /dev/null");
    });

    it.each([
        ["not UTF-8", Buffer.from([0x6f, 0xff, 0x0a])],
        ["binary", Buffer.from([0x6f, 0x00, 0x0a])],
        ["over the diff's size cap", Buffer.from(`${"x".repeat(1024 * 1024)}\n`)],
    ])("shows a file that is %s as it does without recorded states", async (_name, content) => {
        const made = world();

        made.write("a.bin", content);

        const changes = await turn(made, (recorder) => {
            made.write("a.bin", Buffer.concat([content, Buffer.from("more\n")]));
            report(recorder, made, "1", ["a.bin", "old", "new"]);
        });

        await expect(changes.summary(recordedOf(made))).resolves.toEqual({
            files: [{ added: 1, path: "a.bin", removed: 1 }],
            patch: "--- a/a.bin\n+++ b/a.bin\n@@ -1,1 +1,1 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n",
        });
    });

    it("shows a path that is a link, or has two names, from what was reported", async () => {
        const made = world();

        made.write("real.txt", "one\n");
        symlinkSync("real.txt", path.join(made.folder, "link.txt"));
        made.write("first.txt", "one\n");
        linkSync(path.join(made.folder, "first.txt"), path.join(made.folder, "second.txt"));

        const changes = await turn(made, (recorder) => {
            made.write("real.txt", "two\n");
            report(recorder, made, "1", ["link.txt", "one\n", "two\n"]);
            report(recorder, made, "2", ["first.txt", "one\n", "two\n"]);
        });
        const summary = await changes.summary(recordedOf(made));

        expect(summary?.patch).toContain("+++ b/link.txt\n@@ -1,1 +1,1 @@");
        expect(summary?.patch).toContain("+++ b/first.txt\n@@ -1,1 +1,1 @@");
        expect(summary?.patch).not.toContain("/dev/null");
    });

    it("masks the recorded text as it does the reported one", async () => {
        const made = world();

        made.write("a.txt", "key=hunter2\nmode=a\n");

        const changes = await turn(
            made,
            (recorder) => {
                made.write("a.txt", "key=hunter2\nmode=b\n");
                report(recorder, made, "1", ["a.txt", "mode=a", "mode=b"]);
            },
            (text) => text.replaceAll("hunter2", "•••"),
        );
        const summary = await changes.summary(recordedOf(made));

        expect(summary?.patch).toContain(" key=•••\n");
        expect(summary?.patch).not.toContain("hunter2");
    });

    it("keeps the counts and drops the patch when the files' own diff does not fit", async () => {
        const made = world();
        const long = (word: string) => `${Array.from({ length: 1800 }, (_, index) => `${word} ${String(index)} ${"y".repeat(40)}`).join("\n")}\n`;

        made.write("a.txt", long("old"));

        const changes = await turn(made, (recorder) => {
            made.write("a.txt", long("new"));
            report(recorder, made, "1", ["a.txt", "old 1", "new 1"]);
        });
        const summary = await changes.summary(recordedOf(made));

        expect(Buffer.byteLength(long("old") + long("new"))).toBeGreaterThan(MAX_PATCH_BYTES);
        expect(summary).toEqual({ files: [{ added: 1800, path: "a.txt", removed: 1800 }], patch: { tooLarge: true } });
    });

    it.each<[string, (made: World) => RecordedReader]>([
        ["has no state after it", (made) => async (paths, limits) => await made.checkpoints.turnFiles(made.root, "no such turn", paths, limits)],
        [
            "cannot be read",
            () => async () => {
                throw new Error("the store is gone");
            },
        ],
        ["does not fit the turn's room", (made) => async (paths, limits) => await made.checkpoints.turnFiles(made.root, "t1", paths, { ...limits, maxBytes: 10 })],
    ])("falls back to what was reported when the record %s", async (_name, reader) => {
        const made = world();

        made.write("a.txt", numbered());

        const changes = await turn(made, twoPassages(made));

        await expect(changes.summary(reader(made))).resolves.toEqual({ files: [{ added: 2, path: "a.txt", removed: 2 }], patch: EXCERPTS });
    });

    it("reads no record of a turn whose before state was not recorded", async () => {
        const made = world();

        made.write("a.txt", numbered());
        made.set.enabled = false;
        await made.checkpoints.beforeTurn(made.root, { sessionId: "s1", turnId: "t1" });
        made.set.enabled = true;

        await expect(made.checkpoints.turnFiles(made.root, "t1", ["a.txt"], { maxBytes: 1024, maxFileBytes: 1024 })).resolves.toBeUndefined();
    });
});

describe("a turn with no recorded states", () => {
    it("shows each reported passage on its own, marked, and never joins the first to the last", async () => {
        const made = world();

        made.write("a.txt", numbered());

        const changes = new TurnChanges(made.folder, (text) => text);

        twoPassages(made)(changes);

        await expect(changes.summary()).resolves.toEqual({ files: [{ added: 2, path: "a.txt", removed: 2 }], patch: EXCERPTS });
    });

    it("keeps every passage of one update", async () => {
        const made = world();

        made.write("a.txt", numbered({ 10: "TEN", 30: "THIRTY" }));

        const changes = new TurnChanges(made.folder, (text) => text);

        report(changes, made, "1", ["a.txt", "line 10", "TEN"], ["a.txt", "line 30", "THIRTY"]);

        await expect(changes.summary()).resolves.toEqual({ files: [{ added: 2, path: "a.txt", removed: 2 }], patch: EXCERPTS });
    });

    it("keeps apart edits that do not follow on where the file cannot be read", async () => {
        const made = world();
        const changes = new TurnChanges(made.folder, (text) => text);

        made.write("a.txt", `${"x".repeat(1024 * 1024)}\n`);
        report(changes, made, "1", ["a.txt", "line 10", "TEN"]);
        report(changes, made, "2", ["a.txt", "line 30", "THIRTY"]);

        await expect(changes.summary()).resolves.toEqual({ files: [{ added: 2, path: "a.txt", removed: 2 }], patch: EXCERPTS });
    });

    it("joins whole-file reports as one change, unmarked, whatever the line endings", async () => {
        const made = world();
        const changes = new TurnChanges(made.folder, (text) => text);

        made.write("a.txt", numbered({ 10: "TEN", 30: "THIRTY" }, "\n", "\r\n"));
        report(changes, made, "1", ["a.txt", numbered(), numbered({ 10: "TEN" })]);
        report(changes, made, "2", ["a.txt", numbered({ 10: "TEN" }), numbered({ 10: "TEN", 30: "THIRTY" })]);

        await expect(changes.summary()).resolves.toEqual({ files: [{ added: 2, path: "a.txt", removed: 2 }], patch: TWO_BLOCKS });
    });
});
