import { appendFileSync, existsSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import type { World } from "../testing/checkpoint-world";
import { git, trackedWorlds } from "../testing/checkpoint-world";
import { folderKey, WorktreeLocks } from "../worktree-locks";
import { CheckpointStore, removeFolderStores, removeUnapprovedStores } from "./store";
import type { Journal, PlanRow } from "./types";

const world = trackedWorlds();

/** What the writer names a file it moved aside, or has made ready. */
const LEFT = /^\.neore-restore-/u;

/** Whether the disk the tests run on takes `Foo` and `foo` for one name, as macOS does by default. */
const foldsCase = ((): boolean => {
    const folder = mkdtempSync(path.join(tmpdir(), "case-"));

    writeFileSync(path.join(folder, "probe"), "");

    const folds = existsSync(path.join(folder, "PROBE"));

    rmSync(folder, { force: true, recursive: true });

    return folds;
})();

/** One agent turn: the state before, what `change` does to the folder, the state after. Returns the checkpoint's id. */
const turn = async (made: World, name: string, change: () => void, sessionId = "s1"): Promise<string> => {
    const event = await made.checkpoints.beforeTurn(made.root, { sessionId, turnId: name });

    change();
    await made.checkpoints.afterTurn(made.root, name);

    return event.id;
};

const planOf = async (made: World, id: string) => {
    const result = await made.checkpoints.plan(made.root, id);

    if (result.status !== "planned") {
        throw new Error(`refused: ${result.phrase}`);
    }

    return result.plan;
};

const paths = (rows: ReadonlyArray<PlanRow>): string[] => rows.map((row) => row.path);
const everything = (rows: ReadonlyArray<PlanRow>): number[] => rows.map((_row, index) => index);
const unedited = (rows: ReadonlyArray<PlanRow>): number[] => rows.flatMap((row, index) => (row.edited || row.conflict ? [] : [index]));

/** Three prompts: the first makes a.txt, the second edits it and adds b.txt, the third adds c.txt and removes nothing. Returns each checkpoint's id. */
const threeTurns = async (made: World): Promise<[string, string, string]> => {
    made.write("unrelated.txt", "mine\n");

    const first = await turn(made, "t1", () => made.write("a.txt", "a v1\n"));
    const second = await turn(made, "t2", () => {
        made.write("a.txt", "a v2\n");
        made.write("b.txt", "b\n");
    });
    const third = await turn(made, "t3", () => made.write("c.txt", "c\n"));

    return [first, second, third];
};

describe("restoring to before a prompt", () => {
    it("lists exactly what later prompts changed and puts those files back, leaving the rest alone", async () => {
        const made = world();
        const [, second] = await threeTurns(made);
        const plan = await planOf(made, second);

        expect(plan.rows).toEqual([
            { conflict: false, edited: false, op: "restore", path: "a.txt" },
            { conflict: false, edited: false, op: "delete", path: "b.txt" },
            { conflict: false, edited: false, op: "delete", path: "c.txt" },
        ]);

        const done = await made.checkpoints.apply(made.root, second, plan.token, everything(plan.rows));

        expect(done).toMatchObject({ result: { phrase: "restored", restored: 3, skipped: 0 }, status: "done" });
        expect(made.readAll()).toEqual({ "a.txt": "a v1\n", "unrelated.txt": "mine\n" });
    });

    it("shows a change made between turns as edited and unticked, keeps it unless ticked, and replaces it when ticked", async () => {
        const made = world();
        const [, second] = await threeTurns(made);

        // The person edits a file after the last turn ended.
        made.write("b.txt", "b edited by hand\n");

        const plan = await planOf(made, second);

        expect(plan.rows.find((row) => row.path === "b.txt")).toMatchObject({ edited: true, op: "delete" });
        expect(plan.rows.find((row) => row.path === "c.txt")).toMatchObject({ edited: false });

        await made.checkpoints.apply(made.root, second, plan.token, unedited(plan.rows));
        expect(made.readAll()).toEqual({ "a.txt": "a v1\n", "b.txt": "b edited by hand\n", "unrelated.txt": "mine\n" });

        const again = await planOf(made, second);

        expect(paths(again.rows)).toEqual(["b.txt"]);
        await made.checkpoints.apply(made.root, second, again.token, everything(again.rows));
        expect(made.readAll()).toEqual({ "a.txt": "a v1\n", "unrelated.txt": "mine\n" });
    });

    it("lists a file that is on disk and in no recorded state as a conflict, and does not touch it unless it is ticked", async () => {
        const made = world();
        const [, second] = await threeTurns(made);

        made.write("notes-by-hand.txt", "typed after the last turn\n");

        const plan = await planOf(made, second);
        const row = plan.rows.find((candidate) => candidate.path === "notes-by-hand.txt");

        expect(row).toEqual({ conflict: true, edited: true, op: "delete", path: "notes-by-hand.txt" });

        await made.checkpoints.apply(made.root, second, plan.token, unedited(plan.rows));
        expect(made.readAll()["notes-by-hand.txt"]).toBe("typed after the last turn\n");
    });

    it("leaves a secret-named file and a file under an ignored folder exactly as they are", async () => {
        const made = world();

        made.write(".gitignore", "node_modules/\n");

        const first = await turn(made, "t1", () => {
            made.write(".env", "TOKEN=agent\n");
            made.write("node_modules/pkg/index.js", "agent\n");
            made.write("src/a.ts", "agent\n");
        });
        const plan = await planOf(made, first);

        expect(paths(plan.rows)).toEqual(["src/a.ts"]);
        await made.checkpoints.apply(made.root, first, plan.token, everything(plan.rows));

        const left = made.readAll();

        expect(left[".env"]).toBe("TOKEN=agent\n");
        expect(left["node_modules/pkg/index.js"]).toBe("agent\n");
        expect(left["src/a.ts"]).toBeUndefined();
    });

    it("restores a link as a link", async () => {
        const made = world();

        made.write("target.txt", "t\n");
        symlinkSync("target.txt", path.join(made.folder, "ln"));

        const first = await turn(made, "t1", () => {
            // The agent replaces the link with a plain file of its own.
            rmSync(path.join(made.folder, "ln"));
            made.write("ln", "not a link any more\n");
        });
        const plan = await planOf(made, first);

        expect(plan.rows).toEqual([{ conflict: false, edited: false, op: "restore", path: "ln" }]);
        await made.checkpoints.apply(made.root, first, plan.token, [0]);
        expect(made.readAll()).toEqual({ ln: "-> target.txt", "target.txt": "t\n" });
    });

    it("refuses a plan the folder has moved on from, and a plan used once", async () => {
        const made = world();
        const [, second] = await threeTurns(made);
        const plan = await planOf(made, second);

        made.write("c.txt", "changed after the dialog opened\n");

        const refused = await made.checkpoints.apply(made.root, second, plan.token, everything(plan.rows));

        expect(refused).toEqual({ phrase: "folder_changed", status: "refused" });
        expect(made.readAll()["c.txt"]).toBe("changed after the dialog opened\n");

        const fresh = await planOf(made, second);

        await made.checkpoints.apply(made.root, second, fresh.token, everything(fresh.rows));
        expect(await made.checkpoints.apply(made.root, second, fresh.token, everything(fresh.rows))).toEqual({ phrase: "folder_changed", status: "refused" });
    });

    it("refuses while a session of the root runs, with the switch off, and for a checkpoint that is gone", async () => {
        const made = world();
        const [, second] = await threeTurns(made);

        made.set.busy = true;
        expect(await made.checkpoints.plan(made.root, second)).toEqual({ phrase: "session_running", status: "refused" });
        expect(await made.checkpoints.apply(made.root, second, "0".repeat(64), [])).toEqual({ phrase: "session_running", status: "refused" });
        made.set.busy = false;
        made.set.enabled = false;
        expect(await made.checkpoints.plan(made.root, second)).toEqual({ phrase: "not_enabled", status: "refused" });
        made.set.enabled = true;
        expect(await made.checkpoints.plan(made.root, `ckpt_${"0".repeat(40)}`)).toEqual({ phrase: "checkpoint_gone", status: "refused" });
        expect(made.readAll()["c.txt"]).toBe("c\n");
    });

    describe("when the pairing the call was signed under is over", () => {
        it("refuses one that waited for the root's lock meanwhile", async () => {
            const locks = new WorktreeLocks();
            const made = world({ locks });
            const [, second] = await threeTurns(made);
            const plan = await planOf(made, second);
            const before = made.readAll();
            let release!: () => void;
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
            const held = new Promise<void>((resolve) => {
                release = resolve;
            });
            const holding = locks.run(folderKey(made.root.folderId), async () => await held);
            const applying = made.checkpoints.apply(made.root, second, plan.token, everything(plan.rows));

            made.set.withdrawn = true;
            release();
            await holding;

            expect(await applying).toEqual({ phrase: "not_enabled", status: "refused" });
            expect(made.readAll()).toEqual(before);
        });

        it("refuses one that is still reading the folder, and the same plan can be applied later", async () => {
            let ends = false;
            const made = world({
                clock: () => {
                    // The read of the folder is the first that asks for the time, after the look at the pairing.
                    if (ends) {
                        made.set.withdrawn = true;
                    }

                    return Date.now();
                },
            });
            const [, second] = await threeTurns(made);
            const plan = await planOf(made, second);
            const before = made.readAll();

            await made.checkpoints.idle();
            ends = true;
            expect(await made.checkpoints.apply(made.root, second, plan.token, everything(plan.rows))).toEqual({ phrase: "not_enabled", status: "refused" });
            expect(made.readAll()).toEqual(before);

            ends = false;
            made.set.withdrawn = false;
            expect(await made.checkpoints.apply(made.root, second, plan.token, everything(plan.rows))).toMatchObject({ status: "done" });
        });

        it("finishes one that has begun to write", async () => {
            const made = world();
            const [, second] = await threeTurns(made);
            const plan = await planOf(made, second);

            made.set.beforeWrite = () => {
                made.set.withdrawn = true;
            };

            expect(await made.checkpoints.apply(made.root, second, plan.token, everything(plan.rows))).toMatchObject({ result: { phrase: "restored", restored: 3 }, status: "done" });
            expect(made.readAll()).toEqual({ "a.txt": "a v1\n", "unrelated.txt": "mine\n" });
        });
    });

    it("warns when another session recorded a state in the root after the point", async () => {
        const made = world();
        const first = await turn(made, "t1", () => made.write("a.txt", "one\n"));

        await turn(made, "t2", () => made.write("b.txt", "two\n"), "another-session");

        const plan = await planOf(made, first);

        expect(plan.otherSession).toBe(true);
        const records = await made.checkpoints.list(made.root);
        const last = await planOf(made, records.at(-1)?.id ?? "");

        expect(last.otherSession).toBe(false);
    });

    it("reads the folder under the chosen state's ignore rules, so a rule the agent added later does not hide what it changed", async () => {
        const made = world();

        made.write(".gitignore", "*.log\n");
        made.write("src/a.ts", "v1\n");

        const original = made.readAll();
        const first = await turn(made, "t1", () => made.write("other.txt", "x\n"));

        await turn(made, "t2", () => made.write(".gitignore", "*.log\nsrc/\n"));
        await turn(made, "t3", () => made.write("src/a.ts", "v3 by the agent\n"));

        const plan = await planOf(made, first);

        expect(plan.rows.map((row) => [row.path, row.op])).toContainEqual(["src/a.ts", "restore"]);

        const done = await made.checkpoints.apply(made.root, first, plan.token, everything(plan.rows));

        expect(done).toMatchObject({ result: { skipped: 0 }, status: "done" });
        expect(made.readAll()).toEqual(original);
    });

    it("shows every differing path as possibly someone else's when a turn left no after state", async () => {
        const made = world();

        made.write("a.txt", "a v1\n");

        const first = await turn(made, "t1", () => made.write("a.txt", "a v2\n"));

        // The app died during the next turn: it has a `before` and no `after`.
        await made.checkpoints.beforeTurn(made.root, { sessionId: "s1", turnId: "t2" });
        made.write("a.txt", "a v3\n");
        made.write("new.txt", "made by the dead turn\n");

        const plan = await planOf(made, first);

        expect(plan.rows.every((row) => row.edited)).toBe(true);
        expect(paths(plan.rows)).toEqual(["a.txt", "new.txt"]);
    });
});

describe("what a plan lists", () => {
    it("does not list a file the rules now ignore as one to create", async () => {
        const made = world();

        made.write("x.txt", "x\n");
        made.write(".gitignore", "");
        await turn(made, "t0", () => made.write("seed.txt", "s\n"));
        // Between turns the person has the rules ignore a file that is there.
        made.write(".gitignore", "x.txt\n");

        const second = await turn(made, "t1", () => made.write("y.txt", "y\n"));
        const plan = await planOf(made, second);

        expect(paths(plan.rows)).toEqual(["y.txt"]);
    });

    it("puts a file back where a folder has taken its place", async () => {
        const made = world();

        made.write("a", "file a\n");
        made.write("keep.txt", "k\n");

        const first = await turn(made, "t1", () => {
            rmSync(path.join(made.folder, "a"));
            made.write("a/b.txt", "moved in\n");
        });
        const plan = await planOf(made, first);

        expect(paths(plan.rows)).toEqual(["a", "a/b.txt"]);

        const done = await made.checkpoints.apply(made.root, first, plan.token, everything(plan.rows));

        expect(done).toMatchObject({ result: { phrase: "restored", skipped: 0 }, status: "done" });
        expect(made.readAll()).toEqual({ a: "file a\n", "keep.txt": "k\n" });
    });

    it("does not accept a plan again after the restore the app stopped in has been undone", async () => {
        const made = world();
        const [, second] = await threeTurns(made);
        const plan = await planOf(made, second);

        made.crashIn(1);
        await expect(made.checkpoints.apply(made.root, second, plan.token, everything(plan.rows))).rejects.toThrow("the app stopped here");
        made.set.crashAfterWrite = undefined;

        const [journal] = await made.checkpoints.interrupted(made.root);

        await made.checkpoints.undo(made.root, journal?.id ?? "");

        // The folder is as it was, so the plan has the same token: it was spent by the first apply.
        expect(await made.checkpoints.apply(made.root, second, plan.token, everything(plan.rows))).toEqual({ phrase: "folder_changed", status: "refused" });
    });
});

describe("a restore that does not finish, and undoing one", () => {
    it("leaves a journal that says how far it got, and Finish completes it", async () => {
        const made = world();
        const [, second] = await threeTurns(made);
        const plan = await planOf(made, second);

        // The app stops after the first file is written.
        made.set.failWriteAfter = 1;
        await expect(made.checkpoints.apply(made.root, second, plan.token, everything(plan.rows))).rejects.toThrow("the app stopped here");
        made.set.failWriteAfter = undefined;

        const [journal] = await made.checkpoints.interrupted(made.root);

        expect(journal).toMatchObject({ state: "applying" });
        expect(journal?.ops.map((op) => op.done)).toEqual([true, false, false]);
        // Nothing starts over a half restore: a new plan is refused until it is finished or undone.
        expect(await made.checkpoints.plan(made.root, second)).toEqual({ phrase: "interrupted", status: "refused" });

        const finished = await made.checkpoints.finish(made.root, journal?.id ?? "");

        expect(finished).toMatchObject({ phrase: "restored", restored: 3, skipped: 0 });
        expect(made.readAll()).toEqual({ "a.txt": "a v1\n", "unrelated.txt": "mine\n" });
        expect(await made.checkpoints.interrupted(made.root)).toEqual([]);
    });

    it("undoes an interrupted restore byte for byte", async () => {
        const made = world();
        const [, second] = await threeTurns(made);
        const before = made.readAll();
        const plan = await planOf(made, second);

        made.set.failWriteAfter = 2;
        await expect(made.checkpoints.apply(made.root, second, plan.token, everything(plan.rows))).rejects.toThrow("the app stopped here");
        made.set.failWriteAfter = undefined;

        const [journal] = await made.checkpoints.interrupted(made.root);
        const undone = await made.checkpoints.undo(made.root, journal?.id ?? "");

        expect(undone).toMatchObject({ phrase: "restored" });
        expect(made.readAll()).toEqual(before);
    });

    it("undoes a change that landed just before the app stopped, though the journal never heard of it", async () => {
        const made = world();
        const [, second] = await threeTurns(made);
        const before = made.readAll();
        const plan = await planOf(made, second);

        made.set.crashAfterWrite = 1;
        await expect(made.checkpoints.apply(made.root, second, plan.token, everything(plan.rows))).rejects.toThrow("the app stopped here");
        made.set.crashAfterWrite = undefined;

        const [journal] = await made.checkpoints.interrupted(made.root);

        expect(journal?.ops.map((op) => op.done)).toEqual([false, false, false]);
        expect(made.readAll()).not.toEqual(before);

        await made.checkpoints.undo(made.root, journal?.id ?? "");
        expect(made.readAll()).toEqual(before);
    });

    it("finishes an undo the app stopped in, and does not offer the restore's own journal again", async () => {
        const made = world();
        const [, second] = await threeTurns(made);
        const before = made.readAll();
        const plan = await planOf(made, second);
        const done = await made.checkpoints.apply(made.root, second, plan.token, everything(plan.rows));

        if (done.status !== "done") {
            throw new Error("the restore was refused");
        }

        // The undo changes the first file and the app stops; the others have not been put back.
        made.crashIn(1);
        await expect(made.checkpoints.undo(made.root, done.result.restoreId)).rejects.toThrow("the app stopped here");
        made.set.crashAfterWrite = undefined;

        const journals = await made.checkpoints.interrupted(made.root);

        expect(journals).toHaveLength(1);
        expect(journals[0]?.undoOf).toBe(done.result.restoreId);
        // The restore's own journal is closed: undoing it again, or finishing it, does nothing.
        expect(await made.checkpoints.undo(made.root, done.result.restoreId)).toBeUndefined();

        await made.checkpoints.finish(made.root, journals[0]?.id ?? "");
        expect(made.readAll()).toEqual(before);
    });

    describe("cut off after the old file went aside and before its name was used again", () => {
        const named = (made: World): Record<string, string> => Object.fromEntries(Object.entries(made.readAll()).filter(([file]) => !LEFT.test(file)));
        /** The file with this content that the writer left beside the others. */
        const asideOf = (made: World, content: string): string | undefined =>
            Object.entries(made.readAll()).find(([file, text]) => LEFT.test(file) && text === content)?.[0];
        /** Three turns, and a restore to before the second that the app stopped in while it worked on row `at` (deletions of b.txt and c.txt, then a.txt). */
        const cutOff = async (at: number) => {
            const made = world();
            const [, second] = await threeTurns(made);
            const before = made.readAll();
            const plan = await planOf(made, second);

            made.set.cutOffAt = at;
            await expect(made.checkpoints.apply(made.root, second, plan.token, everything(plan.rows))).rejects.toThrow("the app stopped here");

            const [journal] = await made.checkpoints.interrupted(made.root);
            const file = journal?.ops[at - 1]?.path ?? "";

            expect(Object.keys(made.readAll())).not.toContain(file);

            return { before, file, id: journal?.id ?? "", made };
        };

        it.each([1, 2, 3])("finishes the restore, whichever row it was (%i)", async (at) => {
            const { id, made } = await cutOff(at);

            expect(await made.checkpoints.finish(made.root, id)).toMatchObject({ phrase: "restored", restored: 3, skipped: 0 });
            expect(named(made)).toEqual({ "a.txt": "a v1\n", "unrelated.txt": "mine\n" });
            // The old file went as it would have. What stays is the new content the cut-off write had made ready: nothing says whose it is.
            expect(Object.keys(made.readAll()).filter((file) => LEFT.test(file))).toHaveLength(at === 3 ? 1 : 0);
        });

        it.each([1, 2, 3])("undoes the restore, whichever row it was (%i)", async (at) => {
            const { before, id, made } = await cutOff(at);

            expect(await made.checkpoints.undo(made.root, id)).toMatchObject({ phrase: "restored", skipped: 0 });
            expect(named(made)).toEqual(before);
        });

        it("finishes an undo that was cut off the same way", async () => {
            const made = world();
            const [, second] = await threeTurns(made);
            const before = made.readAll();
            const plan = await planOf(made, second);
            const done = await made.checkpoints.apply(made.root, second, plan.token, everything(plan.rows));

            made.set.cutOffAt = 1;
            await expect(made.checkpoints.undo(made.root, done.status === "done" ? done.result.restoreId : "")).rejects.toThrow("the app stopped here");
            expect(made.readAll()).not.toHaveProperty(["a.txt"]);

            const [undo] = await made.checkpoints.interrupted(made.root);

            expect(await made.checkpoints.finish(made.root, undo?.id ?? "")).toMatchObject({ phrase: "restored", skipped: 0 });
            expect(named(made)).toEqual(before);
        });

        it("keeps a file saved under the name since, and says that it was left", async () => {
            for (const action of ["finish", "undo"] as const) {
                // eslint-disable-next-line no-await-in-loop -- one world after the other
                const { file, id, made } = await cutOff(3);

                made.write(file, "saved by the person\n");

                // eslint-disable-next-line no-await-in-loop -- as above
                expect(await made.checkpoints[action](made.root, id)).toMatchObject({ phrase: "partly_restored", restored: 2, skipped: 1 });
                expect(made.readAll()[file]).toBe("saved by the person\n");
                expect(asideOf(made, "a v2\n")).toBeDefined();
            }
        });

        it.each(["finish", "undo"] as const)("leaves a file that was taken away once the new one was in its place (%s)", async (action) => {
            const { file, id, made } = await cutOff(3);

            // The old file is still aside, and what was made ready is not: it had been put in place.
            rmSync(path.join(made.folder, asideOf(made, "a v1\n") ?? ""));

            expect(await made.checkpoints[action](made.root, id)).toMatchObject({ phrase: "partly_restored", skipped: 1 });
            expect(made.readAll()).not.toHaveProperty([file]);
            expect(asideOf(made, "a v2\n")).toBeDefined();
        });

        it.each(["finish", "undo"] as const)("gives a file that changed while it was aside its name back, with the newer text, and says that it was left (%s)", async (action) => {
            const { file, id, made } = await cutOff(3);
            const aside = asideOf(made, "a v2\n") ?? "";

            appendFileSync(path.join(made.folder, aside), "more\n");

            expect(await made.checkpoints[action](made.root, id)).toMatchObject({ phrase: "partly_restored", skipped: 1 });
            expect(made.readAll()[file]).toBe("a v2\nmore\n");
            expect(made.readAll()).not.toHaveProperty([aside]);
        });

        it.each(["finish", "undo"] as const)("tells of a deleted file that changed after it went aside, and leaves it there (%s)", async (action) => {
            const { file, id, made } = await cutOff(1);
            const aside = Object.keys(made.readAll()).find((name) => LEFT.test(name)) ?? "";

            appendFileSync(path.join(made.folder, aside), "more\n");

            expect(await made.checkpoints[action](made.root, id)).toMatchObject({ phrase: "partly_restored", skipped: 1 });
            expect(made.readAll()).not.toHaveProperty([file]);
            expect(made.readAll()[aside]).toContain("more\n");
        });

        it("tells, in an undo, of a file the restore had not begun and the person has edited since", async () => {
            const { before, id, made } = await cutOff(1);

            made.write("a.txt", "edited by the person\n");
            expect(await made.checkpoints.undo(made.root, id)).toMatchObject({ phrase: "partly_restored", restored: 0, skipped: 1 });
            expect(named(made)).toEqual({ ...before, "a.txt": "edited by the person\n" });
        });

        it("still tells of that file when the undo itself was stopped after it had put it back", async () => {
            const { before, file, id, made } = await cutOff(3);

            appendFileSync(path.join(made.folder, asideOf(made, "a v2\n") ?? ""), "more\n");
            made.set.refuse = (step) => (step === "stat" ? "io" : undefined);
            expect(await made.checkpoints.undo(made.root, id)).toEqual({ stopped: "fault" });
            expect(made.readAll()[file]).toBe("a v2\nmore\n");

            made.set.refuse = undefined;
            expect(await made.checkpoints.undo(made.root, id)).toMatchObject({ phrase: "partly_restored", skipped: 1 });
            expect(named(made)).toEqual({ ...before, [file]: "a v2\nmore\n" });
        });

        it.each([
            ["io", "fault"],
            ["not_enabled", "not_enabled"],
            ["outside_folder", "closed"],
        ])("stops at a refusal that can pass and stays open (%s)", async (phrase, why) => {
            const { file, id, made } = await cutOff(3);

            made.set.refuse = () => phrase;

            for (const action of ["finish", "undo"] as const) {
                // eslint-disable-next-line no-await-in-loop -- one after the other
                expect(await made.checkpoints.resume(made.root, id, action)).toEqual({ status: "stopped", why });
            }

            const [open] = await made.checkpoints.interrupted(made.root);

            expect(open?.id).toBe(id);
            made.set.refuse = undefined;
            expect(await made.checkpoints.finish(made.root, id)).toMatchObject({ phrase: "restored", restored: 3, skipped: 0 });
            expect(made.readAll()[file]).toBe("a v1\n");
        });
    });

    describe("stopped a second time, while it was finished", () => {
        const FILES = ["a.txt", "m.txt", "z.txt"];
        const all = (version: string): Record<string, string> => Object.fromEntries(FILES.map((file) => [file, `${file} ${version}\n`]));
        const named = (made: World): Record<string, string> => Object.fromEntries(Object.entries(made.readAll()).filter(([file]) => !LEFT.test(file)));
        const writeAll = (made: World, version: string): void => {
            for (const file of FILES) {
                made.write(file, `${file} ${version}\n`);
            }
        };
        const openJournal = async (made: World) => {
            const [journal] = await made.checkpoints.interrupted(made.root);

            return journal as Journal;
        };

        /** The app stops right after the first file landed, and again inside the second one while the first stop is finished. */
        const stopTwice = async (made: World, start: () => Promise<unknown>): Promise<Journal> => {
            const { set } = made;

            made.crashIn(1);
            await expect(start()).rejects.toThrow("the app stopped here");
            set.crashAfterWrite = undefined;

            const { id } = await openJournal(made);

            set.cutOffAt = 1;
            await expect(made.checkpoints.finish(made.root, id)).rejects.toThrow("the app stopped here");
            expect(made.readAll()).not.toHaveProperty(["m.txt"]);

            return await openJournal(made);
        };

        const restoring = async () => {
            const made = world();

            writeAll(made, "old");

            const id = await turn(made, "t1", () => writeAll(made, "new and longer"));
            const plan = await planOf(made, id);

            return { apply: async () => await made.checkpoints.apply(made.root, id, plan.token, everything(plan.rows)), made };
        };

        it.each(["finish", "undo"] as const)("ends whole with a %s", async (action) => {
            const { apply, made } = await restoring();
            const { id } = await stopTwice(made, apply);

            expect(await made.checkpoints[action](made.root, id)).toMatchObject({ phrase: "restored", skipped: 0 });
            expect(named(made)).toEqual(all(action === "finish" ? "old" : "new and longer"));
        });

        it("ends whole when it was an undo", async () => {
            const { apply, made } = await restoring();
            const done = await apply();
            const { id } = await stopTwice(made, async () => await made.checkpoints.undo(made.root, done.status === "done" ? done.result.restoreId : ""));

            expect(await made.checkpoints.finish(made.root, id)).toMatchObject({ phrase: "restored", skipped: 0 });
            expect(named(made)).toEqual(all("new and longer"));
        });

        it.each(["finish", "undo"] as const)("ends whole with a %s though the journal lost what it knew", async (action) => {
            const { apply, made } = await restoring();
            const journal = await stopTwice(made, apply);
            const store = await CheckpointStore.open({ dataDirectory: made.dataDirectory, env: process.env, rootId: made.root.folderId, shared: made.shared });

            // As a power cut can leave it: the row the app was in is not the first that is open.
            await store.writeJournal(journal.id, {
                ...journal,
                ops: journal.ops.map((op) => {
                    return { ...op, done: false };
                }),
            });

            expect(await made.checkpoints[action](made.root, journal.id)).toMatchObject({ phrase: "restored", skipped: 0 });
            expect(named(made)).toEqual(all(action === "finish" ? "old" : "new and longer"));
        });
    });

    it.each(["finish", "undo"] as const)("never says restored while a file it had put in place is missing (%s)", async (action) => {
        const made = world();
        const [, second] = await threeTurns(made);
        const plan = await planOf(made, second);

        made.set.failWriteAfter = 3;
        made.set.crashAfterWrite = 3;
        await expect(made.checkpoints.apply(made.root, second, plan.token, everything(plan.rows))).rejects.toThrow("the app stopped here");
        made.set.failWriteAfter = undefined;
        made.set.crashAfterWrite = undefined;

        const [journal] = await made.checkpoints.interrupted(made.root);
        const store = await CheckpointStore.open({ dataDirectory: made.dataDirectory, env: process.env, rootId: made.root.folderId, shared: made.shared });

        // The journal has every row as done, and the disk has lost one.
        await store.writeJournal(journal?.id ?? "", {
            ...(journal as Journal),
            ops: (journal as Journal).ops.map((op) => {
                return { ...op, done: true };
            }),
        });
        rmSync(path.join(made.folder, "a.txt"));

        expect(await made.checkpoints[action](made.root, journal?.id ?? "")).toMatchObject({ phrase: "partly_restored", skipped: 1 });
        expect(made.readAll()).not.toHaveProperty(["a.txt"]);
    });

    it("refuses a restore that cannot look at a file before it has changed one, and takes the same plan later", async () => {
        const made = world();

        made.write("a.txt", "a\n");

        const id = await turn(made, "t1", () => rmSync(path.join(made.folder, "a.txt")));
        const plan = await planOf(made, id);

        made.set.refuse = (step) => (step === "stat" ? "io" : undefined);
        expect(await made.checkpoints.apply(made.root, id, plan.token, everything(plan.rows))).toEqual({ phrase: "folder_changed", status: "refused" });
        expect(await made.checkpoints.interrupted(made.root)).toEqual([]);
        made.set.refuse = undefined;
        expect(await made.checkpoints.apply(made.root, id, plan.token, everything(plan.rows))).toMatchObject({ result: { phrase: "restored" }, status: "done" });
    });

    it("leaves a file whose folder may not be written, and goes on with the others", async () => {
        const made = world();
        const [, second] = await threeTurns(made);
        const plan = await planOf(made, second);

        made.set.refuse = (step, file) => (step === "write" && file === "b.txt" ? "denied" : undefined);
        expect(await made.checkpoints.apply(made.root, second, plan.token, everything(plan.rows))).toMatchObject({
            result: { phrase: "partly_restored", restored: 2, skipped: 1 },
            status: "done",
        });
        expect(made.readAll()).toEqual({ "a.txt": "a v1\n", "b.txt": "b\n", "unrelated.txt": "mine\n" });
        expect(await made.checkpoints.interrupted(made.root)).toEqual([]);
    });

    it("stops a restore at a refusal that can pass, and stays open while a link is in the way of the file it was at", async () => {
        const made = world();

        made.write("sub/a.txt", "old\n");

        const id = await turn(made, "t1", () => made.write("sub/a.txt", "new and longer\n"));
        const plan = await planOf(made, id);

        made.set.refuse = (step) => (step === "write" ? "io" : undefined);
        expect(await made.checkpoints.apply(made.root, id, plan.token, everything(plan.rows))).toEqual({ status: "stopped", why: "fault" });

        const [journal] = await made.checkpoints.interrupted(made.root);

        // The folder opens; only the way to the file does not. The restore was at this file, which may be beside its name: it stays open.
        made.set.refuse = (_step, file) => (file.startsWith("sub") ? "outside_folder" : undefined);
        expect(await made.checkpoints.finish(made.root, journal?.id ?? "")).toEqual({ stopped: "in_the_way" });
        made.set.refuse = undefined;
        expect(await made.checkpoints.finish(made.root, journal?.id ?? "")).toMatchObject({ phrase: "restored", skipped: 0 });
    });

    it("does not finish or undo while a session of the root runs or with the switch off", async () => {
        const made = world();
        const [, second] = await threeTurns(made);
        const plan = await planOf(made, second);

        made.crashIn(1);
        await expect(made.checkpoints.apply(made.root, second, plan.token, everything(plan.rows))).rejects.toThrow("the app stopped here");
        made.set.crashAfterWrite = undefined;

        const [journal] = await made.checkpoints.interrupted(made.root);

        const refusedWhile = async (change: () => void): Promise<void> => {
            change();
            expect(await made.checkpoints.finish(made.root, journal?.id ?? "")).toBeUndefined();
            expect(await made.checkpoints.undo(made.root, journal?.id ?? "")).toBeUndefined();
            made.set.busy = false;
            made.set.enabled = true;
        };

        await refusedWhile(() => {
            made.set.busy = true;
        });
        await refusedWhile(() => {
            made.set.enabled = false;
        });

        expect(await made.checkpoints.interrupted(made.root)).toHaveLength(1);
    });

    it("does not put back a file the restore skipped, even if the person has deleted it since", async () => {
        const made = world();
        const [, second] = await threeTurns(made);
        const plan = await planOf(made, second);

        // c.txt changes after the plan was read, so the restore leaves it alone and says so.
        made.set.beforeWrite = (relativePath) => {
            if (relativePath === "c.txt") {
                writeFileSync(path.join(made.folder, "c.txt"), "saved meanwhile, longer than before\n");
            }
        };

        const done = await made.checkpoints.apply(made.root, second, plan.token, everything(plan.rows));

        made.set.beforeWrite = undefined;

        if (done.status !== "done") {
            throw new Error("the restore was refused");
        }

        rmSync(path.join(made.folder, "c.txt"));
        await made.checkpoints.undo(made.root, done.result.restoreId);
        expect(made.readAll()["c.txt"]).toBeUndefined();
    });

    it("does not overwrite a file made while an undo looks at what the restore deleted", async () => {
        const made = world();
        const [, second] = await threeTurns(made);
        const plan = await planOf(made, second);
        const done = await made.checkpoints.apply(made.root, second, plan.token, everything(plan.rows));

        if (done.status !== "done") {
            throw new Error("the restore was refused");
        }

        // The restore deleted c.txt. A background process makes it again between the undo's two looks at it.
        made.set.beforeStat = (relativePath, call) => {
            if (relativePath === "c.txt" && call === 1) {
                writeFileSync(path.join(made.folder, "c.txt"), "made by a background process\n");
            }
        };

        await made.checkpoints.undo(made.root, done.result.restoreId);
        expect(made.readAll()["c.txt"]).toBe("made by a background process\n");
    });

    it("lists only the undo when the app stopped between writing the undo and closing the restore", async () => {
        const made = world();
        const [, second] = await threeTurns(made);
        const plan = await planOf(made, second);

        made.crashIn(1);
        await expect(made.checkpoints.apply(made.root, second, plan.token, everything(plan.rows))).rejects.toThrow("the app stopped here");
        made.set.crashAfterWrite = undefined;

        const [restore] = await made.checkpoints.interrupted(made.root);

        if (restore === undefined) {
            throw new Error("no interrupted restore");
        }

        // The state a crash between the two writes leaves: the undo's journal is there and the restore's is still `applying`.
        const store = await CheckpointStore.open({ dataDirectory: made.dataDirectory, env: process.env, rootId: "f1", shared: made.shared });

        await store.writeJournal("aaaaaaaaaaaaaaaa", { ...restore, id: "aaaaaaaaaaaaaaaa", ops: [], undoOf: restore.id });

        const listed = await made.checkpoints.interrupted(made.root);

        expect(listed.map((journal) => journal.id)).toEqual(["aaaaaaaaaaaaaaaa"]);
        expect(await made.checkpoints.finish(made.root, restore.id)).toBeUndefined();
        expect(await made.checkpoints.undo(made.root, restore.id)).toBeUndefined();
    });

    it("undoes a finished restore, and keeps a file the person changed since", async () => {
        const made = world();
        const [, second] = await threeTurns(made);
        const before = made.readAll();
        const plan = await planOf(made, second);
        const done = await made.checkpoints.apply(made.root, second, plan.token, everything(plan.rows));

        if (done.status !== "done") {
            throw new Error("the restore was refused");
        }

        expect(made.readAll()).not.toEqual(before);
        // After the restore the person writes a new a.txt of their own.
        made.write("a.txt", "a, written after the restore\n");

        const undone = await made.checkpoints.undo(made.root, done.result.restoreId);

        expect(undone).toMatchObject({ phrase: "partly_restored", restored: 2, skipped: 1 });

        const left = made.readAll();

        expect(left["a.txt"]).toBe("a, written after the restore\n");
        expect(left["b.txt"]).toBe("b\n");
        expect(left["c.txt"]).toBe("c\n");
    });

    it("leaves a file alone that changed after the folder was captured, and says the restore was partial", async () => {
        const made = world();
        const [, second] = await threeTurns(made);
        const plan = await planOf(made, second);

        // A background process the agent started writes c.txt after the capture and before the restore reaches it.
        made.set.beforeWrite = (relativePath) => {
            if (relativePath === "c.txt") {
                writeFileSync(path.join(made.folder, "c.txt"), "written by a background process, longer than before\n");
            }
        };

        const done = await made.checkpoints.apply(made.root, second, plan.token, everything(plan.rows));

        expect(done).toMatchObject({ result: { phrase: "partly_restored", restored: 2, skipped: 1 }, status: "done" });
        expect(made.readAll()).toEqual({
            "a.txt": "a v1\n",
            "c.txt": "written by a background process, longer than before\n",
            "unrelated.txt": "mine\n",
        });
    });
});

/**
 * One name taking the place of another: the row that writes a file and the row that deletes one meet at the same place on disk. `before` is
 * what the chosen state holds, `after` what the turn left.
 */
interface Clash {
    after: Record<string, string>;
    before: Record<string, string>;
    change: (made: World) => void;
    name: string;
    runs: boolean;
}

const renamed =
    (from: string, to: string) =>
    (made: World): void => {
        renameSync(path.join(made.folder, from), path.join(made.folder, to));
    };

const clashes: Clash[] = [
    { after: { "readme.md": "text\n" }, before: { "README.md": "text\n" }, change: renamed("README.md", "readme.md"), name: "a file renamed only in case", runs: foldsCase },
    {
        after: { "Src/a.ts": "a\n", "Src/b.ts": "b\n" },
        before: { "src/a.ts": "a\n", "src/b.ts": "b\n" },
        change: renamed("src", "Src"),
        name: "a folder renamed only in case",
        runs: foldsCase,
    },
    {
        after: { "readme.md": "text v2\n" },
        before: { "README.md": "text\n" },
        change: (made) => {
            renamed("README.md", "readme.md")(made);
            made.write("readme.md", "text v2\n");
        },
        name: "a file renamed only in case and edited",
        runs: foldsCase,
    },
    {
        after: { "a/b.txt": "inside\n" },
        before: { a: "file a\n" },
        change: (made) => {
            rmSync(path.join(made.folder, "a"));
            made.write("a/b.txt", "inside\n");
        },
        name: "a file replaced by a folder",
        runs: true,
    },
    {
        after: { a: "file a\n" },
        before: { "a/b.txt": "inside\n" },
        change: (made) => {
            rmSync(path.join(made.folder, "a"), { recursive: true });
            made.write("a", "file a\n");
        },
        name: "a folder replaced by a file",
        runs: true,
    },
];

describe.each(clashes.filter((clash) => clash.runs))("a restore over $name", ({ after, before, change }) => {
    const planned = async () => {
        const made = world();

        for (const [file, content] of Object.entries(before)) {
            made.write(file, content);
        }

        const id = await turn(made, "t1", () => change(made));

        expect(made.readAll()).toEqual(after);

        return { id, made, plan: await planOf(made, id) };
    };

    it("undoes one that finished", async () => {
        const { id, made, plan } = await planned();
        const done = await made.checkpoints.apply(made.root, id, plan.token, everything(plan.rows));

        if (done.status !== "done") {
            throw new Error("the restore was refused");
        }

        expect(made.readAll()).toEqual(before);
        expect(await made.checkpoints.undo(made.root, done.result.restoreId)).toMatchObject({ phrase: "restored", skipped: 0 });
        expect(made.readAll()).toEqual(after);
    });

    /** Stops the app at a point of the restore: before a change lands (`failWriteAfter`) or after one lands that no journal heard of (`crashIn`). */
    const interruptedAt = async (step: number, landed: boolean) => {
        const { id, made, plan } = await planned();

        if (landed) {
            made.crashIn(step + 1);
        } else {
            made.set.failWriteAfter = step;
        }

        await expect(made.checkpoints.apply(made.root, id, plan.token, everything(plan.rows))).rejects.toThrow("the app stopped here");
        made.set.crashAfterWrite = undefined;
        made.set.failWriteAfter = undefined;

        const [journal] = await made.checkpoints.interrupted(made.root);

        return { journalId: journal?.id ?? "", made };
    };
    // Every file of one state is a row, and every file of the other: none has the same name in both.
    const changes = Object.keys(before).length + Object.keys(after).length;
    const points = Array.from({ length: changes }, (_point, step) => step).flatMap((step) => [{ landed: false, step }, { landed: true, step }]);

    it.each(points)("finishes one the app stopped in at change $step (landed: $landed)", async ({ landed, step }) => {
        const at = await interruptedAt(step, landed);

        expect(await at.made.checkpoints.finish(at.made.root, at.journalId)).toMatchObject({ phrase: "restored", skipped: 0 });
        expect(at.made.readAll()).toEqual(before);
    });

    it.each(points)("undoes one the app stopped in at change $step (landed: $landed)", async ({ landed, step }) => {
        const at = await interruptedAt(step, landed);

        await at.made.checkpoints.undo(at.made.root, at.journalId);
        expect(at.made.readAll()).toEqual(after);
    });
});

describe("a row that was skipped, beside one that writes the same name in another case", () => {
    it.runIf(foldsCase)("keeps the person's file when the restore is undone", async () => {
        const made = world();

        made.write("README.md", "text\n");

        const id = await turn(made, "t1", () => renamed("README.md", "readme.md")(made));
        const plan = await planOf(made, id);

        // The file is saved again, unchanged, after the capture: the delete is skipped, and so must be everything about this file.
        made.set.beforeWrite = (relativePath) => {
            if (relativePath === "readme.md") {
                writeFileSync(path.join(made.folder, "readme.md"), "text\n");
            }
        };
        made.set.failWriteAfter = 1;
        await expect(made.checkpoints.apply(made.root, id, plan.token, everything(plan.rows))).rejects.toThrow("the app stopped here");
        made.set.beforeWrite = undefined;
        made.set.failWriteAfter = undefined;

        const [journal] = await made.checkpoints.interrupted(made.root);

        await made.checkpoints.undo(made.root, journal?.id ?? "");
        expect(made.readAll()).toEqual({ "readme.md": "text\n" });
    });
});

describe("a row whose place is taken by a file no row deletes", () => {
    /** Applies the picked rows in an app that would stop at the first change, then undoes the restore. */
    const applyAndUndo = async (made: World, id: string, pick: (row: PlanRow) => boolean): Promise<void> => {
        const { set } = made;
        const plan = await planOf(made, id);
        const selected = plan.rows.flatMap((row, index) => (pick(row) ? [index] : []));

        // Every row is skipped from the start, so there is no change to stop in: the restore ends, and says it was partial.
        set.failWriteAfter = 0;

        const outcome = await made.checkpoints.apply(made.root, id, plan.token, selected);

        set.failWriteAfter = undefined;
        expect(outcome).toMatchObject({ result: { restored: 0, skipped: selected.length }, status: "done" });

        if (outcome.status === "done") {
            await made.checkpoints.undo(made.root, outcome.result.restoreId);
        }
    };

    it.runIf(foldsCase)("keeps a file renamed only in case when just the write was ticked", async () => {
        const made = world();

        made.write("README.md", "text\n");

        const id = await turn(made, "t1", () => renamed("README.md", "readme.md")(made));

        await applyAndUndo(made, id, (row) => row.op !== "delete");
        expect(made.readAll()).toEqual({ "readme.md": "text\n" });
    });

    it.runIf(foldsCase)("keeps the files of a folder renamed only in case that the capture skips", async () => {
        const made = world();

        made.write("src/a.ts", "a\n");

        const id = await turn(made, "t1", () => {
            renamed("src", "Src")(made);
            // A nested repository is not recorded, so the plan has no row that deletes what is in it.
            git(path.join(made.folder, "Src"), "init", "-q");
        });

        await applyAndUndo(made, id, (row) => row.path === "src/a.ts");
        expect(made.readAll()["Src/a.ts"]).toBe("a\n");
    });
});

describe("what a root keeps", () => {
    it("drops checkpoints older than the limit and their refs when a later turn ends", async () => {
        let at = Date.now();
        const aged = world({ clock: () => at });

        const old = await turn(aged, "t1", () => aged.write("a.txt", "one\n"));

        at += 31 * 24 * 60 * 60 * 1000;
        await turn(aged, "t2", () => aged.write("b.txt", "two\n"));

        const kept = await aged.checkpoints.list(aged.root);

        expect(kept.map((record) => record.id)).not.toContain(old);
        expect(kept).toHaveLength(1);
    });

    it("keeps working after its store was deleted under it, and the stores of folders that are no longer approved go", async () => {
        const made = world();

        await turn(made, "t1", () => made.write("a.txt", "one\n"));
        expect(await made.checkpoints.list(made.root)).toHaveLength(1);
        expect(await removeUnapprovedStores(made.dataDirectory, new Set(["f1"]))).toEqual([]);
        expect(await removeUnapprovedStores(made.dataDirectory, new Set(["other"]))).toEqual(["f1"]);
        expect(await made.checkpoints.list(made.root)).toEqual([]);

        // The engine's cache of blob ids still names what the deleted store held: a new capture must not put them in a tree.
        const next = await turn(made, "t2", () => made.write("b.txt", "two\n"));

        const kept = await made.checkpoints.list(made.root);

        expect(kept.map((record) => record.id)).toEqual([next]);
        expect(await removeFolderStores(made.dataDirectory, "f1")).toBe(1);
        expect(await made.checkpoints.list(made.root)).toEqual([]);
    });
});

describe("a path the writer would refuse", () => {
    // Such a file cannot be made on macOS, whose longest path is 1024 bytes. By platform, so CI never skips it.
    it.skipIf(process.platform === "darwin")("is never a row of a plan, so the rest of the plan still signs and restores", async () => {
        const made = world();
        const long = `${Array.from({ length: 6 }, (_part, index) => String(index).repeat(190)).join("/")}/x.txt`;

        expect(Buffer.byteLength(long)).toBeGreaterThan(1024);
        made.write("a.txt", "a v0\n");

        const first = await turn(made, "t1", () => {
            made.write("a.txt", "a v1\n");
            made.write(long, "too long\n");
        });
        const plan = await planOf(made, first);

        expect(paths(plan.rows)).toEqual(["a.txt"]);

        // The file is still there: a path that cannot be restored is left alone, not deleted.
        expect(Object.keys(made.readAll())).toContain(long);
    });
});

describe("whether a root's store holds nothing but the files as they are", () => {
    const holds = async (made: World): Promise<boolean> => await made.checkpoints.holdsOnlyWhatIsThere(made.root);

    it("does without a store, and after turns that changed nothing", async () => {
        const made = world();

        made.write("a.txt", "mine\n");
        await expect(holds(made)).resolves.toBe(true);
        expect(existsSync(path.join(made.dataDirectory, "checkpoints"))).toBe(false);

        await turn(made, "t1", () => {});
        await expect(holds(made)).resolves.toBe(true);
    });

    it("does not after a turn that changed a file, nor once the change is taken back", async () => {
        const made = world();

        made.write("a.txt", "mine\n");
        await turn(made, "t1", () => made.write("a.txt", "the agent's\n"));
        await expect(holds(made)).resolves.toBe(false);

        // The folder is as it was before the run, and the store has the only copy of what the agent wrote.
        made.write("a.txt", "mine\n");
        await expect(holds(made)).resolves.toBe(false);
    });

    it("does not when a file changed since, or a restore was made", async () => {
        const made = world();

        made.write("a.txt", "mine\n");

        const first = await turn(made, "t1", () => {});

        made.write("a.txt", "typed\n");
        await expect(holds(made)).resolves.toBe(false);

        const plan = await planOf(made, first);

        await made.checkpoints.apply(made.root, first, plan.token, everything(plan.rows));
        expect(made.readAll()).toEqual({ "a.txt": "mine\n" });
        await expect(holds(made)).resolves.toBe(false);
    });

    it("does not when its index is damaged and what it named is still there", async () => {
        const made = world();

        made.write("a.txt", "mine\n");
        await turn(made, "t1", () => made.write("a.txt", "the agent's\n"));
        made.write("a.txt", "mine\n");
        await made.checkpoints.idle();
        writeFileSync(path.join(made.dataDirectory, "checkpoints", "f1", "index.json"), "{");
        await expect(holds(made)).resolves.toBe(false);
    });
});
