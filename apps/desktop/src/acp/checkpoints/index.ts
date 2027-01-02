/**
 * File checkpoints: a recorded state of a session root's files before and after each turn of a coding agent, and a way back to one of them.
 *
 * Nothing here talks to the backend. `AgentSession` calls `beforeTurn` before a prompt reaches the agent and `afterTurn` when the turn ends
 * (the manager binds it to the session's root), and the device layer answers a signed `acp_restore` with `plan` and `apply` (`answer.ts`).
 *
 * - A private store per root under the app's data (`store.ts`), refused when it would be inside a shared folder.
 * - A capture lists the folder itself, never `git add` (`capture.ts`); the ignore rules come from the tree the state follows.
 * - A restore is a plan (rows, with `edited` and `conflict` marked), then an apply that journals each file it changes, written only through
 *   the Rust confined writer (`writer.ts`); an interrupted one is finished or undone (`restore.ts`).
 * - Undoing one block of a turn's diff is a restore of one file to bytes made of the turn's two states (`block.ts`), journaled and written
 *   the same way, and only while the file is exactly one this record knows.
 */
import { randomBytes } from "node:crypto";

import { loadSecretPath } from "../../device/addon";
import { folderKey, worktreeKey, WorktreeLocks } from "../worktree-locks";
import { blockWritten, findBlock, withUndone } from "./block";
import type { CacheEntry, Captured } from "./capture";
import { capture, CaptureRefused, entryOnDisk } from "./capture";
import type { SecretTest } from "./exclude";
import { CAPTURE_MS } from "./exclude";
import { GitError } from "./git";
import type { PruneLimits } from "./prune";
import { orUndefined } from "./quiet";
import type { ApplyResult, Environment, Plan } from "./restore";
import { applyPlan, finishJournalOps, interruptedJournals, makePlan, supersededIds, undoJournal, unreadableJournals } from "./restore";
import { CheckpointStore, pin, pinnedTrees, removeFolderStores, removeStore, removeUnapprovedStores, rootOfStore, storeNames, unpin } from "./store";
import { blobOid, listTree, readBlobs, statPaths, writeBlob, writeTree } from "./tree";
import type { CheckpointEvent, CheckpointRecord, CheckpointRoot, Journal, NotRecordedReason, RecordedSides, RestorePhrase, StateRecord, Stopped, StopReason } from "./types";
import { rootIdOf } from "./types";
import type { RootIds } from "./upkeep";
import { StoreUpkeep } from "./upkeep";
import type { RootWriter } from "./writer";

export { runRestore } from "./answer";
export { isWorktreeGone } from "./gone";
export type { ApplyResult, Plan } from "./restore";

/** Said when the copies of a folder that is no longer approved could not all be deleted. Fixed text: it is shown in the local window. */
export const CHECKPOINTS_NOT_DELETED = "The copies kept for a folder could not all be deleted. Use \"Delete checkpoints\" on the folder to try again.";

export type { CheckpointEvent, CheckpointRecord, CheckpointRoot, Journal, PlanRow, RestorePhrase } from "./types";
export { rootIdOf } from "./types";
export { coreWriter } from "./writer";

export interface CheckpointsDependencies {
    clock?: () => number;
    dataDirectory: string;
    /** Whether the folder's checkpoints switch is on (the core's `folderFeatures`), read at every step. */
    enabled: (folderId: string) => boolean;
    env?: NodeJS.ProcessEnv;
    /** Held while the files of a root are being put back (an apply, a finish, an undo) and released after: the root's file-event hooks stay quiet meanwhile. */
    hold?: (root: CheckpointRoot) => () => void;
    /** Whether a root is a worktree that is certainly gone (`gone.ts`): its store goes too. */
    isGone?: (root: RootIds) => Promise<boolean>;
    isSecret?: SecretTest;
    /** Whether the pairing that restore calls are signed under is over (an unpair is under way, or the account removed this computer): one that has not begun to write is refused. */
    isWithdrawn?: () => boolean;
    /** What each store may keep; tests swap it. */
    limits?: PruneLimits;
    /** The root's lock, shared with whatever else works in a root. Captures and restores take it one at a time. */
    locks?: WorktreeLocks;
    log?: (line: string) => void;
    /** What is kept is over its size budget and cannot be brought under it (nothing older left to drop, or a repack that fails): the folder's toggle goes off. (A capture that is too large does not switch it off.) */
    onOverBudget?: (folderId: string) => void;
    platform?: NodeJS.Platform;
    /** Whether any session of this root runs or has a turn queued: a restore is refused then. */
    rootBusy: (root: CheckpointRoot) => boolean;
    /** The folders the person shared (every agent): a store is never kept inside one. */
    shared: () => string[];
    writerFor: (root: CheckpointRoot) => RootWriter;
}

type Refusal = Exclude<RestorePhrase, "partly_restored" | "planned" | "restored">;

/** Why a restore, or the finishing or undoing of one, may not start in a root now. */
type Blocked = "not_enabled" | "session_running";

export type PlanResult = { phrase: Refusal; status: "refused" } | { plan: Plan; status: "planned" };

/** `stopped`: a refusal that can pass came up on the way. The restore can be finished or undone in the local window. */
export type ApplyOutcome = { phrase: Refusal; status: "refused" } | { result: ApplyResult; status: "done" } | { status: "stopped"; why: StopReason };

const newId = (): string => `ckpt_${randomBytes(20).toString("hex")}`;

const latestTree = (records: ReadonlyArray<CheckpointRecord>): string | undefined => {
    for (const record of records.toReversed()) {
        for (const state of [record.after, record.before]) {
            if (state?.status === "recorded") {
                return state.tree;
            }
        }
    }

    return undefined;
};

const eventOf = (id: string, state: "after" | "before", record: StateRecord): CheckpointEvent =>
    record.status === "recorded"
        ? { fileCount: record.fileCount, id, kind: "checkpoint", state, status: "recorded" }
        : { id, kind: "checkpoint", reason: record.reason, state, status: "not_recorded" };

/** The root's lock: the key the rest of the app takes for the same folder or worktree, so one `WorktreeLocks` serializes them all. */
const lockKeyOf = (root: RootIds): string => (root.worktreeId === undefined ? folderKey(root.folderId) : worktreeKey(root.folderId, root.worktreeId));

/** Why a capture or a store could not be made: the capture's own reason, git missing, or a store or folder that cannot be read. */
const reasonOf = (error: unknown): NotRecordedReason => {
    if (error instanceof CaptureRefused) {
        return error.reason;
    }

    return error instanceof GitError && error.missing ? "git_missing" : "unreadable";
};

/**
 * How long a summary's whole read may take, its wait for the root's lock included, and a block undo's search for its block: a prompt, a
 * commit or a restore waits for that lock meanwhile.
 */
const STORE_READ_MS = 5000;

/** How often every store is looked at while the app is open; it is at launch too. */
const LOOK_EVERY_MS = 6 * 60 * 60 * 1000;

/**
 * A block undo the app stopped in is on its turn's record only once it is finished. The journal of an undo of it copies `blocksUndone`, but
 * what it finishes is the file given back: it records nothing.
 */
const noteFinishedBlock = async (store: CheckpointStore, { blocksUndone, checkpointId, ops, undoOf }: Journal): Promise<void> => {
    const [op] = ops;

    if (blocksUndone === undefined || undoOf !== undefined || op?.entry === undefined) {
        return;
    }

    const index = await store.readIndex();
    const checkpoint = index.checkpoints.find((record) => record.id === checkpointId);

    if (checkpoint !== undefined) {
        Object.assign(checkpoint, blockWritten(checkpoint, blocksUndone, { ...op.entry, path: op.path }));
        await store.writeIndex(index);
    }
};

/** A root whose latest capture was too large: the folder it is in, and the one top-level name that held most of it. For the local window only. */
export interface TooLargeNote {
    /** One relative name (no path), when a single top-level directory held the most. */
    directory?: string;
    folderId: string;
}

export class Checkpoints {
    private readonly caches = new Map<string, Map<string, CacheEntry>>();

    /** The roots whose latest capture was too large, until one of them is recorded again. In memory only, and never posted. */
    private readonly tooLarge = new Map<string, TooLargeNote>();

    /** The journals that cannot be read and were said so in the log, so that each is said once. */
    private readonly saidUnreadable = new Set<string>();

    /** The shared secret-name list, loaded from the addon on the first capture: a manager that never records a turn never loads it. */
    private secretTest: SecretTest | undefined;

    private readonly upkeep: StoreUpkeep;

    private timer: ReturnType<typeof setInterval> | undefined;

    /** The last reading of the list of stores. Never rejects. */
    private listing: Promise<void> = Promise.resolve();

    private readonly deps: CheckpointsDependencies & Required<Pick<CheckpointsDependencies, "clock" | "env" | "isSecret" | "locks" | "platform">>;

    public constructor(dependencies: CheckpointsDependencies) {
        this.deps = {
            ...dependencies,
            clock: dependencies.clock ?? Date.now,
            env: dependencies.env ?? process.env,
            isSecret: dependencies.isSecret ?? ((relativePath) => this.secretList()(relativePath)),
            locks: dependencies.locks ?? new WorktreeLocks(),
            platform: dependencies.platform ?? process.platform,
        };
        this.upkeep = new StoreUpkeep({
            clock: this.deps.clock,
            exclusive: async (root, work) => await this.exclusive(root, work),
            isGone: this.deps.isGone,
            limits: this.deps.limits,
            log: this.deps.log,
            onOverBudget: this.deps.onOverBudget,
            open: async (root) => {
                const names = await storeNames(this.deps.dataDirectory);

                return names.includes(rootIdOf(root)) ? await this.open(root, { create: false }) : undefined;
            },
            remove: async (root) => {
                await this.forget(root);
            },
        });
    }

    /** Looks after every store now and then every {@link LOOK_EVERY_MS}, so that what is kept ends in time for a chat with no more turns too. */
    public start(): void {
        this.timer ??= setInterval(this.lookAtAll, LOOK_EVERY_MS);
        this.timer.unref();
        this.lookAtAll();
    }

    /** The app is quitting: a repack ends and none starts. Waits for nothing. */
    public stop(): void {
        clearInterval(this.timer);
        this.upkeep.end();
    }

    /** Resolves when no store waits to be looked after; tests only. */
    public async idle(): Promise<void> {
        await this.listing;
        await this.upkeep.idle();
    }

    /** Removes the store of a root that is gone. The caller holds the root's lock (the removal of its worktree does). */
    public async forget(root: RootIds): Promise<void> {
        const rootId = rootIdOf(root);

        await this.upkeep.pause(rootId);
        await removeStore(this.deps.dataDirectory, rootId);
        this.caches.delete(rootId);
        this.tooLarge.delete(rootId);
    }

    /**
     * Whether every state that is kept of a root is the one its files are in now, so that nothing is lost with its store: a restore can have put away the only copy of some
     * work. Also a restore that is not over, whatever it is about, is something else. Throws where that cannot be told. The caller holds the root's lock.
     */
    public async holdsOnlyWhatIsThere(root: CheckpointRoot): Promise<boolean> {
        const names = await storeNames(this.deps.dataDirectory);

        if (!names.includes(rootIdOf(root))) {
            return true;
        }

        await this.upkeep.pause(rootIdOf(root));

        const store = await this.open(root, { create: false });
        const journals = await store.journalsStrictly();

        if (journals.length > 0) {
            return false;
        }

        const kept = await pinnedTrees(store.gitFor(undefined));

        if (kept.size === 0) {
            return true;
        }

        const { tree } = await this.captureNow(root, store, undefined);

        return kept.size === 1 && kept.has(tree);
    }

    /** Removes every store of one folder (the folder's own and its worktrees'). Returns how many went. */
    public async removeFolder(folderId: string): Promise<number> {
        return await this.upkeep.without(async () => await removeFolderStores(this.deps.dataDirectory, folderId));
    }

    /** Removes the stores of folders that are no longer approved: an unshared folder, an unpair. */
    public async removeUnapproved(approvedFolderIds: ReadonlySet<string>): Promise<void> {
        await this.upkeep.without(async () => await removeUnapprovedStores(this.deps.dataDirectory, approvedFolderIds));
    }

    /** The state of the root just before a prompt reaches the agent. Never throws: a state that cannot be recorded is said so and the prompt goes on. */
    public async beforeTurn(root: CheckpointRoot, turn: { sessionId: string; turnId: string }): Promise<CheckpointEvent> {
        const id = newId();
        const refused = this.unavailable(root);

        if (refused !== undefined) {
            return eventOf(id, "before", { reason: refused, status: "not_recorded" });
        }

        return await this.exclusive(root, async () => {
            let store: CheckpointStore;

            try {
                store = await this.open(root);
            } catch (error) {
                return eventOf(id, "before", { reason: reasonOf(error), status: "not_recorded" });
            }

            try {
                const index = await store.readIndex();
                // The folder's own ignore files, read now: a rule the person edited since the last turn applies at once. (The `after` of the turn still takes
                // the rules of this `before`, so a rule the agent adds during the turn does not hide what it changed.)
                const before = await this.record(root, store, id, "before", undefined);

                index.checkpoints.push({ before, capturedAt: this.deps.clock(), id, sessionId: turn.sessionId, state: "ready", turnId: turn.turnId });
                await store.writeIndex(index);

                return eventOf(id, "before", before);
            } catch (error) {
                // A state that cannot be written down (a full disk) is not a record: it is said so and the prompt goes on, and its refs do not outlive it.
                await orUndefined(async () => await unpin(store.gitFor(undefined), `${id}-before`));

                return eventOf(id, "before", { reason: reasonOf(error), status: "not_recorded" });
            }
        });
    }

    /** The state of the root when the turn ended. Absent when the turn has no recorded `before`, or the toggle went off meanwhile. */
    public async afterTurn(root: CheckpointRoot, turnId: string): Promise<CheckpointEvent | undefined> {
        if (this.unavailable(root) !== undefined) {
            return undefined;
        }

        return await this.exclusive(root, async () => {
            const store = await orUndefined(async () => await this.open(root));

            if (store === undefined) {
                return undefined;
            }

            const index = await orUndefined(async () => await store.readIndex());
            const found = index?.checkpoints.find((record) => record.turnId === turnId && record.after === undefined);

            if (index === undefined || found === undefined) {
                return undefined;
            }

            // A `before` that was too large leaves nothing to restore to, and the folder is as large now: the second walk would only cost the turn its time again.
            if (found.before.status === "not_recorded" && found.before.reason === "too_large") {
                return undefined;
            }

            // The rules of the turn's own `before` tree: a rule the agent added during the turn does not hide what it changed.
            const rulesFrom = found.before.status === "recorded" ? found.before.tree : latestTree(index.checkpoints);

            try {
                found.after = await this.record(root, store, found.id, "after", rulesFrom);
                await store.writeIndex(index);
            } catch (error) {
                return eventOf(found.id, "after", { reason: reasonOf(error), status: "not_recorded" });
            }

            // Not waited for: the turn ends now, and what is too old or too much goes when nobody waits.
            this.upkeep.request(root);

            return eventOf(found.id, "after", found.after);
        });
    }

    /**
     * The bytes `paths` had before and after a turn, from the store alone, for the turn's change summary. Undefined unless both states were
     * recorded. A path is left out when a side of it is over `maxFileBytes`, is a link, or does not fit what is left of `maxBytes`. `null` only
     * says the state holds no such file, not that the folder had none: a capture skips ignored, secret, large and linked files.
     */
    public async turnFiles(
        root: CheckpointRoot,
        turnId: string,
        paths: ReadonlyArray<string>,
        limits: { maxBytes: number; maxFileBytes: number },
    ): Promise<Map<string, RecordedSides> | undefined> {
        if (this.unavailable(root) !== undefined) {
            return undefined;
        }

        const left = this.timeLeft();

        return await this.exclusive(root, async () => {
            // The wait for the lock can have used it all, and then the caller has gone on.
            left();

            const store = await this.open(root, { create: false });
            const index = await store.readIndex();
            const found = index.checkpoints.findLast((record) => record.turnId === turnId);

            if (found?.before.status !== "recorded" || found.after?.status !== "recorded") {
                return undefined;
            }

            const run = store.gitFor(undefined);
            const before = await statPaths(run, found.before.tree, paths, left());
            const after = await statPaths(run, found.after.tree, paths, left());
            const isReadable = (entry: { mode: string; size: number } | undefined): boolean =>
                entry === undefined || ((entry.mode === "100644" || entry.mode === "100755") && entry.size <= limits.maxFileBytes);
            const taken: string[] = [];
            let room = limits.maxBytes;

            for (const file of paths) {
                const sides = [before.get(file), after.get(file)];
                const size = (sides[0]?.size ?? 0) + (sides[1]?.size ?? 0);

                if (sides.every((side) => isReadable(side)) && size <= room) {
                    room -= size;
                    taken.push(file);
                }
            }

            const oids = taken.flatMap((file) => [before.get(file)?.oid, after.get(file)?.oid].filter((oid) => oid !== undefined));
            const blobs = await readBlobs(run, oids, left);
            const bytesOf = (oid: string | undefined): Buffer | null => (oid === undefined ? null : (blobs.get(oid) ?? null));

            return new Map(taken.map((file) => [file, { after: bytesOf(after.get(file)?.oid), before: bytesOf(before.get(file)?.oid) }]));
        });
    }

    /** The folders whose latest capture was too large, for the local window: each says, at most, one top-level name. */
    public tooLargeNow(): TooLargeNote[] {
        return [...this.tooLarge].map(([, note]) => note);
    }

    public async list(root: CheckpointRoot): Promise<CheckpointRecord[]> {
        const store = await orUndefined(async () => await this.open(root, { create: false }));

        if (store === undefined) {
            return [];
        }

        const index = await store.readIndex();

        return index.checkpoints;
    }

    /** What a restore to before the checkpoint's prompt would change. Writes nothing in the folder. */
    public async plan(root: CheckpointRoot, checkpointId: string): Promise<PlanResult> {
        return await this.exclusive(root, async () => {
            const prepared = await this.prepare(root, checkpointId);

            if (prepared.phrase !== undefined) {
                return { phrase: prepared.phrase, status: "refused" };
            }

            const outcome = await makePlan({ checkpoint: prepared.checkpoint, current: prepared.current, plain: prepared.plain, records: prepared.index.checkpoints });

            return outcome.status === "planned" ? { plan: outcome.plan, status: "planned" } : outcome;
        });
    }

    /**
     * Applies the rows the person ticked of a plan they confirmed. The folder is captured first and its plan must still have `token`; that
     * capture is kept as the state "Undo restore" goes back to. Refused while a session of the root runs, or while a restore is unfinished.
     */
    public async apply(root: CheckpointRoot, checkpointId: string, token: string, selected: ReadonlyArray<number>): Promise<ApplyOutcome> {
        return await this.exclusive(root, async () => {
            const prepared = await this.prepare(root, checkpointId);

            if (prepared.phrase !== undefined) {
                return { phrase: prepared.phrase, status: "refused" };
            }

            const { checkpoint, current, index, plain, store } = prepared;
            const outcome = await makePlan({ checkpoint, current, plain, records: index.checkpoints });

            if (outcome.status === "refused") {
                return outcome;
            }

            if (outcome.plan.token !== token || index.used.includes(token)) {
                return { phrase: "folder_changed", status: "refused" };
            }

            // The folder was read since the first look. From here a restore is finished, not cut: half of one would be neither state.
            if (this.deps.isWithdrawn?.() === true) {
                return { phrase: "not_enabled", status: "refused" };
            }

            // Refused above without a file touched, so the root's hooks were not held for it: from here files change.
            return await this.holding(root, async () => {
                const restoreId = randomBytes(8).toString("hex");

                await pin(plain, `pre-${restoreId}`, current.tree);

                // A token is spent before the first file changes, so a restore the app stops in, finished or undone, cannot be applied again with it.
                index.used = [...index.used, token].slice(-500);
                await store.writeIndex(index);

                const result = await applyPlan(this.environment(root, store, plain), {
                    checkpointId,
                    current,
                    plan: outcome.plan,
                    restoreId,
                    selected,
                    target: outcome.target,
                });

                if (typeof result === "string") {
                    // Refused before any file changed: the token and the safety copy go back.
                    await unpin(plain, `pre-${restoreId}`);
                    index.used = index.used.filter((spent) => spent !== token);
                    await store.writeIndex(index);

                    return { phrase: result, status: "refused" };
                }

                if ("stopped" in result) {
                    return { status: "stopped", why: result.stopped };
                }

                checkpoint.state = "restored";
                await store.writeIndex(index);

                return { result, status: "done" };
            });
        });
    }

    /**
     * Undoes one block of what the checkpoint's turn changed, or with `redo` puts it back. Refused like an apply is. The file must be
     * exactly the turn's `after` with the blocks this record has as undone (or with none undone, the person having taken them back by hand):
     * it is compared here, and the write is held to the identity the compared file had. Nothing is matched loosely or moved.
     */
    public async block(root: CheckpointRoot, checkpointId: string, block: string, redo: boolean): Promise<ApplyOutcome> {
        return await this.exclusive(root, async () => {
            const prepared = await this.prepare(root, checkpointId);

            if (prepared.phrase !== undefined) {
                return { phrase: prepared.phrase, status: "refused" };
            }

            const { checkpoint, current, index, plain, store } = prepared;

            if (checkpoint.before.status !== "recorded" || checkpoint.after?.status !== "recorded") {
                return { phrase: "block_unavailable", status: "refused" };
            }

            const found = await findBlock(plain, checkpoint.before.tree, checkpoint.after.tree, block, this.timeLeft());

            if (found === undefined) {
                return { phrase: "block_unavailable", status: "refused" };
            }

            const now = current.entries.get(found.path);
            const onDisk = await entryOnDisk(root.path, found.path);

            if (now === undefined || now.mode === "120000" || onDisk?.oid !== now.oid) {
                return { phrase: "folder_changed", status: "refused" };
            }

            const recorded = new Set(checkpoint.undone);
            const others = found.ids.filter((id) => id !== block && recorded.has(id));
            const elsewhere = [...recorded].filter((id) => !found.ids.includes(id));
            const restoreId = randomBytes(8).toString("hex");

            for (const undone of [others, []]) {
                const without = withUndone(found, new Set(undone));
                const withIt = withUndone(found, new Set([...undone, block]));
                const [from, to] = redo ? [withIt, without] : [without, withIt];
                const entry = { mode: now.mode, oid: blobOid(to) };
                const blocksUndone = [...elsewhere, ...undone, ...(redo ? [] : [block])];
                const record = async (): Promise<void> => {
                    Object.assign(checkpoint, blockWritten(checkpoint, blocksUndone, { ...entry, path: found.path }));
                    await store.writeIndex(index);
                };

                // Already so: an answer that was lost, asked again. Said as done, and written down.
                if (now.oid === entry.oid) {
                    // eslint-disable-next-line no-await-in-loop -- the first candidate that fits ends the loop
                    await record();

                    return { result: { phrase: "restored", restored: 1, restoreId, skipped: 0 }, status: "done" };
                }

                if (now.oid !== blobOid(from)) {
                    continue;
                }

                if (this.deps.isWithdrawn?.() === true) {
                    return { phrase: "not_enabled", status: "refused" };
                }

                // eslint-disable-next-line no-await-in-loop -- the first candidate that fits ends the loop
                return await this.holding(root, async () => {
                    await pin(plain, `pre-${restoreId}`, current.tree);
                    await writeBlob(store.gitDir, entry.oid, to);
                    await pin(plain, `new-${restoreId}`, await writeTree(store, new Map([...current.entries, [found.path, entry]])));

                    const result = await applyPlan(this.environment(root, store, plain), {
                        blocksUndone,
                        checkpointId,
                        current,
                        plan: { otherSession: false, rows: [{ conflict: false, edited: false, op: "restore", path: found.path }], token: "" },
                        restoreId,
                        selected: [0],
                        target: new Map([[found.path, entry]]),
                    });

                    if (typeof result === "string") {
                        await unpin(plain, `pre-${restoreId}`);
                        await unpin(plain, `new-${restoreId}`);

                        return { phrase: result, status: "refused" };
                    }

                    if ("stopped" in result) {
                        return { status: "stopped", why: result.stopped };
                    }

                    // The one file changed between the compare and the write: the writer left it as it was.
                    if (result.restored === 0) {
                        return { phrase: "folder_changed", status: "refused" };
                    }

                    await record();

                    return { result, status: "done" };
                });
            }

            return { phrase: "folder_changed", status: "refused" };
        });
    }

    /** Restores that did not finish: the app stopped while they ran. */
    public async interrupted(root: CheckpointRoot): Promise<Journal[]> {
        const store = await orUndefined(async () => await this.open(root, { create: false }));

        return store === undefined ? [] : await interruptedJournals(store);
    }

    /** The journals of restores that cannot be read, with the file each is in: until one is removed no restore starts and no checkpoint is let go. */
    public async unreadable(root: CheckpointRoot): Promise<{ file: string; id: string }[]> {
        const store = await orUndefined(async () => await this.open(root, { create: false }));

        return store === undefined ? [] : await this.unreadableIn(store);
    }

    /** Deletes a journal that cannot be read, once the person chose to. Refused like a restore is, and when the journal can be read after all. */
    public async removeUnreadable(root: CheckpointRoot, restoreId: string): Promise<boolean> {
        return await this.exclusive(root, async () => {
            const store = await orUndefined(async () => await this.open(root, { create: false }));

            if (store === undefined || this.blockedFor(root) !== undefined) {
                return false;
            }

            const record = await store.readJournalOrUnreadable(restoreId);

            if (record !== "unreadable") {
                return false;
            }

            await store.removeJournal(restoreId);

            return true;
        });
    }

    public async finish(root: CheckpointRoot, restoreId: string): Promise<ApplyResult | Stopped | undefined> {
        return await this.exclusive(root, async () => {
            if (this.blockedFor(root) !== undefined) {
                return undefined;
            }

            const found = await this.journalOf(root, restoreId, ["applying"]);

            if (found === undefined) {
                return undefined;
            }

            const result = await this.holding(root, async () => await finishJournalOps(this.environment(root, found.store, found.store.gitFor(undefined)), found.journal));

            if (!("stopped" in result) && result.skipped === 0) {
                await noteFinishedBlock(found.store, found.journal);
            }

            return result;
        });
    }

    /** Goes back to the state the folder held just before a restore, for the files that restore changed. */
    public async undo(root: CheckpointRoot, restoreId: string, states: ReadonlyArray<Journal["state"]> = ["applying", "done", "partly"]): Promise<ApplyResult | Stopped | undefined> {
        return await this.exclusive(root, async () => {
            if (this.blockedFor(root) !== undefined) {
                return undefined;
            }

            const found = await this.journalOf(root, restoreId, states);

            // The journal of an undo is finished, not undone in turn.
            return found === undefined || found.journal.undoOf !== undefined
                ? undefined
                : await this.holding(root, async () => await undoJournal(this.environment(root, found.store, found.store.gitFor(undefined)), found.journal));
        });
    }

    /** Why a restore, or the finishing or undoing of one, may not start in this root now: its switch is off, or a session or a commit of it runs. */
    public blockedNow(root: CheckpointRoot): Blocked | undefined {
        return this.blockedFor(root);
    }

    /**
     * Finishes or undoes a restore the app stopped in (answered like an apply, with the same refusals), held to what an apply is held to: refused while a session or a commit of the root runs or the
     * switch is off, run under the root's lock with its hooks quiet. A restore that is not interrupted any more (or never was) is `checkpoint_gone`.
     */
    public async resume(root: CheckpointRoot, restoreId: string, action: "finish" | "undo"): Promise<ApplyOutcome> {
        // Judged under the lock `undo` takes: a row drawn while a Finish was still running must not undo the restore that Finish has completed since.
        const result = action === "finish" ? await this.finish(root, restoreId) : await this.undo(root, restoreId, ["applying"]);

        if (result !== undefined) {
            return "stopped" in result ? { status: "stopped", why: result.stopped } : { result, status: "done" };
        }

        // Refused inside the lock: say why. A switch or a session that changed since the first look is the reason, or a journal that cannot be read; otherwise there was nothing to resume.
        const unreadable = await this.unreadable(root);

        return { phrase: this.blockedFor(root) ?? (unreadable.length > 0 ? "interrupted" : "checkpoint_gone"), status: "refused" };
    }

    // ── internals ─────────────────────────────────────────────────────────────────────────────

    private readonly lookAtAll = (): void => {
        this.listing = this.requestAll();
    };

    private async requestAll(): Promise<void> {
        let names: string[];

        try {
            names = await storeNames(this.deps.dataDirectory);
        } catch (error) {
            this.deps.log?.(`[checkpoints] the stores could not be listed: ${error instanceof Error ? error.message : "unknown"}`);

            return;
        }

        for (const name of names) {
            const root = rootOfStore(name);

            // Any other name is not a store of this app: it stays.
            if (root !== undefined) {
                this.upkeep.request(root);
            }
        }
    }

    /** What is left of {@link STORE_READ_MS} from now, each time it is asked; it throws once nothing is. */
    private timeLeft(): () => number {
        const deadline = this.deps.clock() + STORE_READ_MS;

        return (): number => {
            const remaining = deadline - this.deps.clock();

            if (remaining <= 0) {
                throw new Error("the recorded files were not read in time");
            }

            return remaining;
        };
    }

    /** Runs `work` under the root's lock, with no repack of its store at work. */
    private async exclusive<Result>(root: RootIds, work: () => Promise<Result>): Promise<Result> {
        return await this.deps.locks.run(lockKeyOf(root), async () => {
            await this.upkeep.pause(rootIdOf(root));

            return await work();
        });
    }

    private secretList(): SecretTest {
        this.secretTest ??= loadSecretPath();

        return this.secretTest;
    }

    /** Runs a step that changes the folder's files with the root's hooks held quiet (`hold`), released when it ends however it ends. */
    private async holding<Result>(root: CheckpointRoot, work: () => Promise<Result>): Promise<Result> {
        const release = this.deps.hold?.(root);

        try {
            return await work();
        } finally {
            release?.();
        }
    }

    private unavailable(root: CheckpointRoot): NotRecordedReason | undefined {
        if (this.deps.platform === "win32") {
            return "unsupported_platform";
        }

        return this.deps.enabled(root.folderId) ? undefined : "disabled";
    }

    private async open(root: RootIds, options: { create?: boolean } = {}): Promise<CheckpointStore> {
        const store = await CheckpointStore.open({ dataDirectory: this.deps.dataDirectory, env: this.deps.env, rootId: rootIdOf(root), shared: this.deps.shared() });

        if (options.create !== false) {
            await store.init();
        }

        return store;
    }

    private environment(root: CheckpointRoot, store: CheckpointStore, plain: Environment["plain"]): Environment {
        return { clock: this.deps.clock, plain, root: root.path, store, writer: this.deps.writerFor(root) };
    }

    /** A capture that never throws: what it could not record is a reason. */
    private async record(root: CheckpointRoot, store: CheckpointStore, id: string, kind: "after" | "before", rulesFrom: string | undefined): Promise<StateRecord> {
        try {
            const captured = await this.captureNow(root, store, rulesFrom);

            await pin(store.gitFor(undefined), `${id}-${kind}`, captured.tree);
            this.tooLarge.delete(rootIdOf(root));

            return { fileCount: captured.fileCount, status: "recorded", tree: captured.tree };
        } catch (error) {
            const reason = reasonOf(error);

            if (reason === "too_large") {
                // The toggle stays on and the next turn tries again: removing the tree, or an ignore rule for it, is all it takes to record again.
                this.tooLarge.set(rootIdOf(root), { folderId: root.folderId, ...(error instanceof CaptureRefused && error.directory !== undefined && { directory: error.directory }) });
            }

            this.deps.log?.(`[checkpoints] a state was not recorded: ${reason}`);

            return { reason, status: "not_recorded" };
        }
    }

    private async captureNow(root: CheckpointRoot, store: CheckpointStore, rulesFrom: string | undefined): Promise<Captured> {
        const now = this.deps.clock;
        const captured = await capture({
            cache: this.caches.get(rootIdOf(root)),
            deadline: now() + CAPTURE_MS,
            isSecret: this.deps.isSecret,
            now,
            root: root.path,
            rulesFrom,
            store,
        });

        this.caches.set(rootIdOf(root), captured.cache);

        return captured;
    }

    /** Why a restore of this root may not start now: its switch is off (or the platform has no checkpoints), or a session of it runs. */
    private blockedFor(root: CheckpointRoot): Blocked | undefined {
        if (this.deps.platform === "win32" || !this.deps.enabled(root.folderId)) {
            return "not_enabled";
        }

        return this.deps.rootBusy(root) ? "session_running" : undefined;
    }

    /** `blockedFor` for a signed call, which can outlive the pairing it was signed under while it waits for the lock. The window's own Finish and Undo are not such calls. */
    private callBlockedFor(root: CheckpointRoot): Blocked | undefined {
        return this.deps.isWithdrawn?.() === true ? "not_enabled" : this.blockedFor(root);
    }

    /** What a plan and an apply both need: the checks that refuse them, the store, the record and the folder as it is now. */
    private async prepare(
        root: CheckpointRoot,
        checkpointId: string,
    ): Promise<
        | { checkpoint: CheckpointRecord; current: Captured; index: Awaited<ReturnType<CheckpointStore["readIndex"]>>; phrase?: undefined; plain: Environment["plain"]; store: CheckpointStore }
        | { phrase: Refusal }
    > {
        const blocked = this.callBlockedFor(root);

        if (blocked !== undefined) {
            return { phrase: blocked };
        }

        let store: CheckpointStore;

        try {
            store = await this.open(root);
        } catch (error) {
            return { phrase: error instanceof GitError && error.missing ? "git_missing" : "checkpoint_gone" };
        }

        const unfinished = await interruptedJournals(store);
        const unreadable = await this.unreadableIn(store);

        if (unfinished.length > 0 || unreadable.length > 0) {
            return { phrase: "interrupted" };
        }

        const index = await store.readIndex();
        const checkpoint = index.checkpoints.find((record) => record.id === checkpointId);

        if (checkpoint === undefined) {
            return { phrase: "checkpoint_gone" };
        }

        const plain = store.gitFor(undefined);

        // The tree the folder is compared with must exist: a store that lost objects cannot restore.
        if (checkpoint.before.status === "recorded") {
            const chosen = checkpoint.before.tree;

            if ((await orUndefined(async () => await listTree(plain, chosen))) === undefined) {
                return { phrase: "checkpoint_gone" };
            }
        }

        try {
            // The folder is read under the rules the chosen state was recorded under: a rule the agent added since must not hide the files it changed.
            const rulesFrom = checkpoint.before.status === "recorded" ? checkpoint.before.tree : latestTree(index.checkpoints);

            return { checkpoint, current: await this.captureNow(root, store, rulesFrom), index, plain, store };
        } catch (error) {
            return { phrase: error instanceof CaptureRefused && error.reason === "git_missing" ? "git_missing" : "checkpoint_gone" };
        }
    }

    private async unreadableIn(store: CheckpointStore): Promise<{ file: string; id: string }[]> {
        const ids = await unreadableJournals(store);

        for (const id of ids) {
            const file = store.journalPath(id);

            if (!this.saidUnreadable.has(file)) {
                this.saidUnreadable.add(file);
                this.deps.log?.(`[checkpoints] a restore record cannot be read, so no restore starts and no checkpoint is let go in its folder until it is removed: ${file}`);
            }
        }

        return ids.map((id) => {
            return { file: store.journalPath(id), id };
        });
    }

    private async journalOf(root: CheckpointRoot, restoreId: string, states: ReadonlyArray<Journal["state"]>): Promise<{ journal: Journal; store: CheckpointStore } | undefined> {
        const store = await orUndefined(async () => await this.open(root, { create: false }));
        const journal = store === undefined ? undefined : await orUndefined(async () => await store.readJournal(restoreId));

        if (store === undefined || journal === undefined || !states.includes(journal.state)) {
            return undefined;
        }

        // A journal that cannot be read may be an undo of this restore: finishing or undoing it now could put back rows the undo already undid.
        const unreadable = await this.unreadableIn(store);

        if (unreadable.length > 0) {
            return undefined;
        }

        // A restore an undo has taken over is the undo's to finish; running both would do the restore's rows after the undo undid them.
        const taken = await supersededIds(store);

        return taken.has(restoreId) ? undefined : { journal, store };
    }
}
