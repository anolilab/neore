import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { git, trackedWorlds } from "../testing/checkpoint-world";
import { fitting } from "./prune";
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

const storeOf = async (made: ReturnType<typeof world>): Promise<CheckpointStore> =>
    await CheckpointStore.open({ dataDirectory: made.dataDirectory, env: process.env, rootId: "f1", shared: made.shared });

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

    it("does not drop a checkpoint from the index when its ref cannot be removed", async () => {
        let at = Date.now();
        const made = world({ clock: () => at });

        made.write("a.txt", "v0\n");

        const old = await turn(made, "t1", () => made.write("a.txt", "v1\n"));
        const store = await storeOf(made);

        // A lock beside the ref: git cannot remove it.
        mkdirSync(path.join(store.gitDir, "refs", "neore"), { recursive: true });
        writeFileSync(path.join(store.gitDir, "refs", "neore", `${old}-before.lock`), "");

        at += 31 * DAY;
        await turn(made, "t2", () => made.write("b.txt", "new\n"));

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
