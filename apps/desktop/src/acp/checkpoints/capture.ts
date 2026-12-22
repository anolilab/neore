/* eslint-disable no-await-in-loop -- the walk reads a disk and runs git in order, one folder and one file at a time, with the deadline checked between steps */
import type { Dirent } from "node:fs";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, readlink, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import type { SecretTest } from "./exclude";
import { awkwardName, GIT_ENTRY, MAX_FILE_BYTES, MAX_FILES, MAX_NEW_BYTES, MAX_PATH_BYTES, MAX_RULES_BYTES } from "./exclude";
import type { RunGit } from "./git";
import { GitError } from "./git";
import { orUndefined } from "./quiet";
import type { CheckpointStore } from "./store";
import type { Entry, EntryMode } from "./tree";
import { blobOid, listTree, presentBlobs, readBlobs, writeBlob, writeTree } from "./tree";
import type { NotRecordedReason, Stamp } from "./types";

/** A capture that could not be made. `reason` is the fixed token that goes into the state's record. */
export class CaptureRefused extends Error {
    /** For `too_large`: the one top-level name of the folder that held most of what went over. Stays on this computer; never part of a record or a post. */
    public readonly directory: string | undefined;

    public readonly reason: NotRecordedReason;

    public constructor(reason: NotRecordedReason, directory?: string) {
        super(reason);
        this.directory = directory;
        this.reason = reason;
    }
}

/** The top-level name a relative path sits under, or `undefined` for a file of the folder itself. */
const topLevelOf = (relativePath: string): string | undefined => {
    const slash = relativePath.indexOf("/");

    return slash === -1 ? undefined : relativePath.slice(0, slash);
};

/** The top-level directory with the largest share, so a notice can name where the weight is. */
const heaviest = (shares: ReadonlyMap<string, number>): string | undefined => [...shares].toSorted(([, left], [, right]) => right - left)[0]?.[0];

const addShare = (shares: Map<string, number>, relativePath: string, amount: number): void => {
    const top = topLevelOf(relativePath);

    if (top === undefined) {
        return;
    }

    shares.set(top, (shares.get(top) ?? 0) + amount);
};

/** A file's identity as the last capture saw it: while it is the same and old enough, its blob is not read again. */
export interface CacheEntry {
    key: string;
    mode: EntryMode;
    oid: string;
}

export interface CaptureOptions {
    /** Blobs of the last capture of this root, by path. Updated by the caller from {@link Captured.cache}. */
    cache?: ReadonlyMap<string, CacheEntry>;
    /** When this capture must be over (epoch ms). */
    deadline: number;
    isSecret: SecretTest;
    now: () => number;
    root: string;

    /**
     * The tree whose own `.gitignore` files give the ignore rules. The folder's current ones are read only when there is none (the very
     * first state of a root): an agent that adds a rule during a turn then still has the files it hides recorded.
     */
    rulesFrom?: string;
    store: CheckpointStore;
}

export interface Captured {
    cache: Map<string, CacheEntry>;
    entries: Map<string, Entry>;
    fileCount: number;
    /** Paths on disk that were seen and not recorded, with why. Never leaves this computer. */
    skipped: Map<string, string>;
    stamps: Map<string, Stamp>;
    tree: string;
}

/** A file touched this recently may still be written to within the clock's granularity: its cached blob is not trusted. */
const RACY_NS = 2000n * 1_000_000n;
const MAX_LINK_BYTES = 4096;
const IGNORE_FILE = ".gitignore";
/** Files whose bytes are held at once, between being read and being in the store. */
const BATCH = 64;

interface StatLike {
    dev: bigint;
    ino: bigint;
    isFile: () => boolean;
    isSymbolicLink: () => boolean;
    mtimeNs: bigint;
    size: bigint;
}

/** What a name is on disk, in the shape the Rust writer reads and compares (`fs/writer.rs`). */
export const stampOf = (info: StatLike): Stamp => {
    let kind: Stamp["kind"] = "dir";

    if (info.isSymbolicLink()) {
        kind = "link";
    } else if (info.isFile()) {
        kind = "file";
    }

    return { dev: info.dev.toString(), ino: info.ino.toString(), kind, mtimeNs: info.mtimeNs.toString(), size: Number(info.size) };
};

// eslint-disable-next-line no-bitwise -- the execute bits of a file mode
export const modeOf = (mode: bigint): EntryMode => ((mode & 0o111n) === 0n ? "100644" : "100755");

const cacheKey = (stamp: Stamp, mode: EntryMode): string => `${stamp.dev}:${stamp.ino}:${String(stamp.size)}:${stamp.mtimeNs}:${mode}`;

interface Candidate {
    isDirectory: boolean;
    relativePath: string;
}

interface Seen {
    cached: boolean;
    /** The bytes that were read and judged, until the blob is in the store; a cached file has none. */
    content?: Buffer;
    entry: Entry;
    relativePath: string;
    size: number;
    /** What the file was when it was looked at: the identity a later write is held to. */
    stamp: Stamp;
}

/** Reads a regular file through `O_NOFOLLOW`, checks the open handle is the file that was looked at, and returns its bytes. */
export const readRegular = async (abs: string, expected: { dev: bigint; ino: bigint }): Promise<Buffer | undefined> => {
    // eslint-disable-next-line no-bitwise -- open flags are a bit set
    const handle = await orUndefined(async () => await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK));

    if (handle === undefined) {
        return undefined;
    }

    try {
        const info = await handle.stat({ bigint: true });

        if (!info.isFile() || info.dev !== expected.dev || info.ino !== expected.ino || info.nlink > 1n || info.size > BigInt(MAX_FILE_BYTES)) {
            return undefined;
        }

        // One byte more than the file had when it was looked at: a file that has grown since is not the one that was judged.
        const size = Number(info.size);
        const bytes = Buffer.allocUnsafe(size + 1);
        let length = 0;

        for (;;) {
            const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);

            if (bytesRead === 0) {
                break;
            }

            length += bytesRead;

            if (length > size) {
                return undefined;
            }
        }

        return bytes.subarray(0, length);
    } catch {
        return undefined;
    } finally {
        await handle.close();
    }
};

/** The folder's own `.gitignore`, only for the very first state of a root: a regular file of a sane size, never through a link. */
const readIgnoreFile = async (abs: string): Promise<Buffer | undefined> => {
    const info = await orUndefined(async () => await lstat(abs, { bigint: true }));

    if (info === undefined || !info.isFile() || info.size > BigInt(MAX_RULES_BYTES)) {
        return undefined;
    }

    return await readRegular(abs, info);
};

type Inspected = { seen: Seen } | { skip: string };

interface Looking {
    cache: ReadonlyMap<string, CacheEntry> | undefined;
    root: string;
    startNs: bigint;
}

const inspectLink = async (abs: string, relativePath: string, info: StatLike): Promise<Inspected> => {
    const target = await orUndefined(async () => await readlink(abs, { encoding: "buffer" }));

    if (target === undefined || target.length === 0 || target.length > MAX_LINK_BYTES) {
        return { skip: "unreadable" };
    }

    // The writer takes a target as text: one that is not valid text would come back as another link.
    if (!Buffer.from(target.toString("utf8"), "utf8").equals(target)) {
        return { skip: "name" };
    }

    return { seen: { cached: false, content: target, entry: { mode: "120000", oid: blobOid(target) }, relativePath, size: target.length, stamp: stampOf(info) } };
};

/** What one path of the folder is: a link or a file to record, or why it is not. A file whose identity is unchanged and old enough keeps its blob. */
const inspect = async (relativePath: string, looking: Looking): Promise<Inspected> => {
    const abs = path.join(looking.root, relativePath);
    const info = await orUndefined(async () => await lstat(abs, { bigint: true }));

    if (info === undefined) {
        return { skip: "unreadable" };
    }

    if (info.isSymbolicLink()) {
        return await inspectLink(abs, relativePath, info);
    }

    if (!info.isFile()) {
        return { skip: "special" };
    }

    if (info.size > BigInt(MAX_FILE_BYTES)) {
        return { skip: "too_large_file" };
    }

    if (info.nlink > 1n) {
        return { skip: "hard_linked" };
    }

    const stamp = stampOf(info);
    const mode = modeOf(info.mode);
    const known = looking.cache?.get(relativePath);

    if (known?.key === cacheKey(stamp, mode) && info.mtimeNs < looking.startNs - RACY_NS) {
        return { seen: { cached: true, entry: { mode, oid: known.oid }, relativePath, size: stamp.size, stamp } };
    }

    const bytes = await readRegular(abs, info);

    return bytes === undefined ? { skip: "unreadable" } : { seen: { cached: false, content: bytes, entry: { mode, oid: blobOid(bytes) }, relativePath, size: bytes.length, stamp } };
};

const gitReason = (error: GitError): NotRecordedReason => {
    if (error.missing) {
        return "git_missing";
    }

    return error.timedOut ? "too_slow" : "unreadable";
};

const guarded = async <Result>(work: () => Promise<Result>): Promise<Result> => {
    try {
        return await work();
    } catch (error) {
        if (error instanceof CaptureRefused) {
            throw error;
        }

        throw new CaptureRefused(error instanceof GitError ? gitReason(error) : "unreadable");
    }
};

interface Walk {
    left: () => number;
    options: CaptureOptions;
    plain: RunGit;
    rules: RunGit;
    scratch: string;
    skipped: Map<string, string>;
}

/** The ignore files of the tree this state follows, put where git can read them as a work tree of ignore files only. */
const seedRules = async (walk: Walk, rulesFrom: string): Promise<void> => {
    const tree = await listTree(walk.plain, rulesFrom, walk.left());
    const ignoreFiles = [...tree].filter(([file, entry]) => entry.mode !== "120000" && path.posix.basename(file) === ".gitignore");
    const blobs = await readBlobs(walk.plain, ignoreFiles.map(([, entry]) => entry.oid), walk.left());

    for (const [file, entry] of ignoreFiles) {
        await mkdir(path.join(walk.scratch, path.posix.dirname(file)), { recursive: true });
        await writeFile(path.join(walk.scratch, file), blobs.get(entry.oid) ?? "");
    }
};

/** Sorts what a folder holds into what may be recorded and what is skipped: `.git`, awkward names and secrets. */
const candidatesOf = async (walk: Walk, folder: string, listing: ReadonlyArray<Dirent>): Promise<Candidate[]> => {
    const { options, scratch, skipped } = walk;
    const found: Candidate[] = [];

    for (const item of listing) {
        const relativePath = folder === "" ? item.name : `${folder}/${item.name}`;

        if (item.name === GIT_ENTRY) {
            skipped.set(relativePath, "git");
        } else if (awkwardName(item.name) || Buffer.byteLength(relativePath) > MAX_PATH_BYTES) {
            // The writer refuses a path that long, and the core would not sign a list that held one: it is not recorded, so it is never a row.
            skipped.set(relativePath, "name");
        } else if (options.isSecret(relativePath)) {
            skipped.set(relativePath, "secret");
        } else {
            found.push({ isDirectory: item.isDirectory(), relativePath });

            if (item.isDirectory()) {
                // The rules see a folder as a folder, so a rule that names only folders (`build/`) applies.
                await mkdir(path.join(scratch, relativePath), { recursive: true });
            }
        }
    }

    return found;
};

/** What one folder holds that may be recorded: `.git`, secrets and awkward names are skipped here, and a nested repository is not entered at all. */
const readFolder = async (walk: Walk, folder: string): Promise<Candidate[]> => {
    const { options, scratch, skipped } = walk;
    const listing = await orUndefined(async () => await readdir(path.join(options.root, folder), { withFileTypes: true }));

    if (listing === undefined) {
        if (folder === "") {
            throw new CaptureRefused("unreadable");
        }

        skipped.set(folder, "unreadable");

        return [];
    }

    // A repository of its own inside the folder is a boundary: its files are its own history's.
    if (folder !== "" && listing.some((item) => item.name === GIT_ENTRY)) {
        skipped.set(folder, "nested_repository");

        return [];
    }

    await mkdir(path.join(scratch, folder), { recursive: true });

    if (options.rulesFrom === undefined) {
        const ignoreFile = await readIgnoreFile(path.join(options.root, folder, ".gitignore"));

        if (ignoreFile !== undefined) {
            await writeFile(path.join(scratch, folder, ".gitignore"), ignoreFile);
        }
    }

    return await candidatesOf(walk, folder, listing);
};

/** Which of these paths the rules ignore. */
const ignoredAmong = async (walk: Walk, candidates: ReadonlyArray<Candidate>): Promise<Set<string>> => {
    if (candidates.length === 0) {
        return new Set();
    }

    try {
        const out = await walk.rules(["check-ignore", "--no-index", "-z", "--stdin"], {
            input: candidates.map((item) => `${item.relativePath}\0`).join(""),
            timeoutMs: walk.left(),
        });

        return new Set(out.toString("utf8").split("\0").filter((name) => name !== ""));
    } catch (error) {
        // `check-ignore` says 1 when nothing is ignored.
        if (error instanceof GitError && error.code === 1) {
            return new Set();
        }

        throw error;
    }
};

/**
 * Records the state of a session root as a git tree in its store, without touching the folder.
 *
 * Nothing goes through git's `add`: the files are listed here, judged (the shared secret-name list, a size cap, one name per file, no
 * devices or pipes, a nested repository is a boundary, `.git` is never entered), hashed here, written as blobs only when the store lacks them
 * (`hash-object --no-filters`, so no attribute, line-ending or filter setting changes a byte), and put in a tree through a private index.
 * Reading a blob back with `cat-file` returns exactly what was on disk.
 */
export const capture = async (options: CaptureOptions): Promise<Captured> => {
    const { deadline, now, store } = options;
    const left = (): number => {
        const remaining = deadline - now();

        if (remaining <= 0) {
            throw new CaptureRefused("too_slow");
        }

        return remaining;
    };
    const scratch = await mkdtemp(path.join(store.directory, "rules-"));
    const walk: Walk = { left, options, plain: store.gitFor(undefined), rules: store.gitFor(scratch), scratch, skipped: new Map() };
    const looking: Looking = { cache: options.cache, root: options.root, startNs: BigInt(now()) * 1_000_000n };
    const intake = makeIntake(walk);

    try {
        return await guarded(async () => {
            looking.cache = await stillStored(walk, options.cache);

            if (options.rulesFrom !== undefined) {
                await seedRules(walk, options.rulesFrom);
            }

            const seen = await walkTree(walk, looking, intake);

            await intake.flush();

            return await record(walk, seen);
        });
    } finally {
        await rm(scratch, { force: true, recursive: true });
    }
};

/** What the rules leave of these paths. The rules of a folder are recorded with it even when they ignore themselves: the next state is read under them. */
const unignored = async (walk: Walk, candidates: ReadonlyArray<Candidate>): Promise<Candidate[]> => {
    const ignored = await ignoredAmong(walk, candidates);
    const kept: Candidate[] = [];

    for (const item of candidates) {
        if (ignored.has(item.relativePath) && (item.isDirectory || path.posix.basename(item.relativePath) !== IGNORE_FILE)) {
            // Seen and left out, so a restore plan does not take it for a file that is not there.
            walk.skipped.set(item.relativePath, "ignored");
        } else {
            kept.push(item);
        }
    }

    return kept;
};

/** Looks at one file: it is recorded (its bytes go to `intake`) or left out with the reason. */
const takeFile = async (walk: Walk, looking: Looking, intake: Intake, seen: Seen[], relativePath: string): Promise<void> => {
    walk.left();

    const result = await inspect(relativePath, looking);

    if ("skip" in result) {
        walk.skipped.set(relativePath, result.skip);

        return;
    }

    seen.push(result.seen);

    if (seen.length > MAX_FILES) {
        const shares = new Map<string, number>();

        for (const file of seen) {
            addShare(shares, file.relativePath, 1);
        }

        throw new CaptureRefused("too_large", heaviest(shares));
    }

    await intake.add(result.seen);
};

/** Every file of the folder that may be recorded, level by level, with its bytes handed to `intake` a few at a time. */
const walkTree = async (walk: Walk, looking: Looking, intake: Intake): Promise<Seen[]> => {
    const seen: Seen[] = [];

    for (let level = [""]; level.length > 0;) {
        walk.left();

        const candidates: Candidate[] = [];

        for (const folder of level) {
            candidates.push(...(await readFolder(walk, folder)));
        }

        const kept = await unignored(walk, candidates);

        level = kept.filter((item) => item.isDirectory).map((item) => item.relativePath);

        const files = kept.filter((candidate) => !candidate.isDirectory);

        for (const item of files) {
            await takeFile(walk, looking, intake, seen, item.relativePath);
        }
    }

    return seen;
};

/** The cached blobs the store still holds: a store that lost some (deleted, or pruned) must not have their ids put in a tree. */
const stillStored = async (walk: Walk, cache: ReadonlyMap<string, CacheEntry> | undefined): Promise<ReadonlyMap<string, CacheEntry> | undefined> => {
    if (cache === undefined) {
        return undefined;
    }

    const oids = new Set(Array.from(cache.values(), (known) => known.oid));
    const present = await presentBlobs(walk.plain, [...oids], walk.left());

    return new Map([...cache].filter(([, known]) => present.has(known.oid)));
};

interface Intake {
    add: (file: Seen) => Promise<void>;
    flush: () => Promise<void>;
}

/**
 * Puts the blobs of the files it is given in the store from the bytes that were read and judged, never by opening the path again: a file
 * swapped for a link since it was looked at cannot make the store hold what the link points to. The bytes of a few files are held at a time:
 * those read are written, or found to be in the store already, and let go. A blob the store has already is not written again.
 */
const makeIntake = (walk: Walk): Intake => {
    const pending: Seen[] = [];
    const written = new Set<string>();
    const weight = new Map<string, number>();
    let bytes = 0;

    const flush = async (): Promise<void> => {
        const batch = [...pending];

        pending.length = 0;

        const fresh = batch.filter((file) => file.content !== undefined);
        const present = await presentBlobs(walk.plain, [...new Set(fresh.map((file) => file.entry.oid))], walk.left());

        for (const file of fresh) {
            const { oid } = file.entry;

            if (file.content !== undefined && !present.has(oid) && !written.has(oid)) {
                bytes += file.size;
                addShare(weight, file.relativePath, file.size);

                if (bytes > MAX_NEW_BYTES) {
                    throw new CaptureRefused("too_large", heaviest(weight));
                }

                await writeBlob(walk.options.store.gitDir, oid, file.content);
                written.add(oid);
            }

            file.content = undefined;
        }
    };

    return {
        add: async (file) => {
            pending.push(file);

            if (pending.length >= BATCH) {
                await flush();
            }
        },
        flush,
    };
};

/** Makes the tree of what was seen. */
const record = async (walk: Walk, seen: ReadonlyArray<Seen>): Promise<Captured> => {
    const { left, plain, skipped } = walk;
    const entries = new Map<string, Entry>();
    const stamps = new Map<string, Stamp>();
    const cache = new Map<string, CacheEntry>();

    for (const file of seen) {
        if (skipped.has(file.relativePath)) {
            continue;
        }

        entries.set(file.relativePath, file.entry);
        stamps.set(file.relativePath, file.stamp);

        if (file.entry.mode !== "120000") {
            cache.set(file.relativePath, { key: cacheKey(file.stamp, file.entry.mode), mode: file.entry.mode, oid: file.entry.oid });
        }
    }

    left();

    const tree = await writeTree(walk.options.store, entries, left());

    // git leaves out a name it will not hold in a tree (`.GIT`, `git~1`) and still succeeds: what is not in the tree was not recorded.
    const stored = await listTree(plain, tree, left());

    const refused: string[] = [];

    for (const file of entries.keys()) {
        if (!stored.has(file)) {
            refused.push(file);
        }
    }

    for (const file of refused) {
        entries.delete(file);
        stamps.delete(file);
        cache.delete(file);
        skipped.set(file, "name");
    }

    return { cache, entries, fileCount: entries.size, skipped, stamps, tree };
};

/** What a path is on disk now as a recorded entry (mode and blob id), or `undefined` when nothing readable is there. Reads, never writes. */
export const entryOnDisk = async (root: string, relativePath: string): Promise<Entry | undefined> => {
    const abs = path.join(root, relativePath);
    const info = await orUndefined(async () => await lstat(abs, { bigint: true }));

    if (info === undefined) {
        return undefined;
    }

    if (info.isSymbolicLink()) {
        const target = await orUndefined(async () => await readlink(abs, { encoding: "buffer" }));

        return target === undefined ? undefined : { mode: "120000", oid: blobOid(target) };
    }

    if (!info.isFile()) {
        return undefined;
    }

    const bytes = await readRegular(abs, info);

    return bytes === undefined ? undefined : { mode: modeOf(info.mode), oid: blobOid(bytes) };
};
