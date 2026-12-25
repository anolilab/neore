import { createHash } from "node:crypto";
import { lstat, readFile, readlink } from "node:fs/promises";
import path from "node:path";

import { runGitCommand } from "../commit";
import type { CreateResult, Listing } from "../worktree";
import { gitIn, gitlinksOf, need, parentsOf, recordsOf, requireNoLossyFilter } from "./enumerate";
import type { MoveEnvironment } from "./environment";
import type { Observed } from "./files";

/** One step of the check before an undo: short, since the undo runs inside the margin before the call's deadline. */
const STEP_MS = 7000;
const STATUS_FIELDS = 9;

export type Created = Extract<CreateResult, { status: "created" }>;

/** What a call did in the worktree, so an undo can tell it from anything else that is there. */
export class Ledger {
    public readonly removed = new Set<string>();

    /** Every path a copy was begun for, as git prints it: the core makes a file's folders before the file, so a copy that failed can leave them. */
    public readonly tried = new Set<string>();

    /** The file or link each copied path was, as the core read it from the source and wrote it. A copy the core refused is not here: it installs nothing. */
    public readonly written = new Map<string, Observed>();
}

const decoded = (raw: string): string | undefined => {
    try {
        return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.from(raw, "latin1"));
    } catch {
        return undefined;
    }
};

/** Whether this path still is the file or link the call wrote, told without following a link. A file of another size is not read. */
const holdsWhatWasWritten = async (aside: string, text: string, wrote: Observed): Promise<boolean> => {
    const target = path.join(aside, text);
    const found = await lstat(target);
    // eslint-disable-next-line no-bitwise -- permission bits are masked out of the mode
    const mode = found.mode & 0o777;
    const kind = found.isSymbolicLink() ? "link" : "file";

    if ((!found.isFile() && !found.isSymbolicLink()) || kind !== wrote.kind || (kind === "file" && (found.size !== wrote.size || mode !== wrote.mode))) {
        return false;
    }

    const bytes = kind === "link" ? await readlink(target, { encoding: "buffer" }) : await readFile(target);

    return createHash("sha256").update(bytes).digest("hex") === wrote.sha256;
};

/** Whether the folder holds, at this path, only what the call put there. */
const isOurs = async (aside: string, ledger: Ledger, text: string): Promise<boolean> => {
    const wrote = ledger.written.get(text);

    if (wrote !== undefined) {
        return await holdsWhatWasWritten(aside, text, wrote);
    }

    if (!ledger.removed.has(text)) {
        return false;
    }

    // A file the call removed is gone, or a folder took its place (its files are judged by their own names).
    try {
        const found = await lstat(path.join(aside, text));

        return found.isDirectory();
    } catch (error) {
        return ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
    }
};

/** Whether every path where the worktree differs from its commit (changed, untracked or ignored) is the call's. */
const differsOnlyByOurs = async (run: ReturnType<typeof gitIn>, aside: string, ledger: Ledger): Promise<boolean> => {
    // Every file that differs, ignored ones named one by one.
    const status = await run(["status", "--porcelain=v2", "-z", "--untracked-files=all", "--ignored=traditional", "--no-renames", "--ignore-submodules=all"], { bytes: true, timeoutMs: STEP_MS });

    if (status.code !== 0 || status.overflow === true) {
        return false;
    }

    for (const record of status.stdout.split("\0")) {
        if (record === "" || record.startsWith("#")) {
            continue;
        }

        const kind = record[0];
        const parts = record.split(" ");
        // A file that is staged is not the call's: it never stages anything.
        const unstaged = kind === "1" && parts.length >= STATUS_FIELDS && parts[1]?.[0] === ".";
        const raw = kind === "1" ? parts.slice(STATUS_FIELDS - 1).join(" ") : record.slice(2);
        const text = decoded(raw);

        // eslint-disable-next-line no-await-in-loop -- one look per differing path, and the first that is not ours ends the check
        if (text === undefined || raw.endsWith("/") || !(unstaged || kind === "?" || kind === "!") || !(await isOurs(aside, ledger, text))) {
            return false;
        }
    }

    return true;
};

/** Whether `ls-files -v` marks any path skip-worktree (`S`) or assume-unchanged (a lower-case tag): git would not report an edit of it, and the call never sets either. */
const hidesPaths = async (run: ReturnType<typeof gitIn>): Promise<boolean> => {
    const listing = await run(["ls-files", "-v", "-z"], { bytes: true, timeoutMs: STEP_MS });

    if (listing.code !== 0 || listing.overflow === true) {
        return true;
    }

    return listing.stdout.split("\0").some((record) => record !== "" && (record[0] === "S" || (record[0] ?? "") >= "a"));
};

/**
 * Whether everything on disk is accounted for: each file is the worktree's own `.git`, one git tracks or one the call copied, and each folder is on the way
 * to such a file, was made for a copy, or is a submodule's empty one. Git's status alone does not say so: it is silent about a repository made in a tracked
 * folder, a pipe, an empty folder and whatever is in a submodule's folder.
 */
const isAllKnown = async (run: ReturnType<typeof gitIn>, listing: Listing, ledger: Ledger): Promise<boolean> => {
    const step = { bytes: true, timeoutMs: STEP_MS };
    const tracked = recordsOf(await need(run, ["ls-files", "-z"], step));
    const gitlinks = await gitlinksOf(run, step);
    const copied = Array.from(ledger.written.keys(), (text) => Buffer.from(text).toString("latin1"));
    const files = new Set([".git", ...tracked, ...copied]);
    const folders = new Set([...gitlinks, ...[...files, ...ledger.tried].flatMap((raw) => parentsOf(raw))]);

    // Git tracks a submodule as a name too, but what belongs there is a folder: a file or a link in its place is somebody's.
    for (const raw of gitlinks) {
        files.delete(raw);
    }

    for (const raw of listing.files.keys()) {
        if (!files.has(raw)) {
            return false;
        }
    }

    return listing.folders.every((raw) => folders.has(raw));
};

/**
 * Whether the folder of a worktree this call made, already set aside under another name (`worktree.ts#undoCreatedWorktree`), holds nothing but what the
 * call put there: HEAD and the branch are still at the commit it was made at, nothing is staged or hidden from git, everything on disk is accounted for, and
 * every path where it differs from that commit is one the call copied or removed. A path whose copy failed is not the call's (the core installs a file as
 * its last step and answers only then). Anything else is somebody's work. Any step that cannot be answered is a "no".
 */
export const holdsOnlyOurs = async (created: Created, aside: string, listing: Listing, env: MoveEnvironment, ledger: Ledger): Promise<boolean> => {
    const run = gitIn(aside, env.git ?? runGitCommand, undefined);
    const head = await run(["rev-parse", "--verify", "-q", "HEAD^{commit}"], { timeoutMs: STEP_MS });
    const branch = await run(["rev-parse", "--verify", "-q", `refs/heads/${created.branch}`], { timeoutMs: STEP_MS });
    const attached = await run(["symbolic-ref", "-q", "HEAD"], { timeoutMs: STEP_MS });

    if (head.code !== 0 || branch.code !== 0 || attached.code !== 0 || head.stdout.trim() !== created.base || branch.stdout.trim() !== created.base || attached.stdout.trim() !== `refs/heads/${created.branch}`) {
        return false;
    }

    // Before any `status`: a clean filter runs on every tracked file it reads and can make a changed one read as unchanged, as in a plan. A refusal is a "no".
    try {
        await requireNoLossyFilter(run);
    } catch {
        return false;
    }

    return !(await hidesPaths(run)) && (await isAllKnown(run, listing, ledger)) && (await differsOnlyByOurs(run, aside, ledger));
};
