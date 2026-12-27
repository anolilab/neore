import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { git, trackedWorlds } from "../testing/checkpoint-world";
import { fitting, storeBytes } from "./prune";
import { CheckpointStore } from "./store";

const world = trackedWorlds();
const DAY = 24 * 60 * 60 * 1000;

const turn = async (made: ReturnType<typeof world>, name: string, change: () => void): Promise<string> => {
    const event = await made.checkpoints.beforeTurn(made.root, { sessionId: "s1", turnId: name });

    change();
    await made.checkpoints.afterTurn(made.root, name);
    await made.checkpoints.idle();

    return event.id;
};

const storeOf = async (made: ReturnType<typeof world>, rootId = "f1"): Promise<CheckpointStore> =>
    await CheckpointStore.open({ dataDirectory: made.dataDirectory, env: process.env, rootId, shared: made.shared });

const references = (store: CheckpointStore): string => git(store.gitDir, "for-each-ref", "--format=%(refname)", "refs/neore/");

describe("what a prune leaves for a restore that is not finished", () => {
    it("keeps the checkpoint an unfinished undo restores to, and the safety copy it reads, however old they are", async () => {
        let at = Date.now();
        const made = world({ clock: () => at });

        made.write("a.txt", "v0\n");

        const first = await turn(made, "t1", () => made.write("a.txt", "v1\n"));
        const plan = await made.checkpoints.plan(made.root, first);

        if (plan.status !== "planned") {
            throw new Error("not planned");
        }

        const done = await made.checkpoints.apply(made.root, first, plan.plan.token, plan.plan.rows.map((_row, index) => index));

        if (done.status !== "done") {
            throw new Error("refused");
        }

        // The undo changes a file, and the app stops: its journal is `applying` and the restore's is closed.
        made.crashIn(1);
        await expect(made.checkpoints.undo(made.root, done.result.restoreId)).rejects.toThrow("the app stopped here");
        made.set.crashAfterWrite = undefined;

        at += 31 * DAY;
        await turn(made, "t2", () => made.write("b.txt", "new\n"));

        const store = await storeOf(made);
        const kept = await made.checkpoints.list(made.root);

        expect(references(store)).toContain(`refs/neore/pre-${done.result.restoreId}`);
        expect(kept.map((record) => record.id)).toContain(first);
    });

    // A folder in the journal's place is there and cannot be read, for every user: it may be a restore that did not finish, so nothing is let go and no new restore starts.
    it("holds every checkpoint and refuses a restore while a journal cannot be read", async () => {
        let at = Date.now();
        const made = world({ clock: () => at });

        made.write("a.txt", "v0\n");

        const first = await turn(made, "t1", () => made.write("a.txt", "v1\n"));
        const plan = await made.checkpoints.plan(made.root, first);

        if (plan.status !== "planned") {
            throw new Error("not planned");
        }

        made.crashIn(1);
        await expect(made.checkpoints.apply(made.root, first, plan.plan.token, plan.plan.rows.map((_row, index) => index))).rejects.toThrow("the app stopped here");
        made.set.crashAfterWrite = undefined;

        const store = await storeOf(made);

        const journals = await store.journals();

        for (const id of journals) {
            rmSync(store.journalPath(id));
            mkdirSync(store.journalPath(id));
        }

        at += 31 * DAY;

        const second = await turn(made, "t2", () => made.write("b.txt", "new\n"));

        const listed = await made.checkpoints.list(made.root);

        expect(listed.map((record) => record.id)).toContain(first);
        expect(await made.checkpoints.plan(made.root, second)).toEqual({ phrase: "interrupted", status: "refused" });
        expect(await fitting(store, store.gitFor(undefined), listed, 1)).toBeUndefined();
    });

    // A folder that cannot be written is not one a ref can be removed from: root can write anywhere, so there is nothing to refuse.
    it.skipIf(process.getuid?.() === 0)("does not drop a checkpoint from the index when its ref cannot be removed", async () => {
        let at = Date.now();
        // A store named by hex ids, which is what a look at every store goes through.
        const made = world({ clock: () => at, root: { folderId: "0123456789abcdef" } });

        made.write("a.txt", "v0\n");

        const old = await turn(made, "t1", () => made.write("a.txt", "v1\n"));
        const store = await storeOf(made, "0123456789abcdef");
        // Git cannot remove a ref from a folder that cannot be written. (A lock of git beside the ref would not do: it is cleared before a prune.)
        const referencesFolder = path.join(store.gitDir, "refs", "neore");

        chmodSync(referencesFolder, 0o500);

        try {
            // The look at every store drops what is too old: the ref cannot go, so the record stays.
            at += 31 * DAY;
            made.checkpoints.start();
            await made.checkpoints.idle();
            made.checkpoints.stop();
        } finally {
            chmodSync(referencesFolder, 0o700);
        }

        const left = await made.checkpoints.list(made.root);

        expect(left.map((record) => record.id)).toContain(old);
        expect(references(store)).toContain(`refs/neore/${old}-before`);
    });

    it("works out which of the newest checkpoints fit before any goes, and lets the newest stay whatever its size", async () => {
        const made = world();

        for (const name of ["t1", "t2", "t3", "t4"]) {
            // eslint-disable-next-line no-await-in-loop -- turns come one after the other
            await turn(made, name, () => made.write("a.bin", randomBytes(100_000)));
        }

        const store = await storeOf(made);
        const plain = store.gitFor(undefined);
        const records = await made.checkpoints.list(made.root);
        const names = async (bytes: number, from = records): Promise<string[] | undefined> => {
            const kept = await fitting(store, plain, from, bytes);

            return kept?.map((record) => record.turnId);
        };

        // Each turn starts from the state the last one left, so two checkpoints hold three states.
        expect(await names(320_000)).toEqual(["t3", "t4"]);
        expect(await names(1)).toEqual(["t4"]);
        expect(await names(1, records.slice(3))).toBeUndefined();
        expect(references(store).trim().split("\n")).toHaveLength(8);
    });
});

describe("the size of a store", () => {
    it("counts the objects and the packs, and not the garbage that a repack does not remove", async () => {
        const said = ["count: 3", "size: 10", "in-pack: 4", "packs: 1", "size-pack: 20", "prune-packable: 0", "garbage: 2", "size-garbage: 5000"].join("\n");

        expect(await storeBytes(async () => Buffer.from(said))).toBe(30 * 1024);
    });
});
