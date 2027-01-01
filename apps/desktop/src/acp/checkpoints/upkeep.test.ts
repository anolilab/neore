import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { git, trackedWorlds } from "../testing/checkpoint-world";
import type { Collecting } from "./collect";
import type { CheckpointStore } from "./store";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const ROOT = { folderId: "0123456789abcdef" };
const WORKTREE = { folderId: "0123456789abcdef", worktreeId: "0a1b2c3d" };

/** The repacks that were started; `start` stands in for git's when a test sets it. */
const repacks = vi.hoisted(() => {
    return { start: undefined as ((store: CheckpointStore) => Collecting) | undefined, started: [] as string[] };
});

vi.mock("./collect", async (original) => {
    const real = await original<typeof import("./collect")>();

    return {
        startCollect: (store: CheckpointStore) => {
            repacks.started.push(store.rootId);

            return (repacks.start ?? real.startCollect)(store);
        },
    };
});

const world = trackedWorlds();

afterEach(() => {
    repacks.start = undefined;
    repacks.started.length = 0;
});

type World = ReturnType<typeof world>;

const turn = async (made: World, name: string, change?: () => void): Promise<void> => {
    await made.checkpoints.beforeTurn(made.root, { sessionId: "s1", turnId: name });
    change?.();
    await made.checkpoints.afterTurn(made.root, name);
};

/** A repack that goes on until it is told how it ends, or is stopped. */
const openEnded = () => {
    const calls = { stopped: 0 };
    let end!: (isDone: boolean) => void;
    // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
    const done = new Promise<boolean>((resolve) => {
        end = resolve;
    });

    repacks.start = () => {
        return {
            done,
            stop: async () => {
                calls.stopped += 1;
                end(false);
            },
        };
    };

    return { calls, end };
};

const storesOf = (made: World): string[] => readdirSync(path.join(made.dataDirectory, "checkpoints"));
const turnsOf = async (made: World): Promise<string[]> => {
    const records = await made.checkpoints.list(made.root);

    return records.map((record) => record.turnId);
};

describe("a repack of a store", () => {
    it("is not waited for by a turn's end, and is not started again within the hour", async () => {
        let at = Date.now();
        const made = world({ clock: () => at, limits: { bytes: 1e9, checkpoints: 1, ms: 30 * DAY } });
        const repack = openEnded();

        made.write("a.txt", "a\n");
        await turn(made, "t1");
        // Each of these ends while the repack it asked for has no end yet.
        await turn(made, "t2");
        await expect.poll(() => repacks.started).toHaveLength(1);

        repack.end(true);
        await made.checkpoints.idle();

        at += HOUR - 1;
        await turn(made, "t3");
        await made.checkpoints.idle();
        expect(repacks.started).toHaveLength(1);
        expect(await turnsOf(made)).toEqual(["t3"]);

        at += 1;
        await turn(made, "t4");
        await made.checkpoints.idle();
        expect(repacks.started).toHaveLength(2);
    });

    it("is stopped by the next capture, which does not wait for its end, and tried again ten minutes later", async () => {
        let at = Date.now();
        const made = world({ clock: () => at, limits: { bytes: 1e9, checkpoints: 1, ms: 30 * DAY } });
        const repack = openEnded();

        made.write("a.txt", "a\n");
        await turn(made, "t1");
        await turn(made, "t2");
        await expect.poll(() => repacks.started).toHaveLength(1);

        expect(await made.checkpoints.beforeTurn(made.root, { sessionId: "s1", turnId: "t3" })).toMatchObject({ status: "recorded" });
        expect(repack.calls.stopped).toBe(1);

        openEnded().end(true);
        await made.checkpoints.afterTurn(made.root, "t3");
        await made.checkpoints.idle();
        expect(repacks.started).toHaveLength(1);

        at += HOUR / 6;
        await turn(made, "t4");
        await made.checkpoints.idle();
        expect(repacks.started).toHaveLength(2);
    });

    it("runs one at a time for all stores, and stops for a deletion", async () => {
        let at = Date.now();
        const made = world({ clock: () => at, root: ROOT });
        const other = { ...WORKTREE, path: made.folder };
        const repack = openEnded();

        made.write("a.txt", "a\n");
        await turn(made, "t1");
        await made.checkpoints.beforeTurn(other, { sessionId: "s2", turnId: "u1" });
        at += 29 * DAY;
        await turn(made, "t2");
        await made.checkpoints.beforeTurn(other, { sessionId: "s2", turnId: "u2" });
        at += 2 * DAY;
        made.checkpoints.start();
        await expect.poll(() => repacks.started).toHaveLength(1);
        // The other store waits its turn.
        await made.checkpoints.beforeTurn(other, { sessionId: "s2", turnId: "u3" });
        expect(repacks.started).toHaveLength(1);

        await made.checkpoints.removeFolder(ROOT.folderId);
        expect(repack.calls.stopped).toBe(1);
        expect(storesOf(made)).toEqual([]);
        made.checkpoints.stop();
    });

    it("does not bring back a store that is deleted while it is looked at", async () => {
        let finishLook!: () => void;
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
        const looked = new Promise<void>((resolve) => {
            finishLook = resolve;
        });
        const isGone = vi.fn(async () => {
            await looked;

            return false;
        });
        const made = world({ isGone, root: WORKTREE });

        made.write("a.txt", "a\n");
        await turn(made, "t1");
        await expect.poll(() => isGone).toHaveBeenCalled();

        const removed = made.checkpoints.removeFolder(WORKTREE.folderId);

        finishLook();
        expect(await removed).toBe(1);
        await made.checkpoints.idle();
        expect(storesOf(made)).toEqual([]);
    });

    it("ends with the app, and none starts after", async () => {
        const made = world({ limits: { bytes: 1e9, checkpoints: 1, ms: 30 * DAY } });
        const repack = openEnded();

        made.write("a.txt", "a\n");
        await turn(made, "t1");
        await turn(made, "t2");
        await expect.poll(() => repacks.started).toHaveLength(1);

        made.checkpoints.stop();
        expect(repack.calls.stopped).toBe(1);

        await turn(made, "t3");
        await made.checkpoints.idle();
        expect(repacks.started).toHaveLength(1);
    });

    it("frees what was dropped by a real repack", async () => {
        const { startCollect } = await vi.importActual<typeof import("./collect")>("./collect");
        const collects: Collecting[] = [];
        const made = world({ limits: { bytes: 1e9, checkpoints: 1, ms: 30 * DAY } });
        const loose = (): string => git(path.join(made.dataDirectory, "checkpoints", "f1", "git"), "count-objects").split(" ", 1)[0] ?? "";

        repacks.start = (store) => {
            const collecting = startCollect(store);

            collects.push(collecting);

            return collecting;
        };
        made.write("a.bin", randomBytes(100_000));
        await turn(made, "t1", () => made.write("a.bin", randomBytes(100_000)));
        await turn(made, "t2", () => made.write("a.bin", randomBytes(100_000)));
        await made.checkpoints.idle();

        expect(await collects[0]?.done).toBe(true);
        expect(loose()).toBe("0");
        expect(await turnsOf(made)).toEqual(["t2"]);
    });
});

describe("a store over its size", () => {
    it("drops only as many of the oldest as must go, with one repack after them", async () => {
        const off = vi.fn();
        const made = world({ limits: { bytes: 330_000, checkpoints: 100, ms: 30 * DAY }, onOverBudget: off });

        for (const name of ["t1", "t2", "t3", "t4"]) {
            // eslint-disable-next-line no-await-in-loop -- turns come one after the other
            await turn(made, name, () => made.write("a.bin", randomBytes(100_000)));
        }

        await made.checkpoints.idle();

        // Four states of 100 kB were there: the three of the two newest fit.
        expect(await turnsOf(made)).toEqual(["t3", "t4"]);
        expect(repacks.started).toHaveLength(2);
        expect(off).not.toHaveBeenCalled();
    });

    it("clears the locks that a stopped repack left, before the next repack starts", async () => {
        const made = world({ limits: { bytes: 330_000, checkpoints: 100, ms: 30 * DAY } });
        // A lock of git that does no harm to the steps between the two repacks: only the removal before the second one can clear it.
        const lock = path.join(made.dataDirectory, "checkpoints", "f1", "git", "stale.lock");
        const seen: boolean[] = [];

        repacks.start = () => {
            seen.push(existsSync(lock));
            writeFileSync(lock, "");

            return { done: Promise.resolve(true), stop: async () => {} };
        };

        for (const name of ["t1", "t2", "t3", "t4"]) {
            // eslint-disable-next-line no-await-in-loop -- turns come one after the other
            await turn(made, name, () => made.write("a.bin", randomBytes(100_000)));
        }

        await made.checkpoints.idle();

        // The repack that follows a drop starts in the same pass as the one before it, so nothing else could have cleared the lock.
        expect(seen.length).toBeGreaterThan(1);
        expect(seen).toEqual(seen.map(() => false));
    });

    it("keeps every checkpoint when the repack fails, and records no more", async () => {
        const off = vi.fn();
        const made = world({ limits: { bytes: 1, checkpoints: 100, ms: 30 * DAY }, onOverBudget: off });

        repacks.start = () => {
            return { done: Promise.resolve(false), stop: async () => {} };
        };
        made.write("a.txt", "a\n");

        for (const name of ["t1", "t2", "t3"]) {
            // eslint-disable-next-line no-await-in-loop -- turns come one after the other
            await turn(made, name, () => made.write("a.txt", name));
            // eslint-disable-next-line no-await-in-loop -- as above: a turn that begins stops the repack
            await made.checkpoints.idle();
        }

        expect(await turnsOf(made)).toEqual(["t1", "t2", "t3"]);
        expect(repacks.started).toHaveLength(1);
        expect(off).toHaveBeenCalledExactlyOnceWith("f1");
    });

    it("says so when the one checkpoint left is over it", async () => {
        const off = vi.fn();
        const made = world({ limits: { bytes: 1, checkpoints: 100, ms: 30 * DAY }, onOverBudget: off });

        made.write("a.txt", "a\n");
        await turn(made, "t1");
        await made.checkpoints.idle();

        expect(await turnsOf(made)).toEqual(["t1"]);
        expect(off).toHaveBeenCalledExactlyOnceWith("f1");
    });
});

describe("a store that is repacked after the time for a checkpoint ran out", () => {
    it("writes the index from what the prune keeps, so no record names a checkpoint it let go of", async () => {
        let at = Date.now();
        const { startCollect } = await vi.importActual<typeof import("./collect")>("./collect");
        const made = world({ clock: () => at, limits: { bytes: 330_000, checkpoints: 100, ms: 30 * DAY } });

        // The repack takes the days that make the oldest of the two newest too old.
        repacks.start = (store) => {
            at += DAY + 1;

            return startCollect(store);
        };

        for (const name of ["t1", "t2", "t3"]) {
            // eslint-disable-next-line no-await-in-loop -- turns come one after the other
            await turn(made, name, () => made.write("a.bin", randomBytes(100_000)));
        }

        at += 29 * DAY;
        await turn(made, "t4", () => made.write("a.bin", randomBytes(100_000)));
        await made.checkpoints.idle();

        const references = git(path.join(made.dataDirectory, "checkpoints", "f1", "git"), "for-each-ref", "--format=%(refname)");
        const records = await made.checkpoints.list(made.root);

        // Whatever the index names, its refs are there.
        expect(records.map((record) => record.turnId)).toEqual(["t4"]);
        expect(records.every((record) => references.includes(`${record.id}-after`))).toBe(true);
    });
});

describe("the stores of chats with no more turns", () => {
    /** Looks after all stores as a launch does. */
    const launch = async (made: World): Promise<void> => {
        made.checkpoints.start();
        await made.checkpoints.idle();
        made.checkpoints.stop();
    };

    it("goes 30 days after the last one, even while the folder's switch is off", async () => {
        let at = Date.now();
        const made = world({ clock: () => at, root: ROOT });

        made.write("a.txt", "a\n");
        await turn(made, "t1");
        await made.checkpoints.idle();
        made.set.enabled = false;
        at += 30 * DAY + 1;
        await launch(made);

        expect(storesOf(made)).toEqual([]);
    });

    it("goes at once when its worktree is certainly gone, and stays when that is not known", async () => {
        const gone = vi.fn(async () => false);
        const made = world({ isGone: gone, root: WORKTREE });

        made.write("a.txt", "a\n");
        await turn(made, "t1");
        await made.checkpoints.idle();
        expect(storesOf(made)).toEqual(["0123456789abcdef-0a1b2c3d"]);

        gone.mockResolvedValue(true);
        await launch(made);

        expect(storesOf(made)).toEqual([]);
        expect(gone).toHaveBeenLastCalledWith(WORKTREE);
    });

    it("leaves alone what it did not make, and a store whose index cannot be read until nothing in it can be younger than 30 days", async () => {
        const at = Date.now();
        const made = world({ clock: () => at, root: ROOT });
        const stores = path.join(made.dataDirectory, "checkpoints");
        const index = path.join(stores, "fedcba9876543210", "index.json");

        mkdirSync(path.join(stores, "notes"), { recursive: true });
        mkdirSync(path.dirname(index));
        writeFileSync(index, "{ cut off");
        await launch(made);
        expect(storesOf(made).toSorted((left, right) => left.localeCompare(right))).toEqual(["fedcba9876543210", "notes"]);

        const old = new Date(at - 31 * DAY);
        const later = world({ clock: () => at });

        mkdirSync(path.join(later.dataDirectory, "checkpoints", "fedcba9876543210"), { recursive: true });
        writeFileSync(path.join(later.dataDirectory, "checkpoints", "fedcba9876543210", "index.json"), "{ cut off");
        utimesSync(path.join(later.dataDirectory, "checkpoints", "fedcba9876543210", "index.json"), old, old);
        await launch(later);
        expect(storesOf(later)).toEqual([]);
    });

    it("keeps what a damaged index named for as long as a checkpoint is kept, and begins anew beside it", async () => {
        let at = Date.now();
        const made = world({ clock: () => at });
        const store = path.join(made.dataDirectory, "checkpoints", "f1");
        const references = (): string[] => git(path.join(store, "git"), "for-each-ref", "--format=%(refname)", "refs/neore/").split("\n").filter(Boolean);

        made.write("a.txt", "a\n");
        await turn(made, "t1");

        const before = references();

        writeFileSync(path.join(store, "index.json"), "{ cut off");
        await turn(made, "t2", () => made.write("a.txt", "b\n"));
        await made.checkpoints.idle();

        expect(await turnsOf(made)).toEqual(["t2"]);
        expect(references()).toEqual(expect.arrayContaining(before));
        expect(readFileSync(path.join(store, "index.json.damaged"), "utf8")).toBe("{ cut off");

        at += 31 * DAY;
        await turn(made, "t3");
        await made.checkpoints.idle();

        expect(await turnsOf(made)).toEqual(["t3"]);
        expect(references().filter((ref) => before.includes(ref))).toEqual([]);
    });

    it("lets go of what a damaged index left before any checkpoint that can be restored, and does not switch off for it", async () => {
        const off = vi.fn();
        const made = world({ limits: { bytes: 1_000_000, checkpoints: 100, ms: 30 * DAY }, onOverBudget: off });
        const store = path.join(made.dataDirectory, "checkpoints", "f1");
        const references = (): string => git(path.join(store, "git"), "for-each-ref", "--format=%(refname)", "refs/neore/");
        let old = "";

        // The hour between two repacks is not what is looked at.
        const again = (): void => rmSync(path.join(store, "upkeep.json"), { force: true });

        for (let index = 1; index <= 20; index += 1) {
            if (index === 8) {
                old = references();
                writeFileSync(path.join(store, "index.json"), "{ cut off");
            }

            // eslint-disable-next-line no-await-in-loop -- turns come one after the other
            await turn(made, `t${String(index)}`, () => made.write("a.bin", randomBytes(100_000)));
            // eslint-disable-next-line no-await-in-loop -- as above
            await made.checkpoints.idle();
            again();
        }

        const kept = await turnsOf(made);
        const left = references();

        expect(off).not.toHaveBeenCalled();
        // As many as fit, not only the newest.
        expect(kept.length).toBeGreaterThan(5);
        expect(kept.at(-1)).toBe("t20");
        // Nothing is kept alive but what they name.
        expect(left.split("\n").filter(Boolean)).toHaveLength(kept.length * 2);
        expect(old.split("\n").filter((name) => name !== "" && left.includes(name))).toEqual([]);
    });

    it("lets go of a checkpoint made after a damaged index as always", async () => {
        const made = world({ limits: { bytes: 1e9, checkpoints: 1, ms: 30 * DAY } });
        const store = path.join(made.dataDirectory, "checkpoints", "f1");

        made.write("a.txt", "a\n");
        await turn(made, "t1");
        writeFileSync(path.join(store, "index.json"), "{ cut off");

        for (const name of ["t2", "t3", "t4"]) {
            // eslint-disable-next-line no-await-in-loop -- turns come one after the other
            await turn(made, name, () => made.write("a.txt", name));
            // eslint-disable-next-line no-await-in-loop -- as above
            await made.checkpoints.idle();
        }

        expect(await turnsOf(made)).toEqual(["t4"]);
        // Two of the checkpoint the damaged index named, two of the newest.
        expect(git(path.join(store, "git"), "for-each-ref", "--format=%(refname)", "refs/neore/").split("\n").filter(Boolean)).toHaveLength(4);
    });

    it("keeps the safety copy of a restore whose journal is damaged, and sees that journal still", async () => {
        const made = world({ root: ROOT });
        const store = path.join(made.dataDirectory, "checkpoints", ROOT.folderId);
        const restore = "0123456789abcdef";

        made.write("a.txt", "a\n");
        await turn(made, "t1");

        const [record] = await made.checkpoints.list(made.root);

        git(path.join(store, "git"), "update-ref", `refs/neore/pre-${restore}`, record?.before.status === "recorded" ? record.before.tree : "");
        writeFileSync(path.join(store, `restore-${restore}.json`), "{ cut off");

        for (const name of ["t2", "t3"]) {
            // eslint-disable-next-line no-await-in-loop -- turns come one after the other
            await turn(made, name, () => made.write("a.txt", name));
            // eslint-disable-next-line no-await-in-loop -- as above
            await made.checkpoints.idle();
        }

        expect(git(path.join(store, "git"), "for-each-ref", "--format=%(refname)")).toContain(`refs/neore/pre-${restore}`);
        expect(readFileSync(path.join(store, `restore-${restore}.json`), "utf8")).toBe("{ cut off");
    });

    it("ages out the journal of a finished restore in a store with no checkpoint left, and then removes the store", async () => {
        let at = Date.now();
        const made = world({ clock: () => at, root: ROOT });
        const store = path.join(made.dataDirectory, "checkpoints", ROOT.folderId);
        const restore = "aaaaaaaaaaaaaaaa";

        made.write("a.txt", "a\n");
        await turn(made, "t1");
        await made.checkpoints.idle();

        // A restore that finished 20 days in, so it outlives the checkpoint it restored to.
        at += 20 * DAY;
        writeFileSync(path.join(store, `restore-${restore}.json`), JSON.stringify({ checkpointId: "ckpt_x", id: restore, ops: [], preRestore: "", startedAt: at, state: "done" }));

        // A stopped `Checkpoints` looks at nothing again, so these looks go without a `stop` between them.
        at += 11 * DAY;
        made.checkpoints.start();
        await made.checkpoints.idle();
        // The checkpoint is dropped, and the journal, 11 days old, keeps the store.
        expect(await turnsOf(made)).toEqual([]);
        expect(storesOf(made)).toEqual([ROOT.folderId]);

        at += 20 * DAY;
        made.checkpoints.start();
        await made.checkpoints.idle();
        made.checkpoints.stop();

        expect(storesOf(made)).toEqual([]);
    });

    it("looks after a store again after a repack was stopped and left locks of git behind", async () => {
        let at = Date.now();
        const made = world({ clock: () => at, root: ROOT });
        const gitDirectory = path.join(made.dataDirectory, "checkpoints", ROOT.folderId, "git");

        made.write("a.txt", "a\n");
        await turn(made, "t1");
        await made.checkpoints.idle();

        // The lock of a ref that is in the store, and the one of the packed refs, as git leaves them when it is killed in the middle of a write.
        const [ref] = git(gitDirectory, "for-each-ref", "--format=%(refname)").split("\n", 1);

        for (const lock of [path.join(gitDirectory, "packed-refs.lock"), path.join(gitDirectory, `${ref}.lock`)]) {
            writeFileSync(lock, "");
        }

        // Its refs must go, which a lock of git would refuse.
        at += 31 * DAY;
        await launch(made);

        expect(storesOf(made)).toEqual([]);
    });

    it("lets go of a state that a stop in the middle of a capture left without a record", async () => {
        const made = world({ root: ROOT });
        const store = path.join(made.dataDirectory, "checkpoints", ROOT.folderId, "git");

        made.write("a.txt", "a\n");
        await turn(made, "t1");
        await made.checkpoints.idle();

        const [record] = await made.checkpoints.list(made.root);

        git(store, "update-ref", "refs/neore/ckpt_lost-before", record?.before.status === "recorded" ? record.before.tree : "");
        await turn(made, "t2");
        await made.checkpoints.idle();

        expect(git(store, "for-each-ref", "--format=%(refname)")).not.toContain("ckpt_lost");
        expect(existsSync(store)).toBe(true);
        expect(await turnsOf(made)).toEqual(["t1", "t2"]);
    });
});
