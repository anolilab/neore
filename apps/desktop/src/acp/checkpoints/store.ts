import { chmod, mkdir, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";

import { ReplacedNotSyncedError, writeFileAtomic } from "../../atomic-file";
import { readState, readStateAsIs } from "../../state-file";
import { isInside } from "../clone";
import type { RunGit } from "./git";
import { createGit, storeEnvironment } from "./git";
import { orUndefined } from "./quiet";
import type { CheckpointRecord, Journal } from "./types";

/** The store cannot be kept where the agent can rewrite it. Fixed text: it is shown in the local window. */
export const STORE_SHARED = "the app's data folder is inside a shared folder, so checkpoints cannot be kept safely";
export const STORE_FAILED = "the checkpoint store could not be made on this computer";

const ROOT_ID = /^[\w-]{1,80}$/u;
const REF_PREFIX = "refs/neore/";
const JOURNAL_FILE = /^restore-([\da-f]{16})\.json$/u;
/** The name of a store this app made: the folder's id, and the worktree's after it. */
const STORE_NAME = /^([\da-f]{16})(?:-([\da-f]{8}))?$/u;

export interface StoreIndex {
    checkpoints: CheckpointRecord[];
    /** What the store kept alive when its index was found damaged, by ref name, and when that index was last written. No record names these. */
    orphans?: { names: string[]; since: number };
    /** Plan tokens an apply has used: a token is good for one apply. */
    used: string[];
    v: 1;
}

/** When the store was last repacked, and whether something was dropped that is still on the disk. */
export interface Upkeep {
    due: boolean;
    triedAt: number;
}

export interface OpenOptions {
    dataDirectory: string;
    env: NodeJS.ProcessEnv;
    rootId: string;
    /** The folders the person shared (any agent): the store must not be inside one. */
    shared: ReadonlyArray<string>;
}

const writeAtomic = async (file: string, text: string): Promise<void> => {
    try {
        await writeFileAtomic(file, text, { mode: 0o600 });
    } catch (error) {
        // The file is replaced and only its folder could not be synced: the new index is the one on disk.
        if (!(error instanceof ReplacedNotSyncedError)) {
            throw error;
        }
    }
};

/**
 * One session root's private store: a bare git directory (its own objects, refs and index) with an index file of the checkpoints it holds.
 * It lives under the app's own data, outside every shared folder, so nothing an agent writes in the folder can redirect it. The agent runs
 * as the person and could still read or write the store: it is a place to keep copies, not a security boundary.
 */
export class CheckpointStore {
    public static async open(options: OpenOptions): Promise<CheckpointStore> {
        if (!ROOT_ID.test(options.rootId)) {
            throw new Error(STORE_FAILED);
        }

        const base = path.join(options.dataDirectory, "checkpoints");

        let real: string;

        try {
            await mkdir(base, { mode: 0o700, recursive: true });
            real = await realpath(base);
        } catch {
            throw new Error(STORE_FAILED);
        }

        // A share that is not there any more cannot hold the store: its own path stands in for it.
        const shares = await Promise.all(
            options.shared.map(async (folder) => {
                try {
                    return await realpath(folder);
                } catch {
                    return folder;
                }
            }),
        );

        if (shares.some((share) => isInside(share, real))) {
            throw new Error(STORE_SHARED);
        }

        const store = new CheckpointStore(path.join(real, options.rootId), options.rootId, storeEnvironment(options.env));

        try {
            await mkdir(store.directory, { mode: 0o700, recursive: true });
            await chmod(store.directory, 0o700);
        } catch {
            throw new Error(STORE_FAILED);
        }

        return store;
    }

    public readonly directory: string;

    public readonly gitDir: string;

    public readonly rootId: string;

    public readonly env: NodeJS.ProcessEnv;

    private constructor(directory: string, rootId: string, env: NodeJS.ProcessEnv) {
        this.directory = directory;
        this.gitDir = path.join(directory, "git");
        this.rootId = rootId;
        this.env = env;
    }

    /** Makes the git directory once. A git that is not installed throws the error `createGit` gives. */
    public async init(): Promise<void> {
        if ((await orUndefined(async () => await stat(path.join(this.gitDir, "HEAD")))) !== undefined) {
            return;
        }

        // `--work-tree` is for every step after this one: a bare repository is made without it.
        await this.gitFor(undefined)(["init", "--bare", "--quiet"]);
    }

    /** A git runner on this store, with the work tree at `workTree` (the scratch folder of ignore rules), or none. */
    public gitFor(workTree: string | undefined, options: { indexFile?: string } = {}): RunGit {
        const env = options.indexFile === undefined ? this.env : { ...this.env, GIT_INDEX_FILE: options.indexFile };

        return createGit({ env, gitDir: this.gitDir, workTree });
    }

    /**
     * Throws when the index is there and cannot be read: an empty one in its place would be written back, and every checkpoint lost. After a damaged one the
     * store begins anew, and what it kept alive until then is written down as {@link StoreIndex.orphans}.
     */
    public async readIndex(): Promise<StoreIndex> {
        const text = await readState(this.indexPath);
        const since = text === undefined ? await this.lastDamaged() : undefined;

        if (since !== undefined) {
            return { checkpoints: [], orphans: { names: await pinned(this.gitFor(undefined)), since }, used: [], v: 1 };
        }

        const { checkpoints, orphans, used } = JSON.parse(text ?? "{}") as Partial<StoreIndex>;

        return { checkpoints: Array.isArray(checkpoints) ? checkpoints : [], ...(orphans && { orphans }), used: Array.isArray(used) ? used : [], v: 1 };
    }

    /** When the damaged index that was set aside was last written, if there is one: no checkpoint it named is newer. */
    public async lastDamaged(): Promise<number | undefined> {
        const copy = await orUndefined(async () => await stat(`${this.indexPath}.damaged`));

        return copy?.mtimeMs;
    }

    /** The index for a step that deletes what it does not name: `undefined` when there is none, and it throws when there is one that cannot be read. */
    public async readIndexStrictly(): Promise<StoreIndex | undefined> {
        const text = await readState(this.indexPath);

        if (text === undefined) {
            return undefined;
        }

        const parsed = JSON.parse(text) as Partial<StoreIndex>;

        if (!Array.isArray(parsed.checkpoints)) {
            throw new TypeError("not an index of checkpoints");
        }

        return { checkpoints: parsed.checkpoints, ...(parsed.orphans && { orphans: parsed.orphans }), used: Array.isArray(parsed.used) ? parsed.used : [], v: 1 };
    }

    public async readUpkeep(): Promise<Upkeep> {
        try {
            const { due, triedAt } = JSON.parse(await readFile(path.join(this.directory, "upkeep.json"), "utf8")) as Partial<Upkeep>;

            return { due: due === true, triedAt: typeof triedAt === "number" ? triedAt : 0 };
        } catch {
            return { due: false, triedAt: 0 };
        }
    }

    public async writeUpkeep(upkeep: Upkeep): Promise<void> {
        await writeAtomic(path.join(this.directory, "upkeep.json"), JSON.stringify(upkeep));
    }

    public async writeIndex(index: StoreIndex): Promise<void> {
        await writeAtomic(this.indexPath, JSON.stringify(index));
    }

    public journalPath(restoreId: string): string {
        return path.join(this.directory, `restore-${restoreId}.json`);
    }

    public get indexPath(): string {
        return path.join(this.directory, "index.json");
    }

    public async journals(): Promise<string[]> {
        return (await orUndefined(async () => await this.journalsStrictly())) ?? [];
    }

    /** The journals for a step that deletes what they do not hold: it throws when they cannot be listed. */
    public async journalsStrictly(): Promise<string[]> {
        const names = await readdir(this.directory);

        return names.flatMap((name) => JOURNAL_FILE.exec(name)?.[1] ?? []);
    }

    /** `undefined` when there is none or it is damaged; a damaged one keeps its name, which holds on to the safety copy of its restore. It throws when the journal is there and cannot be read: that is not "none", see {@link readJournalOrUnreadable}. */
    public async readJournal(restoreId: string): Promise<Journal | undefined> {
        const text = await readStateAsIs(this.journalPath(restoreId));

        try {
            return JSON.parse(text ?? "") as Journal;
        } catch {
            return undefined;
        }
    }

    /** As {@link readJournal}, with `"unreadable"` for a journal that is there and cannot be read: what it says is not known, so it counts as a restore still applying. */
    public async readJournalOrUnreadable(restoreId: string): Promise<Journal | "unreadable" | undefined> {
        try {
            return await this.readJournal(restoreId);
        } catch {
            return "unreadable";
        }
    }

    /** Deletes a journal, whether it is a file or something else in a file's place. */
    public async removeJournal(restoreId: string): Promise<void> {
        await rm(this.journalPath(restoreId), { force: true, recursive: true });
    }

    public async writeJournal(restoreId: string, journal: Journal): Promise<void> {
        await writeAtomic(this.journalPath(restoreId), JSON.stringify(journal));
    }
}

/** The names of the root stores under the data folder. */
export const storeNames = async (dataDirectory: string): Promise<string[]> => {
    try {
        return await readdir(path.join(dataDirectory, "checkpoints"));
    } catch (error) {
        // No folder is no store; a folder that cannot be listed is not the same, and must not look like an empty one.
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return [];
        }

        throw error;
    }
};

/** The folder and the worktree a store's name stands for; `undefined` for a name this app did not make. */
export const rootOfStore = (name: string): { folderId: string; worktreeId?: string } | undefined => {
    const found = STORE_NAME.exec(name);

    return found === null ? undefined : { folderId: found[1] ?? "", ...(found[2] !== undefined && { worktreeId: found[2] }) };
};

/** The names of the trees the store keeps alive (`pin`). */
export const pinned = async (run: RunGit): Promise<string[]> => {
    const listed = await run(["for-each-ref", "--format=%(refname)", REF_PREFIX]);

    return listed
        .toString("utf8")
        .split("\n")
        .flatMap((name) => (name.startsWith(REF_PREFIX) ? [name.slice(REF_PREFIX.length)] : []));
};

/** The trees the store keeps alive, whether or not its index names them. */
export const pinnedTrees = async (run: RunGit): Promise<Set<string>> => {
    const listed = await run(["for-each-ref", "--format=%(objectname)", REF_PREFIX]);

    return new Set(listed.toString("utf8").split("\n").filter((tree) => tree !== ""));
};

/** Keeps a tree alive under a ref, so a prune that removes the ref is what lets `gc` drop it. */
export const pin = async (run: RunGit, name: string, tree: string): Promise<void> => {
    await run(["update-ref", `${REF_PREFIX}${name}`, tree]);
};

/** Removes a ref; one that is not there is done. A ref that cannot be removed throws, so the tree it keeps is not forgotten. */
export const unpin = async (run: RunGit, name: string): Promise<void> => {
    await run(["update-ref", "-d", `${REF_PREFIX}${name}`]);
};

/** The `*.lock` files of git under a directory of the store's git directory; the object folders hold none and are many, so they are not entered. */
const locksUnder = async (directory: string, isTop: boolean): Promise<string[]> => {
    const entries = (await orUndefined(async () => await readdir(directory, { withFileTypes: true }))) ?? [];
    const found = await Promise.all(
        entries.map(async (entry) => {
            const entryPath = path.join(directory, entry.name);

            if (entry.isDirectory()) {
                return isTop && entry.name === "objects" ? [] : await locksUnder(entryPath, false);
            }

            return entry.isFile() && entry.name.endsWith(".lock") ? [entryPath] : [];
        }),
    );

    return found.flat();
};

/**
 * Removes the lock files that git left in the store when its processes were stopped in the middle of a ref write (`packed-refs.lock`, one under
 * `refs/neore/`): while one is there every `update-ref` of the store fails. Only for a caller that holds the root's lock with no git of ours at work in
 * the store; only `*.lock` files, only in this store's git directory.
 */
export const removeStaleLocks = async (store: CheckpointStore): Promise<void> => {
    const locks = await locksUnder(store.gitDir, true);

    await Promise.all(locks.map(async (lock) => await rm(lock, { force: true })));
};

/** Removes one root's store without opening it. Safe for a name this module made; any other name is refused. */
export const removeStore = async (dataDirectory: string, rootId: string): Promise<void> => {
    if (ROOT_ID.test(rootId)) {
        await rm(path.join(dataDirectory, "checkpoints", rootId), { force: true, maxRetries: 2, recursive: true });
    }
};

const ownedBy = (name: string, folderId: string): boolean => name === folderId || name.startsWith(`${folderId}-`);

/** Removes every store of one folder (the folder's own and its worktrees'). Returns how many went. */
export const removeFolderStores = async (dataDirectory: string, folderId: string): Promise<number> => {
    const names = await storeNames(dataDirectory);
    const owned = names.filter((name) => ownedBy(name, folderId));

    await Promise.all(owned.map(async (name) => await removeStore(dataDirectory, name)));

    return owned.length;
};

/** Removes the stores of folders that are no longer approved: an unshared folder, an unpair. Returns the names removed. */
export const removeUnapprovedStores = async (dataDirectory: string, approvedFolderIds: ReadonlySet<string>): Promise<string[]> => {
    const names = await storeNames(dataDirectory);
    const approved = [...approvedFolderIds];
    const gone = names.filter((name) => approved.every((folderId) => !ownedBy(name, folderId)));

    await Promise.all(gone.map(async (name) => await removeStore(dataDirectory, name)));

    return gone;
};
