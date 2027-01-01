/* eslint-disable no-await-in-loop -- a repack, the size after it and what goes next follow from one another */

/**
 * What the stores of file checkpoints need when no turn waits for it: old checkpoints dropped, disk space given back, and the store of a worktree
 * that is gone removed.
 *
 * A look at a store is short and runs under the root's lock. A repack (`git gc`) can take minutes, so it does not hold the lock: it is started under it
 * and then runs beside everything else, and whoever takes the lock next stops it first (`pause`), which takes a moment. So no object is ever let go
 * while a capture or a restore is at work, and neither waits for a repack.
 */
import { stat } from "node:fs/promises";

import type { Collecting } from "./collect";
import { startCollect } from "./collect";
import type { PruneLimits } from "./prune";
import { fitting, LIMITS, storeBytes, trim } from "./prune";
import { orUndefined } from "./quiet";
import type { CheckpointStore, StoreIndex } from "./store";
import { removeStaleLocks } from "./store";
import type { CheckpointRoot } from "./types";
import { rootIdOf } from "./types";

/** A root by its ids: what the store is named after. */
export type RootIds = Pick<CheckpointRoot, "folderId" | "worktreeId">;

/** The least time between two repacks of one store, by when they started. */
export const COLLECT_EVERY_MS = 60 * 60 * 1000;
/** How soon one that a turn or a restore stopped is tried again. */
export const RETRY_STOPPED_MS = 10 * 60 * 1000;

export interface UpkeepOptions {
    clock: () => number;
    collect?: (store: CheckpointStore) => Collecting;
    /** Runs `work` under the root's lock, after a repack of the root's store was stopped. */
    exclusive: <Result>(root: RootIds, work: () => Promise<Result>) => Promise<Result>;
    /** Whether the root is a worktree that is certainly gone. Asked under the root's lock. */
    isGone?: (root: RootIds) => Promise<boolean>;
    limits?: PruneLimits;
    log?: (line: string) => void;
    /** What is kept is over its size and cannot be brought under it. */
    onOverBudget?: (folderId: string) => void;
    /** The store of a root that has one; it makes none. */
    open: (root: RootIds) => Promise<CheckpointStore | undefined>;
    remove: (root: RootIds) => Promise<void>;
}

type Outcome = "done" | "failed" | "stopped";

const hasJournals = async (store: CheckpointStore): Promise<boolean> => {
    const journals = await store.journalsStrictly();

    return journals.length > 0;
};

export class StoreUpkeep {
    private readonly limits: PruneLimits;

    /** The repack that runs now, of the store with this name: one at a time for the whole computer. */
    private running: { collecting: Collecting; isStopped: boolean; rootId: string } | undefined;

    /** The roots that wait for their turn: a second request for one is the same request. */
    private readonly waiting = new Set<string>();

    private queue: Promise<void> = Promise.resolve();

    /** How many callers delete stores now (`without`): no step of this class starts in one meanwhile. */
    private held = 0;

    /** The step that is at work in a store now, a repack aside. Never rejects. */
    private step: Promise<unknown> = Promise.resolve();

    private isEnded = false;

    public constructor(private readonly options: UpkeepOptions) {
        this.limits = options.limits ?? LIMITS;
    }

    /** Asks for a look at the root's store, soon and after those asked for before. Returns at once. */
    public request(root: RootIds): void {
        const rootId = rootIdOf(root);

        if (this.isEnded || this.waiting.has(rootId)) {
            return;
        }

        this.waiting.add(rootId);
        this.queue = this.next(this.queue, root);
    }

    /** Resolves when nothing asked for so far is left to do. */
    public async idle(): Promise<void> {
        await this.queue;
    }

    /** Stops a repack of this store, and resolves once nothing of it runs. */
    public async pause(rootId: string): Promise<void> {
        const { running } = this;

        if (running?.rootId === rootId) {
            running.isStopped = true;
            await running.collecting.stop();
        }
    }

    /** Runs `work`, which deletes stores, with nothing of this class at work in any and nothing starting: a step that opened one just then would make it again. */
    public async without<Result>(work: () => Promise<Result>): Promise<Result> {
        this.held += 1;

        try {
            if (this.running !== undefined) {
                await this.pause(this.running.rootId);
            }

            await this.step;

            return await work();
        } finally {
            this.held -= 1;
        }
    }

    /** The app is quitting: a repack is told to end, and nothing new starts. Never throws and waits for nothing. */
    public end(): void {
        this.isEnded = true;

        if (this.running !== undefined) {
            // eslint-disable-next-line unicorn/prefer-await -- the app is quitting and cannot wait; what is left ends with it
            this.pause(this.running.rootId).catch(() => {});
        }
    }

    private async next(before: Promise<void>, root: RootIds): Promise<void> {
        await before;
        this.waiting.delete(rootIdOf(root));

        if (this.isEnded) {
            return;
        }

        try {
            const store = await this.inStore(root, async () => await this.look(root));

            if (store !== undefined) {
                await this.shrink(root, store);
            }
        } catch (error) {
            // The next request looks again.
            this.options.log?.(`[checkpoints] a store could not be looked after: ${error instanceof Error ? error.message : "unknown"}`);
        }
    }

    /** Runs one short step under the root's lock; `undefined` when stores are being deleted or the app quits. */
    private async inStore<Result>(root: RootIds, work: () => Promise<Result>): Promise<Result | undefined> {
        return await this.options.exclusive(root, async () => {
            if (this.isEnded || this.held > 0) {
                return undefined;
            }

            const step = work();

            this.step = orUndefined(async () => await step);

            return await step;
        });
    }

    /** Drops what is too old or too many, and a store with nothing in it. Under the root's lock. `undefined` when there is no store (any more). */
    private async look(root: RootIds): Promise<CheckpointStore | undefined> {
        const store = await this.options.open(root);

        if (store === undefined) {
            return undefined;
        }

        if ((await this.options.isGone?.(root)) === true) {
            await this.options.remove(root);

            return undefined;
        }

        let index: StoreIndex | undefined;

        try {
            index = await store.readIndexStrictly();
        } catch (error) {
            // It names no checkpoint any more, and none in the store is newer than the file.
            if (error instanceof TypeError) {
                await this.dropUnreadable(root, store);
            }

            return undefined;
        }

        const damagedAt = index === undefined ? await store.lastDamaged() : undefined;

        if (damagedAt !== undefined && this.options.clock() - damagedAt <= this.limits.ms) {
            return undefined;
        }

        const { freed, kept } = index === undefined ? { freed: false, kept: 0 } : await this.age(store, index);

        if (kept > 0) {
            return store;
        }

        if (await hasJournals(store)) {
            // Only the journals are left: what they held may be repacked away.
            return freed ? store : undefined;
        }

        await this.options.remove(root);

        return undefined;
    }

    /**
     * Drops the checkpoints that are too old or too many, and the finished journals that are. A store with no checkpoint left is looked at too: the
     * journals of its finished restores age out, and it is removed once the last one has. Under the root's lock.
     */
    private async age(store: CheckpointStore, index: StoreIndex): Promise<{ freed: boolean; kept: number }> {
        const records = index.checkpoints;

        if (records.length === 0 && !(await hasJournals(store))) {
            return { freed: false, kept: 0 };
        }

        // A repack that was stopped can have left a lock of git behind, which would fail every ref removal below.
        await removeStaleLocks(store);

        const { freed, kept } = await trim(store, store.gitFor(undefined), index, this.options.clock(), this.limits);

        if (kept.length < records.length) {
            await store.writeIndex({ ...index, checkpoints: kept });
        }

        if (freed) {
            const upkeep = await store.readUpkeep();

            await store.writeUpkeep({ ...upkeep, due: true });
        }

        return { freed, kept: kept.length };
    }

    private async dropUnreadable(root: RootIds, store: CheckpointStore): Promise<void> {
        const [found, journals] = [await stat(store.indexPath), await store.journalsStrictly()];

        if (journals.length === 0 && this.options.clock() - found.mtimeMs > this.limits.ms) {
            await this.options.remove(root);
        }
    }

    /** Repacks the store when something in it can go, and drops the oldest while it is over its size. A repack that did not end well ends this. */
    private async shrink(root: RootIds, store: CheckpointStore): Promise<void> {
        const plain = store.gitFor(undefined);
        const size = async (): Promise<number> => (await orUndefined(async () => await storeBytes(plain))) ?? 0;
        const upkeep = await store.readUpkeep();
        const startedAt = this.options.clock();

        if (startedAt - upkeep.triedAt < COLLECT_EVERY_MS) {
            return;
        }

        let bytes = await size();

        if (!upkeep.due && bytes <= this.limits.bytes) {
            return;
        }

        await store.writeUpkeep({ due: true, triedAt: startedAt });

        let outcome = await this.collect(root, store);

        while (outcome === "done") {
            bytes = await size();

            if (bytes <= this.limits.bytes) {
                await store.writeUpkeep({ due: false, triedAt: startedAt });

                return;
            }

            const hasRoom = await this.inStore(root, async () => await this.dropOldest(store));

            // Its stores are being deleted, or the app quits.
            if (hasRoom === undefined) {
                return;
            }

            if (!hasRoom) {
                await store.writeUpkeep({ due: false, triedAt: startedAt });
                this.options.onOverBudget?.(root.folderId);

                return;
            }

            outcome = await this.collect(root, store);
        }

        if (outcome === "stopped") {
            await store.writeUpkeep({ due: true, triedAt: startedAt - COLLECT_EVERY_MS + RETRY_STOPPED_MS });

            return;
        }

        this.options.log?.("[checkpoints] a store could not be repacked");

        // Dropping checkpoints frees nothing while a repack fails (a full disk): those there are stay, and no more are recorded.
        if (bytes > this.limits.bytes) {
            this.options.onOverBudget?.(root.folderId);
        }
    }

    /** Drops as many of the oldest checkpoints as must go for the store to fit; `false` when none may. Under the root's lock. */
    private async dropOldest(store: CheckpointStore): Promise<boolean> {
        const plain = store.gitFor(undefined);
        const index = await store.readIndexStrictly();

        // What no record names goes before any checkpoint that can still be restored.
        if (index?.orphans !== undefined) {
            index.orphans = undefined;

            const { freed, kept: named } = await trim(store, plain, index, this.options.clock(), this.limits);

            index.checkpoints = named;
            await store.writeIndex(index);

            if (freed) {
                return true;
            }
        }

        const kept = index === undefined ? undefined : await fitting(store, plain, index.checkpoints, this.limits.bytes);

        if (index === undefined || kept === undefined) {
            return false;
        }

        // What stays is what `trim` keeps: time passed during the repack, and a checkpoint that has become too old goes with the rest.
        const trimmed = await trim(store, plain, { checkpoints: kept }, this.options.clock(), this.limits);

        index.checkpoints = trimmed.kept;
        await store.writeIndex(index);

        return true;
    }

    /** One repack. It starts under the root's lock, so nothing is at work in the store, and is waited for without it. */
    private async collect(root: RootIds, store: CheckpointStore): Promise<Outcome> {
        const running = await this.inStore(root, async () => {
            // Deleted since the look: there is nothing to repack, which is no failure.
            if ((await orUndefined(async () => await stat(store.indexPath))) === undefined) {
                return undefined;
            }

            // Nothing of ours is at work in the store now; a lock left by a repack that was stopped would make this one fail.
            await orUndefined(async () => await removeStaleLocks(store));

            this.running = { collecting: (this.options.collect ?? startCollect)(store), isStopped: false, rootId: store.rootId };

            return this.running;
        });

        if (running === undefined) {
            return "stopped";
        }

        const isDone = await running.collecting.done;

        this.running = undefined;

        if (running.isStopped) {
            return "stopped";
        }

        return isDone ? "done" : "failed";
    }
}
