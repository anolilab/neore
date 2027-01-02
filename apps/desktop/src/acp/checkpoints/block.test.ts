/**
 * Undoing one block of a turn's diff, over a real store and a temp folder: the block is named as the page names it, from the
 * patch the turn's summary shows, and the file is held to exactly what the record knows (`block.ts`, `index.ts#block`).
 */
import { chmodSync, existsSync, lstatSync, readFileSync, readlinkSync, renameSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { blockId, diffBlocks } from "@neore/ai/utils/diff-blocks";
import { describe, expect, it, vi } from "vitest";

import type { World } from "../testing/checkpoint-world";
import { git, trackedWorlds } from "../testing/checkpoint-world";
import { unifiedDiff } from "../unified-diff";
import { runRestore } from "./answer";

const world = trackedWorlds();

/** Forty numbered lines, with some of them replaced. */
const numbered = (replaced: Record<number, string> = {}, lineEnd = "\n", end = lineEnd): string =>
    `${Array.from({ length: 40 }, (_, index) => replaced[index + 1] ?? `line ${String(index + 1)}`).join(lineEnd)}${end}`;

/** One turn over `file`: recorded, written by the agent, recorded again. Returns the fingerprints of its blocks, in order. */
const turn = async (made: World, file: string, before: Buffer | string, after: Buffer | string) => {
    made.write(file, before);

    const { id } = await made.checkpoints.beforeTurn(made.root, { sessionId: "s1", turnId: "t1" });

    made.write(file, after);
    await made.checkpoints.afterTurn(made.root, "t1");

    const { patch } = unifiedDiff(file, before.toString(), after.toString());

    return { blocks: await Promise.all(diffBlocks(patch).map(async (block) => await blockId(block))), checkpointId: id };
};

/** The fingerprint of the first block the page would show of one file. */
const firstBlockOf = async (file: string, before: string, after: string): Promise<string> => {
    const [block] = diffBlocks(unifiedDiff(file, before, after).patch);

    return await blockId(block as { path: string; text: string });
};

const bytesOf = (made: World, file: string): string => readFileSync(path.join(made.folder, file), "utf8");

const said = async (made: World, checkpointId: string, block: string, redo = false): Promise<string> => {
    const outcome = await made.checkpoints.block(made.root, checkpointId, block, redo);

    if (outcome.status === "done") {
        return outcome.result.phrase;
    }

    return outcome.status === "refused" ? outcome.phrase : outcome.why;
};

const THREE = { 3: "THREE", 20: "TWENTY", 38: "THIRTY-EIGHT" };

/** A file with three blocks: near the start, in the middle and near the end. */
const threeBlocks = async (made: World) => await turn(made, "a.txt", numbered(), numbered(THREE));

describe("undoing one block", () => {
    it.each([
        ["first", 0, 3],
        ["middle", 1, 20],
        ["last", 2, 38],
    ] as const)("puts the %s block back as it was before the turn and leaves the others", async (_name, at, line) => {
        const made = world();
        const { blocks, checkpointId } = await threeBlocks(made);

        expect(blocks).toHaveLength(3);
        await expect(said(made, checkpointId, blocks[at] as string)).resolves.toBe("restored");

        const kept = Object.fromEntries(Object.entries(THREE).filter(([number]) => Number(number) !== line));

        expect(bytesOf(made, "a.txt")).toBe(numbered(kept));

        await expect(said(made, checkpointId, blocks[at] as string, true)).resolves.toBe("restored");
        expect(bytesOf(made, "a.txt")).toBe(numbered(THREE));
    });

    it("undoes further blocks of the same file one after another, and puts them back in any order", async () => {
        const made = world();
        // Seven unchanged lines between two changes: the closest two blocks can stand without being one.
        const { blocks, checkpointId } = await turn(made, "a.txt", numbered(), numbered({ 10: "TEN", 18: "EIGHTEEN" }));
        const [first, second] = blocks as [string, string];

        expect(blocks).toHaveLength(2);
        await expect(said(made, checkpointId, first)).resolves.toBe("restored");
        expect(bytesOf(made, "a.txt")).toBe(numbered({ 18: "EIGHTEEN" }));
        await expect(said(made, checkpointId, second)).resolves.toBe("restored");
        expect(bytesOf(made, "a.txt")).toBe(numbered());
        await expect(said(made, checkpointId, first, true)).resolves.toBe("restored");
        expect(bytesOf(made, "a.txt")).toBe(numbered({ 10: "TEN" }));
        await expect(said(made, checkpointId, second, true)).resolves.toBe("restored");
        expect(bytesOf(made, "a.txt")).toBe(numbered({ 10: "TEN", 18: "EIGHTEEN" }));
    });

    it("takes a block that removed lines and one that added them, which move the lines after them", async () => {
        const made = world();
        const before = numbered();
        const after = numbered().replace("line 3\nline 4\nline 5\n", "").replace("line 30\n", "line 30\nadded a\nadded b\n");
        const { blocks, checkpointId } = await turn(made, "a.txt", before, after);

        await expect(said(made, checkpointId, blocks[0] as string)).resolves.toBe("restored");
        expect(bytesOf(made, "a.txt")).toBe(before.replace("line 30\n", "line 30\nadded a\nadded b\n"));
        await expect(said(made, checkpointId, blocks[1] as string)).resolves.toBe("restored");
        expect(bytesOf(made, "a.txt")).toBe(before);
    });

    it.each([
        ["CRLF line endings", numbered({}, "\r\n"), numbered({ 3: "THREE", 38: "LATE" }, "\r\n")],
        ["no newline at the end", numbered({}, "\n", ""), numbered({ 3: "THREE", 40: "LAST" }, "\n", "")],
        ["a newline the turn added", numbered({}, "\n", ""), numbered({ 40: "LAST" })],
        ["a byte order mark", `\u{FEFF}${numbered()}`, `\u{FEFF}${numbered({ 1: "ONE", 38: "LATE" })}`],
    ])("keeps %s as recorded", async (_name, before, after) => {
        const made = world();
        const { blocks, checkpointId } = await turn(made, "a.txt", before, after);

        for (const block of blocks) {
            // eslint-disable-next-line no-await-in-loop -- one undo at a time, as the computer takes them
            await expect(said(made, checkpointId, block)).resolves.toBe("restored");
        }

        expect(readFileSync(path.join(made.folder, "a.txt")).equals(Buffer.from(before))).toBe(true);

        for (const block of blocks) {
            // eslint-disable-next-line no-await-in-loop -- one redo at a time, as the computer takes them
            await expect(said(made, checkpointId, block, true)).resolves.toBe("restored");
        }

        expect(readFileSync(path.join(made.folder, "a.txt")).equals(Buffer.from(after))).toBe(true);
    });

    it("keeps the file executable", async () => {
        const made = world();

        made.write("run.sh", numbered());
        chmodSync(path.join(made.folder, "run.sh"), 0o755);

        const { blocks, checkpointId } = await turn(made, "run.sh", numbered(), numbered({ 3: "THREE" }));

        await expect(said(made, checkpointId, blocks[0] as string)).resolves.toBe("restored");
        // eslint-disable-next-line no-bitwise -- the execute bits of a file mode
        expect(statSync(path.join(made.folder, "run.sh")).mode & 0o111).not.toBe(0);
    });

    it.each([
        ["in the block itself", numbered({ 3: "MINE", 20: "TWENTY", 38: "THIRTY-EIGHT" })],
        ["far from the block", numbered({ ...THREE, 30: "mine" })],
        ["by a line added above it", `mine\n${numbered(THREE)}`],
    ])("refuses a file that changed %s, and leaves it", async (_name, now) => {
        const made = world();
        const { blocks, checkpointId } = await threeBlocks(made);

        made.write("a.txt", now);

        await expect(said(made, checkpointId, blocks[0] as string)).resolves.toBe("folder_changed");
        expect(bytesOf(made, "a.txt")).toBe(now);
    });

    it("goes on from the turn's own file when the person took an undone block back by hand", async () => {
        const made = world();
        const { blocks, checkpointId } = await threeBlocks(made);

        await said(made, checkpointId, blocks[0] as string);
        made.write("a.txt", numbered(THREE));

        await expect(said(made, checkpointId, blocks[1] as string)).resolves.toBe("restored");
        expect(bytesOf(made, "a.txt")).toBe(numbered({ 3: "THREE", 38: "THIRTY-EIGHT" }));
    });

    it("says done for a block that is already so, and writes nothing", async () => {
        const made = world();
        const { blocks, checkpointId } = await threeBlocks(made);

        await said(made, checkpointId, blocks[0] as string);

        const { ino, mtimeMs } = statSync(path.join(made.folder, "a.txt"));

        await expect(said(made, checkpointId, blocks[0] as string)).resolves.toBe("restored");
        expect(statSync(path.join(made.folder, "a.txt"))).toMatchObject({ ino, mtimeMs });
    });

    it.each([
        ["a new file", undefined, "new\n"],
        ["a deleted file", "old\n", undefined],
        ["a binary file", Buffer.from("a\u{0}\nb\n"), Buffer.from("a\u{0}\nc\n")],
        ["a file that is not UTF-8", Buffer.from([0x61, 0xff, 0x0a]), Buffer.from([0x62, 0xff, 0x0a])],
    ] as const)("has no block to undo in %s", async (_name, before, after) => {
        const made = world();

        if (before !== undefined) {
            made.write("f", before);
        }

        const { id } = await made.checkpoints.beforeTurn(made.root, { sessionId: "s1", turnId: "t1" });

        if (after === undefined) {
            made.writer.remove("f", "any");
        } else {
            made.write("f", after);
        }

        await made.checkpoints.afterTurn(made.root, "t1");

        // The fingerprint a lossy reading of the two sides would give, made without `diffBlocks`, which offers none of a new or deleted file.
        const { patch } = unifiedDiff("f", before?.toString() ?? null, after?.toString() ?? null);
        const text = patch.slice(patch.indexOf("@@ "), -1);

        await expect(said(made, id, await blockId({ path: "f", text }))).resolves.toBe("block_unavailable");

        const file = path.join(made.folder, "f");

        expect(existsSync(file) ? readFileSync(file) : undefined).toStrictEqual(after === undefined ? undefined : Buffer.from(after));
    });

    it("gives up a search the store takes too long for, writing nothing and letting the lock go", async () => {
        const made = world();
        const { blocks, checkpointId } = await threeBlocks(made);
        const slow = vi.spyOn(made.checkpoints as unknown as { timeLeft: () => () => number }, "timeLeft").mockReturnValue(() => {
            throw new Error("the recorded files were not read in time");
        });

        await expect(made.checkpoints.block(made.root, checkpointId, blocks[0] as string, false)).rejects.toThrow("in time");
        expect(bytesOf(made, "a.txt")).toBe(numbered(THREE));

        slow.mockRestore();

        await expect(said(made, checkpointId, blocks[0] as string)).resolves.toBe("restored");
    });

    it("refuses a file that became a link, even one whose text is the very bytes the record expects, and leaves it", async () => {
        const made = world();
        const { blocks, checkpointId } = await threeBlocks(made);
        const outside = await mkdtemp(path.join(tmpdir(), "neore-block-link-"));

        renameSync(path.join(made.folder, "a.txt"), path.join(outside, "kept.txt"));
        // A link holds its target's text as its content: this one's is what the file must hold for the block to be found, so only its mode refuses it.
        symlinkSync(numbered(THREE), path.join(made.folder, "a.txt"));

        await expect(said(made, checkpointId, blocks[0] as string)).resolves.toBe("folder_changed");
        expect(lstatSync(path.join(made.folder, "a.txt")).isSymbolicLink()).toBe(true);
        expect(readlinkSync(path.join(made.folder, "a.txt"))).toBe(numbered(THREE));
    });

    it("refuses a path whose folder now leads out of the shared folder", async () => {
        const made = world();
        const { blocks, checkpointId } = await turn(made, "sub/a.txt", numbered(), numbered(THREE));
        const outside = await mkdtemp(path.join(tmpdir(), "neore-block-out-"));

        await mkdir(path.join(outside, "sub"));
        await writeFile(path.join(outside, "sub", "a.txt"), numbered(THREE));
        renameSync(path.join(made.folder, "sub"), path.join(outside, "kept"));
        symlinkSync(path.join(outside, "sub"), path.join(made.folder, "sub"));

        await expect(said(made, checkpointId, blocks[0] as string)).resolves.toBe("folder_changed");
        expect(readFileSync(path.join(outside, "sub", "a.txt"), "utf8")).toBe(numbered(THREE));
    });

    it("refuses while an agent works in the folder, with the folder's switch off, and for a block it does not know", async () => {
        const made = world();
        const { blocks, checkpointId } = await threeBlocks(made);
        const [first] = blocks as [string];

        made.set.busy = true;
        await expect(said(made, checkpointId, first)).resolves.toBe("session_running");
        made.set.busy = false;
        made.set.enabled = false;
        await expect(said(made, checkpointId, first)).resolves.toBe("not_enabled");
        made.set.enabled = true;
        await expect(said(made, checkpointId, "0".repeat(64))).resolves.toBe("block_unavailable");
        await expect(said(made, `ckpt_${"0".repeat(40)}`, first)).resolves.toBe("checkpoint_gone");
        expect(bytesOf(made, "a.txt")).toBe(numbered(THREE));
    });

    it("is journaled like a restore: the window can undo it, and its bytes outlive the store's upkeep", async () => {
        const made = world();
        const { blocks, checkpointId } = await threeBlocks(made);
        const outcome = await made.checkpoints.block(made.root, checkpointId, blocks[0] as string, false);
        const restoreId = outcome.status === "done" ? outcome.result.restoreId : "";

        await made.checkpoints.beforeTurn(made.root, { sessionId: "s1", turnId: "t2" });
        await made.checkpoints.afterTurn(made.root, "t2");
        await made.checkpoints.idle();

        const references = git(made.dataDirectory, "--git-dir", path.join(made.dataDirectory, "checkpoints", "f1", "git"), "for-each-ref", "--format=%(refname)");

        expect(references).toContain(`refs/neore/new-${restoreId}`);

        await made.checkpoints.undo(made.root, restoreId);

        expect(bytesOf(made, "a.txt")).toBe(numbered(THREE));
    });

    it("leaves a file an undo wrote ticked for a restore of the files, until the person edits it", async () => {
        const made = world();
        const { blocks, checkpointId } = await threeBlocks(made);

        await said(made, checkpointId, blocks[0] as string);

        // A later turn that leaves the file alone: the undo then lies between two turns, and before the folder as it is now.
        await made.checkpoints.beforeTurn(made.root, { sessionId: "s1", turnId: "t2" });
        made.write("b.txt", "later\n");
        await made.checkpoints.afterTurn(made.root, "t2");

        const edited = async (): Promise<boolean | undefined> => {
            const planned = await made.checkpoints.plan(made.root, checkpointId);

            return planned.status === "planned" ? planned.plan.rows.find((row) => row.path === "a.txt")?.edited : undefined;
        };

        await expect(edited()).resolves.toBe(false);
        made.write("a.txt", "mine\n");
        await expect(edited()).resolves.toBe(true);
    });

    it("is on the record once a Finish ends the undo the app stopped in, so that the next block can go", async () => {
        const made = world();
        const { blocks, checkpointId } = await threeBlocks(made);
        const [first, second] = blocks as [string, string];

        made.crashIn(1);
        await expect(made.checkpoints.block(made.root, checkpointId, first, false)).rejects.toThrow("the app stopped here");

        const [journal] = await made.checkpoints.interrupted(made.root);

        await expect(made.checkpoints.finish(made.root, journal?.id ?? "")).resolves.toMatchObject({ phrase: "restored", restored: 1 });
        await expect(said(made, checkpointId, second)).resolves.toBe("restored");
        expect(bytesOf(made, "a.txt")).toBe(numbered({ 38: "THIRTY-EIGHT" }));
    });

    it("does not record a block as undone when the window's Undo of the stopped undo is itself stopped and then finished", async () => {
        const made = world();
        const { blocks, checkpointId } = await threeBlocks(made);
        const [first, second, third] = blocks as [string, string, string];

        await expect(said(made, checkpointId, first)).resolves.toBe("restored");

        made.crashIn(1);
        await expect(made.checkpoints.block(made.root, checkpointId, second, false)).rejects.toThrow("the app stopped here");

        const [stopped] = await made.checkpoints.interrupted(made.root);

        // The Undo that would put the second block back is cut off as well, so the window offers its Finish.
        made.crashIn(1);
        await expect(made.checkpoints.undo(made.root, stopped?.id ?? "")).rejects.toThrow("the app stopped here");

        const [undoOfIt] = await made.checkpoints.interrupted(made.root);

        expect(undoOfIt?.undoOf).toBe(stopped?.id);
        await expect(made.checkpoints.finish(made.root, undoOfIt?.id ?? "")).resolves.toMatchObject({ phrase: "restored" });
        expect(bytesOf(made, "a.txt")).toBe(numbered({ 20: "TWENTY", 38: "THIRTY-EIGHT" }));

        const [record] = await made.checkpoints.list(made.root);

        expect(record?.undone).toStrictEqual([first]);
        await expect(said(made, checkpointId, third)).resolves.toBe("restored");
        expect(bytesOf(made, "a.txt")).toBe(numbered({ 20: "TWENTY" }));
    });

    it("compares the file's own bytes: a rewrite of the same size and time, which the capture cannot see, is refused", async () => {
        const made = world();
        const file = path.join(made.folder, "a.txt");
        // Long enough ago that the capture trusts what it read at that size and time.
        const then = new Date(Date.now() - 3_600_000);

        made.write("a.txt", numbered());

        const { id } = await made.checkpoints.beforeTurn(made.root, { sessionId: "s1", turnId: "t1" });

        made.write("a.txt", numbered(THREE));
        utimesSync(file, then, then);
        await made.checkpoints.afterTurn(made.root, "t1");

        const block = await firstBlockOf("a.txt", numbered(), numbered(THREE));
        const mine = numbered({ ...THREE, 30: "LINE 30" });

        writeFileSync(file, mine);
        utimesSync(file, then, then);

        await expect(said(made, id, block)).resolves.toBe("folder_changed");
        expect(bytesOf(made, "a.txt")).toBe(mine);
    });

    it("records nothing when the file changes between the compare and the write", async () => {
        const made = world();
        const { blocks, checkpointId } = await threeBlocks(made);

        made.set.beforeWrite = () => {
            made.set.beforeWrite = undefined;
            made.write("a.txt", "mine\n");
        };

        await expect(said(made, checkpointId, blocks[0] as string)).resolves.toBe("folder_changed");
        expect(bytesOf(made, "a.txt")).toBe("mine\n");

        const [record] = await made.checkpoints.list(made.root);

        expect(record?.undone).toBeUndefined();
    });

    it("writes nothing when the pairing the call was signed under ends while the block is looked for", async () => {
        const made = world();
        const { blocks, checkpointId } = await threeBlocks(made);

        // The search's clock is made between the first look at the pairing and the write.
        vi.spyOn(made.checkpoints as unknown as { timeLeft: () => () => number }, "timeLeft").mockImplementation(() => {
            made.set.withdrawn = true;

            return () => 60_000;
        });

        await expect(said(made, checkpointId, blocks[0] as string)).resolves.toBe("not_enabled");
        expect(bytesOf(made, "a.txt")).toBe(numbered(THREE));
    });

    it("keeps the undone blocks of the turn's other files on the record", async () => {
        const made = world();
        const files = ["a.txt", "b.txt"];

        for (const file of files) {
            made.write(file, numbered());
        }

        const { id } = await made.checkpoints.beforeTurn(made.root, { sessionId: "s1", turnId: "t1" });

        for (const file of files) {
            made.write(file, numbered(THREE));
        }

        await made.checkpoints.afterTurn(made.root, "t1");

        const named = await Promise.all(files.map(async (file) => await firstBlockOf(file, numbered(), numbered(THREE))));

        for (const block of named) {
            // eslint-disable-next-line no-await-in-loop -- one undo at a time, as the computer takes them
            await expect(said(made, id, block)).resolves.toBe("restored");
        }

        const [record] = await made.checkpoints.list(made.root);

        expect(record?.undone).toStrictEqual(named);
    });

    it("finds a block past the first group of changed files", async () => {
        const made = world();
        const files = Array.from({ length: 501 }, (_, index) => `f${String(index).padStart(3, "0")}`);

        for (const file of files) {
            made.write(file, "before\n");
        }

        const { id } = await made.checkpoints.beforeTurn(made.root, { sessionId: "s1", turnId: "t1" });

        for (const file of files) {
            made.write(file, `after ${file}\n`);
        }

        await made.checkpoints.afterTurn(made.root, "t1");

        // Five hundred files on a busy machine can take longer than the search's own time, which another case holds.
        vi.spyOn(made.checkpoints as unknown as { timeLeft: () => () => number }, "timeLeft").mockReturnValue(() => 60_000);

        await expect(said(made, id, await firstBlockOf("f500", "before\n", "after f500\n"))).resolves.toBe("restored");
        expect(bytesOf(made, "f500")).toBe("before\n");
    });

    it("answers a signed call with counts, or the fixed word of why not", async () => {
        const made = world();
        const { blocks, checkpointId } = await threeBlocks(made);
        const call = { block: blocks[0] as string, checkpointId, dryRun: false, selected: [] };

        await expect(runRestore(made.checkpoints, made.root, call)).resolves.toBe('{"counts":{"restored":1,"skipped":0},"phrase":"restored"}');
        made.write("a.txt", "something else\n");
        await expect(runRestore(made.checkpoints, made.root, { ...call, redo: true })).rejects.toThrow("folder_changed");
    });
});
