import { constants } from "node:fs";
import { access, lstat, readdir, readlink } from "node:fs/promises";
import path from "node:path";

import type { Git, GitResult } from "../commit";
import { CANCELLED, isolatedGitEnvironment, NOT_A_REPOSITORY, requireRepo, SAFE_FLAGS, SETTINGS_REFUSED, TIMED_OUT } from "../commit";
import { HOOKS_OFF, IN_PROGRESS, quietEnvironment } from "../worktree";
import type { MoveChange, MoveWhy } from "./types";
import { MOVE_LIMITS, MoveRefused } from "./types";

const STEP_TIMEOUT_MS = 90_000;
/** The most output of one listing; a longer one is a failed step, never an empty list. */
const OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_PATH_BYTES = 1024;
const ZERO_MODE = "000000";
const GITLINK = "160000";
const STATUS_FIELDS = 9;
const NAME_SEPARATORS = /[\0\\:]/u;
const PERMISSION_BITS = 0o777;
/** The ignored names a plan keeps in memory: the rest are counted exactly and named nowhere. */
const IGNORED_KEPT = 1000;
/** The longest link target the writer takes (`MAX_LINK_TARGET` in `fs/writer.rs`). */
const LINK_TARGET_MAX_BYTES = 4096;
const NONE = "";
const NEWLINE_END = /\n$/u;

/** What a step may ask beyond its arguments: its output as bytes, the error output, text for git's input, a stop that ends or waits for all of git (`GitOptions.ownGroup`, `stopsWhole`), a shorter time. */
interface MoveGitOptions {
    bytes?: boolean;
    input?: string;
    ownGroup?: boolean;
    stderr?: boolean;
    stopsWhole?: boolean;
    timeoutMs?: number;
}

/** A git step in the folder, with the safe flags and environment of every other step of this app, and the output as bytes when asked. */
export type MoveGit = (args: ReadonlyArray<string>, options?: MoveGitOptions) => Promise<GitResult>;

export const gitIn = (folder: string, git: Git, signal: AbortSignal | undefined, variables: NodeJS.ProcessEnv = {}): MoveGit => {
    const quiet = quietEnvironment(git, folder, { ...isolatedGitEnvironment(process.env, process.platform), ...variables }, signal);

    return async (args, options = {}) => {
        if (signal?.aborted === true) {
            throw new MoveRefused("deadline");
        }

        try {
            // Hooks are off for every step (`HOOKS_OFF`), and a read takes no lock that could race the agent's own git.
            return await git([...SAFE_FLAGS, ...HOOKS_OFF, "--no-optional-locks", ...args], {
                bytes: options.bytes === true,
                cwd: folder,
                env: await quiet(),
                ...(options.input !== undefined && { input: options.input }),
                maxOutputBytes: OUTPUT_BYTES,
                ...(options.ownGroup === true && { ownGroup: true }),
                signal,
                ...(options.stderr === true && { stderr: true }),
                ...(options.stopsWhole === true && { stopsWhole: true }),
                timeoutMs: options.timeoutMs ?? STEP_TIMEOUT_MS,
            });
        } catch (error) {
            const message = error instanceof Error ? error.message : "";

            throw new MoveRefused(message === TIMED_OUT || message === CANCELLED ? "deadline" : "git_failed");
        }
    };
};

const BYTES: MoveGitOptions = { bytes: true };

/** A step that must succeed: a listing cut short by the output limit is a move of too many changes, and never reads as "nothing". */
export const need = async (run: MoveGit, args: ReadonlyArray<string>, options: MoveGitOptions = BYTES): Promise<string> => {
    const result = await run(args, options);

    if (result.overflow === true) {
        throw new MoveRefused("too_many_changes");
    }

    if (result.code !== 0) {
        throw new MoveRefused("git_failed");
    }

    return result.stdout;
};

/** What a name is on disk, read without following a link at any component. */
export type Seen = { kind: "missing" } | { ctimeNs: bigint; ino: bigint; kind: "dir" | "file" | "link" | "other"; links: number; mode: number; mtimeNs: bigint; size: number };

const MISSING_CODES = new Set(["ENOENT", "ENOTDIR"]);

const kindOf = (found: { isDirectory: () => boolean; isFile: () => boolean; isSymbolicLink: () => boolean }): "dir" | "file" | "link" | "other" => {
    if (found.isSymbolicLink()) {
        return "link";
    }

    if (found.isFile()) {
        return "file";
    }

    return found.isDirectory() ? "dir" : "other";
};

/**
 * What `raw` (a path as git printed it, one character per byte) is under `folder`. A folder on the way that is a link or a file means the name
 * is not there: git says the same of a folder that was replaced by a link. Only metadata is read; nothing is opened.
 */
const seenAt = async (folder: string, raw: string): Promise<Seen> => {
    const segments = raw.split("/");
    let current = Buffer.from(folder);

    for (const [index, segment] of segments.entries()) {
        current = Buffer.concat([current, Buffer.from(path.sep), Buffer.from(segment, "latin1")]);

        try {
            // eslint-disable-next-line no-await-in-loop -- each folder is looked at before the one below it
            const found = await lstat(current, { bigint: true });

            if (index === segments.length - 1) {
                // eslint-disable-next-line no-bitwise -- permission bits are masked out of the mode
                return { ctimeNs: found.ctimeNs, ino: found.ino, kind: kindOf(found), links: Number(found.nlink), mode: Number(found.mode) & PERMISSION_BITS, mtimeNs: found.mtimeNs, size: Number(found.size) };
            }

            if (!found.isDirectory()) {
                return { kind: "missing" };
            }
        } catch (error) {
            if (MISSING_CODES.has((error as NodeJS.ErrnoException).code ?? "")) {
                return { kind: "missing" };
            }

            throw new MoveRefused("failed");
        }
    }

    return { kind: "missing" };
};

/** What a plan saw of a source: the core's `SourceLook`, the numbers that do not fit a JavaScript number as decimal text. */
export interface SourceLook {
    ino: string;
    mode: number;
    mtimeNs: string;
    size: number;
}

/** One file of the folder that a move deals with. */
export interface MoveEntry {
    change: MoveChange;
    fate: "copied" | "stays";
    /** Listed as ignored: counted and named, never part of the token (a log that keeps growing must not refuse the move). */
    ignored?: true;
    kind: "file" | "link" | "none";
    /** For a fingerprint, of a copied file only: what the name was on disk, as text. */
    look: string;
    /** The path as git printed it (one character per byte): what the fingerprint sorts by. */
    raw: string;
    /** For a deleted name that differs from a new one only in case, on a disk that does not tell the two apart: the new one, which the old name still leads to. */
    renamedTo?: string;
    size: number;
    /** For a copied file or link: what the core must find at the source when it opens it (`SourceLook` in `fs/writer.rs`), or the copy is refused as changed. */
    source?: SourceLook;
    /** The path as text; only for a file that is named (a row). */
    text?: string;
    why?: MoveWhy;
}

/** Orders entries by their raw names, byte for byte (the names are one character per byte). */
export const byRaw = (first: Pick<MoveEntry, "raw">, second: Pick<MoveEntry, "raw">): number => {
    if (first.raw === second.raw) {
        return 0;
    }

    return first.raw < second.raw ? -1 : 1;
};

export interface Enumeration {
    entries: MoveEntry[];
    head: string;
    /** Ignored names beyond the first thousand: counted in the totals and named nowhere. */
    omitted: number;
}

/** How much one listing may carry: over any of them it is refused whole. */
interface EnumerateLimits {
    fileBytes: number;
    files: number;
    totalBytes: number;
}

interface EnumerateOptions {
    folder: string;
    isSecret: (relativePath: string) => boolean;
    /** A move's own ({@link MOVE_LIMITS}) unless the caller names others. */
    limits?: EnumerateLimits;
    run: MoveGit;
}

/** A UTF-8 name the writer takes: no NUL, backslash or `:`, no empty or dot segment, and no `.git`, at most 1,024 bytes. */
const nameOf = (raw: string): string | undefined => {
    const bytes = Buffer.from(raw, "latin1");

    if (bytes.length === 0 || bytes.length > MAX_PATH_BYTES) {
        return undefined;
    }

    let text: string;

    try {
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
        return undefined;
    }

    // A `.git` segment can never be signed or written (the core refuses it in either), so a name that holds one is not named.
    const unfit = (segment: string): boolean => segment === "" || segment === "." || segment === ".." || segment.toLowerCase() === ".git";

    return NAME_SEPARATORS.test(text) || text.split("/").some((segment) => unfit(segment)) ? undefined : text;
};

const lookOf = (seen: Seen): string => {
    if (seen.kind === "missing") {
        return "missing";
    }

    return [seen.kind, seen.mode, seen.size, seen.mtimeNs, seen.ctimeNs, seen.ino].join("|");
};

export const recordsOf = (listing: string): string[] => listing.split("\0").filter((record) => record !== "");

/** The folders on the way to a name, the topmost first. */
export const parentsOf = (raw: string): string[] => {
    const parts = raw.split("/").slice(0, -1);

    return parts.map((_part, index) => parts.slice(0, index + 1).join("/"));
};

interface TrackedRecord {
    inHead: boolean;
    inIndex: boolean;
    raw: string;
}

/**
 * The records of `status`: tracked ones that changed, untracked ones, and the unmerged state, which no move deals with. A `#` record (the stash
 * count, which `status.showStash` adds on a git that has it) is not a file. What git said on its error output is a refusal: an untracked folder it
 * could not read comes with a warning and exit 0, and its files would be missing from the list without a word.
 */
const statusListing = async (run: MoveGit): Promise<string> => {
    const result = await run(["status", "--porcelain=v2", "-z", "--untracked-files=all", "--no-renames", "--ignore-submodules=all"], { bytes: true, stderr: true });

    if (result.overflow === true) {
        throw new MoveRefused("too_many_changes");
    }

    if (result.code !== 0) {
        throw new MoveRefused("git_failed");
    }

    if ((result.stderr ?? "").trim() !== "") {
        throw new MoveRefused("unsafe_state");
    }

    return result.stdout;
};

/** A changed tracked file's record (`1 XY sub mH mI mW hH hI path`); a path may hold spaces: everything after the eighth space is the name. */
const trackedOf = (record: string): TrackedRecord => {
    const parts = record.split(" ");

    if (parts.length < STATUS_FIELDS) {
        throw new MoveRefused("git_failed");
    }

    return { inHead: parts[3] !== ZERO_MODE, inIndex: parts[4] !== ZERO_MODE, raw: parts.slice(STATUS_FIELDS - 1).join(" ") };
};

/** Puts one record of `status` where it belongs. */
const sortRecord = (record: string, found: { tracked: TrackedRecord[]; untracked: string[] }): void => {
    switch (record[0]) {
        case "1": {
            found.tracked.push(trackedOf(record));

            break;
        }

        // Ignored ones are not asked for here; a stash count (`#`, from `status.showStash`) is not a file.
        case "!":
        case "#": {
            break;
        }
        case "?": {
            found.untracked.push(record.slice(2));

            break;
        }

        // Unmerged: not a state a move reads. (A rename is `2`, which `--no-renames` rules out.)
        case "u": {
            throw new MoveRefused("unsafe_state");
        }

        default: {
            throw new MoveRefused("git_failed");
        }
    }
};

const statusRecords = async (run: MoveGit): Promise<{ tracked: TrackedRecord[]; untracked: string[] }> => {
    const listing = recordsOf(await statusListing(run));
    const found: { tracked: TrackedRecord[]; untracked: string[] } = { tracked: [], untracked: [] };

    for (const record of listing) {
        sortRecord(record, found);
    }

    return found;
};

/** The first names of the paths git lists as ignored (collapsed to a folder where it holds nothing else), and how many there are. Nothing else is held. */
const ignoredFrom = (listing: string, keep: number): { kept: string[]; total: number } => {
    const kept: string[] = [];
    let total = 0;
    let start = 0;

    while (start < listing.length) {
        const found = listing.indexOf("\0", start);
        const end = found === -1 ? listing.length : found;

        if (listing.startsWith("! ", start)) {
            total += 1;

            if (kept.length < keep) {
                kept.push(listing.slice(start + 2, end));
            }
        }

        start = end + 1;
    }

    return { kept, total };
};

/** The gitlink entries of the index (mode 160000): `<mode> <object> <stage>\t<path>`. */
export const gitlinksOf = async (run: MoveGit, options?: MoveGitOptions): Promise<string[]> =>
    recordsOf(await need(run, ["ls-files", "-s", "-z"], options))
        .filter((record) => record.startsWith(`${GITLINK} `) && record.includes("\t"))
        .map((record) => record.slice(record.indexOf("\t") + 1));

/** The gitlinks whose folder holds anything: a submodule's own files, branch and commits are not this repository's to carry. No git runs inside one. */
const submodulePaths = async (run: MoveGit, folder: string): Promise<string[]> => {
    const gitlinks = await gitlinksOf(run);
    const found: string[] = [];

    for (const raw of gitlinks) {
        // eslint-disable-next-line no-await-in-loop -- one look per submodule
        if (await hasEntries(folder, raw)) {
            found.push(raw);
        }
    }

    return found;
};

/** Whether the name is a folder (not a link) with something in it: an empty one is a submodule that was never set up, and there is nothing to carry. */
const hasEntries = async (folder: string, raw: string): Promise<boolean> => {
    const seen = await seenAt(folder, raw);

    if (seen.kind !== "dir") {
        return false;
    }

    try {
        const names = await readdir(Buffer.concat([Buffer.from(folder), Buffer.from(path.sep), Buffer.from(raw, "latin1")]));

        return names.length > 0;
    } catch {
        // A folder that cannot be listed is not shown to be empty.
        return true;
    }
};

interface HiddenPath {
    raw: string;
    sparse: boolean;
}

/** The paths `git ls-files -v` marks skip-worktree (`S`) or assume-unchanged (a lower-case tag): git does not report their edits. */
const hiddenPaths = async (run: MoveGit): Promise<HiddenPath[]> => {
    const listing = await need(run, ["ls-files", "-v", "-z"]);

    return recordsOf(listing).flatMap((record): HiddenPath[] => {
        const tag = record[0] ?? "";

        if (tag === "S") {
            return [{ raw: record.slice(2), sparse: true }];
        }

        return tag >= "a" && tag <= "z" ? [{ raw: record.slice(2), sparse: false }] : [];
    });
};

/** What stays in the folder, and why. Only its name, its change and its reason are the move's to compare: how the file looks is of no interest while it stays. */
const stays = (raw: string, change: MoveChange, why: MoveWhy): MoveEntry => {
    const text = nameOf(raw);

    return { change, fate: "stays", kind: "none", look: NONE, raw, size: 0, ...(text !== undefined && { text }), why };
};

/** What becomes of a file that a listing names: copied, or kept in the folder with its reason. `undefined` for a name that is nowhere and never was in the last commit. */
const classify = (raw: string, inHead: boolean, seen: Seen, { isSecret, limits = MOVE_LIMITS }: EnumerateOptions): MoveEntry | undefined => {
    // Staged and then deleted: it is nowhere, and it was never in the last commit either.
    if (!inHead && seen.kind === "missing") {
        return undefined;
    }

    // A tracked name that is now a folder (a file replaced by one) is a file that is gone: git lists it as deleted and the folder's files as new.
    const gone = seen.kind === "missing" || (seen.kind === "dir" && inHead);
    let change: MoveChange = inHead ? "changed" : "new";

    if (gone) {
        change = "deleted";
    }

    const text = nameOf(raw);

    if (text === undefined) {
        // A name that is not UTF-8, or one the writer would not take, cannot be named in a signed list or written: it stays, and is counted.
        return stays(raw, change, "not_a_file");
    }

    if (isSecret(text)) {
        return stays(raw, change, "secret");
    }

    if (gone) {
        return { change, fate: "copied", kind: "none", look: lookOf(seen), raw, size: 0, text };
    }

    if (seen.kind === "dir" || seen.kind === "other") {
        return stays(raw, change, "not_a_file");
    }

    if (seen.kind === "file" && seen.links > 1) {
        return stays(raw, change, "hard_linked");
    }

    if (seen.kind === "file" && seen.size > limits.fileBytes) {
        throw new MoveRefused("too_many_changes");
    }

    const source = { ino: seen.ino.toString(), mode: seen.mode, mtimeNs: seen.mtimeNs.toString(), size: seen.size };

    return { change, fate: "copied", kind: seen.kind === "link" ? "link" : "file", look: lookOf(seen), raw, size: seen.size, source, text };
};

/**
 * Whether the copy of this file or link is sure to work: a link's target is text the writer takes (UTF-8, at most 4,096 bytes), and a file can be read by
 * this account. Only metadata and the link text are read; a file is not opened.
 */
const carriable = async (folder: string, raw: string, kind: "file" | "link"): Promise<boolean> => {
    const target = Buffer.concat([Buffer.from(folder), Buffer.from(path.sep), Buffer.from(raw, "latin1")]);

    try {
        if (kind === "file") {
            await access(target, constants.R_OK);

            return true;
        }

        const text = await readlink(target, { encoding: "buffer" });

        // Decoding is the check: a target that is not UTF-8 throws.
        new TextDecoder("utf-8", { fatal: true }).decode(text);

        return text.length > 0 && text.length <= LINK_TARGET_MAX_BYTES && !text.includes(0);
    } catch {
        return false;
    }
};

const secretOr = (raw: string, otherwise: MoveWhy, isSecret: (relativePath: string) => boolean): MoveWhy => {
    const text = nameOf(raw);

    return text !== undefined && isSecret(text) ? "secret" : otherwise;
};

const foldedCase = (raw: string): string => Buffer.from(raw, "latin1").toString("utf8").normalize("NFC").toLowerCase();

/**
 * The names a rename that changed only their case left behind, each with the new one. On a disk that ignores case the old name still finds the file, so by
 * its looks it is there: it is the index that no longer has it, and the new name is the very same file.
 */
const renamedCases = async (folder: string, { tracked, untracked }: { tracked: TrackedRecord[]; untracked: string[] }): Promise<Map<string, string>> => {
    const found = new Map<string, string>();
    const left = tracked.filter((record) => record.inHead && !record.inIndex && !untracked.includes(record.raw));

    if (left.length === 0) {
        return found;
    }

    const added = new Map([...tracked.filter((record) => !record.inHead).map(({ raw }) => raw), ...untracked].map((raw) => [foldedCase(raw), raw]));

    for (const { raw } of left) {
        const twin = added.get(foldedCase(raw));

        if (twin !== undefined) {
            // eslint-disable-next-line no-await-in-loop -- two looks for a name that was renamed so
            const [before, after] = [await seenAt(folder, raw), await seenAt(folder, twin)];

            if (before.kind !== "missing" && after.kind !== "missing" && before.ino === after.ino) {
                found.set(raw, twin);
            }
        }
    }

    return found;
};

/** The files `status` lists: tracked ones that changed, and untracked ones, a repository of its own among them. */
const statusEntries = async (options: EnumerateOptions, records: { tracked: TrackedRecord[]; untracked: string[] }): Promise<MoveEntry[]> => {
    const { folder, isSecret } = options;
    const entries: MoveEntry[] = [];
    // A copy that is sure to fail is named here, as a file that stays, and never found out half way through the copies.
    const settled = async (entry: MoveEntry | undefined): Promise<MoveEntry | undefined> => {
        if (entry?.fate !== "copied" || entry.kind === "none" || (await carriable(folder, entry.raw, entry.kind))) {
            return entry;
        }

        return stays(entry.raw, entry.change, "not_a_file");
    };

    const renamed = await renamedCases(folder, records);

    for (const record of records.tracked) {
        const renamedTo = renamed.get(record.raw);
        // eslint-disable-next-line no-await-in-loop -- bounded by `MOVE_LIMITS.files`, and each look is one lstat per folder level
        const seen: Seen = renamedTo === undefined ? await seenAt(folder, record.raw) : { kind: "missing" };
        // eslint-disable-next-line no-await-in-loop -- as above
        const entry = await settled(classify(record.raw, record.inHead, seen, options));

        if (entry !== undefined) {
            entries.push({ ...entry, ...(renamedTo !== undefined && { renamedTo }) });
        }
    }

    for (const raw of records.untracked) {
        // A repository inside the folder: its own history is not this one's, so it is not carried.
        if (raw.endsWith("/")) {
            const inner = raw.slice(0, -1);

            entries.push(stays(inner, "new", secretOr(inner, "nested_repository", isSecret)));

            continue;
        }

        // eslint-disable-next-line no-await-in-loop -- bounded by `MOVE_LIMITS.files`
        const entry = await settled(classify(raw, false, await seenAt(folder, raw), options));

        if (entry !== undefined) {
            entries.push(entry);
        }
    }

    return entries;
};

/** Submodules with anything in their folder, and files git is told not to report: both stay, named, and nothing is opened or run inside them. */
const hiddenEntries = async (options: EnumerateOptions): Promise<MoveEntry[]> => {
    const { folder, isSecret, limits = MOVE_LIMITS, run } = options;
    const entries: MoveEntry[] = Array.from(await submodulePaths(run, folder), (raw) => stays(raw, "changed", secretOr(raw, "submodule", isSecret)));

    const hidden = await hiddenPaths(run);

    if (hidden.length > limits.files) {
        throw new MoveRefused("too_many_changes");
    }

    for (const { raw, sparse } of hidden) {
        // eslint-disable-next-line no-await-in-loop -- one lstat per hidden path, bounded above
        const seen = await seenAt(folder, raw);
        const missing = seen.kind === "missing";

        // A skip-worktree path that is not there is a hole of a sparse checkout: nothing is hidden in it. Every other hidden path is listed, edited or not.
        if (!(sparse && missing)) {
            entries.push(stays(raw, missing ? "deleted" : "changed", secretOr(raw, "hidden", isSecret)));
        }
    }

    return entries;
};

/** The ignored entries, the first thousand of them (names only: nothing is looked at on disk, and none of it is in the token), and how many there are beyond. */
const ignoredEntries = async (options: EnumerateOptions): Promise<{ entries: MoveEntry[]; omitted: number }> => {
    const listing = await need(options.run, ["status", "--porcelain=v2", "-z", "--ignored=matching", "--untracked-files=normal", "--ignore-submodules=all", "--no-renames"]);
    const { kept, total } = ignoredFrom(listing, IGNORED_KEPT);
    const entries = kept.map((found): MoveEntry => {
        const raw = found.endsWith("/") ? found.slice(0, -1) : found;

        return { ...stays(raw, "new", secretOr(raw, "ignored", options.isSecret)), ignored: true };
    });

    return { entries, omitted: total - kept.length };
};

/**
 * A copied file or link under whose name something stays (a tracked credential below a folder that is now a file): the worktree holds that folder, so the
 * copy would fail. The move is refused in the plan, not found out in the copy.
 */
const requireNoFileOverStay = (entries: ReadonlyArray<MoveEntry>): void => {
    const files = new Set(entries.filter((entry) => entry.fate === "copied" && entry.kind !== "none").map((entry) => entry.raw));

    if (files.size === 0) {
        return;
    }

    for (const entry of entries) {
        const parts = entry.raw.split("/");

        if (entry.fate === "stays" && parts.slice(0, -1).some((_part, index) => files.has(parts.slice(0, index + 1).join("/")))) {
            throw new MoveRefused("unsafe_state");
        }
    }
};

const entriesOf = async (options: EnumerateOptions): Promise<{ entries: MoveEntry[]; omitted: number }> => {
    const records = await statusRecords(options.run);

    if (records.tracked.length + records.untracked.length > (options.limits ?? MOVE_LIMITS).files) {
        throw new MoveRefused("too_many_changes");
    }

    const ignored = await ignoredEntries(options);
    const hidden = await hiddenEntries(options);
    const isHidden = new Set(hidden.map((entry) => entry.raw));
    // A hidden path can be staged too, and stays all the same: it is taken out before anything judges it as a file to copy.
    const shown = { tracked: records.tracked.filter((record) => !isHidden.has(record.raw)), untracked: records.untracked };
    const listed = [...hidden, ...(await statusEntries(options, shown)), ...ignored.entries];
    const named = new Set<string>();

    const entries = listed.filter((entry) => {
        if (named.has(entry.raw)) {
            return false;
        }

        named.add(entry.raw);

        return true;
    });

    requireNoFileOverStay(entries);

    return { entries, omitted: ignored.omitted };
};

/**
 * Everything in the folder a move has to say about: the files that change between the last commit and the folder's disk (tracked, staged or
 * not, and untracked), what stays and why. Only metadata and git's listings are read, in bytes, so a name is never changed on the way.
 */
export const enumerateFolder = async (options: EnumerateOptions): Promise<Enumeration> => {
    const { limits = MOVE_LIMITS } = options;
    const found = await options.run(["rev-parse", "--verify", "-q", "HEAD^{commit}"]);

    // `--verify -q` says "no such commit" with exit 1 and nothing else; any other failure is git refusing, not an empty repository.
    if (found.code > 1) {
        throw new MoveRefused("git_failed");
    }

    const head = found.stdout.trim();

    if (head === "" || found.code !== 0) {
        throw new MoveRefused("not_a_repository");
    }

    const { entries, omitted } = await entriesOf(options);
    const copied = entries.filter((entry) => entry.fate === "copied");
    const bytes = copied.reduce((sum, entry) => sum + entry.size, 0);

    if (copied.length > limits.files || bytes > limits.totalBytes) {
        throw new MoveRefused("too_many_changes");
    }

    return { entries, head, omitted };
};

/**
 * Filters other than git-lfs's that the person's own git config defines (the repository's own are refused by `requireRepo`). A clean filter can make a
 * file that changed read as unchanged, and then no list shows it: when one is defined and a tracked path names it, the move is refused. A configuration
 * that defines none costs one git step; with one, the tracked paths go through `check-attr` once.
 */
export const requireNoLossyFilter = async (run: MoveGit): Promise<void> => {
    const configured = await run(["config", "-z", "--get-regexp", String.raw`^filter\..*\.(clean|process)$`], { bytes: true });

    // Exit 1 is "no such key".
    if (configured.code === 1) {
        return;
    }

    if (configured.code !== 0) {
        throw new MoveRefused("git_failed");
    }

    const drivers = new Set(
        recordsOf(configured.stdout).flatMap((record) => {
            const key = record.split("\n", 1)[0] ?? "";
            const name = key.slice("filter.".length, key.lastIndexOf("."));

            return name === "lfs" ? [] : [name];
        }),
    );

    if (drivers.size === 0) {
        return;
    }

    const tracked = await need(run, ["ls-files", "-z"]);

    if (tracked === "") {
        return;
    }

    // `<path> NUL filter NUL <value> NUL` for each path.
    const attributes = await need(run, ["check-attr", "--stdin", "-z", "filter"], { bytes: true, input: tracked });
    const answers = attributes.split("\0");

    for (let index = 2; index < answers.length; index += 3) {
        if (drivers.has(answers[index] ?? "")) {
            throw new MoveRefused("unsafe_state");
        }
    }
};

const refusalOfRepo = (error: unknown): MoveRefused => {
    if (error instanceof MoveRefused) {
        return error;
    }

    const message = error instanceof Error ? error.message : "";

    if (message === SETTINGS_REFUSED) {
        return new MoveRefused("unsafe_state");
    }

    return new MoveRefused(message === NOT_A_REPOSITORY ? "not_a_repository" : "git_failed");
};

const exists = async (target: string): Promise<boolean> => {
    try {
        await lstat(target);

        return true;
    } catch {
        return false;
    }
};

/**
 * The repository must be the folder's own plain one (or, with `parent`, a linked worktree of that folder), in no half-finished state: a merge, a rebase, a
 * pick, a revert, a bisect or a sparse checkout.
 */
export const requireMovableRepo = async (run: MoveGit, folder: string, parent?: string): Promise<void> => {
    try {
        await requireRepo(async (args) => await run(args), folder, parent);
    } catch (error) {
        throw refusalOfRepo(error);
    }

    // A linked worktree keeps its own state in the git directory `requireRepo` just tied to it.
    const linked = parent === undefined ? undefined : await need(run, ["rev-parse", "--absolute-git-dir"], {});
    const gitDirectory = linked === undefined ? path.join(folder, ".git") : linked.replace(NEWLINE_END, "");
    const states = await Promise.all([...IN_PROGRESS, path.join("info", "sparse-checkout")].map(async (name) => await exists(path.join(gitDirectory, name))));

    if (states.includes(true)) {
        throw new MoveRefused("unsafe_state");
    }
};
