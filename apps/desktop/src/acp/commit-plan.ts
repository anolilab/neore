/**
 * What the computer keeps between the plan of several commits and each commit of it: how the repository stood when the person was shown the files.
 * A commit of the plan is made only while everything not yet committed still stands so: the same branch and tip, the same `git status` of the whole
 * tree (a file that appeared or went), and the same bytes and index entry of each of the plan's files (a file that changed). Kept in memory only,
 * under a random token: an app that restarted has none, and the person reads the changes again.
 */
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readlink } from "node:fs/promises";
import path from "node:path";

import type { Changes } from "./commit-index";
import { indexEntries } from "./commit-index";
import { STAGE_FAILED, TREE_CHANGED } from "./commit-phrases";
import type { Run } from "./commit-run";

export interface StatusEntry {
    /** Whether the index holds a change to the file that the working copy has changed again: `add` would replace the staged version. */
    isPartlyStaged: boolean;
    /** Whether the working copy differs from the index (`Y` is not blank). */
    isUnstaged: boolean;
    name: string;
    /** The path a rename or copy came from. */
    source?: string;
    /** The two status letters, as git prints them. */
    xy: string;
}

/** The entries of `git status --porcelain=v1 -z`: `XY path`, and after a rename or copy the path it came from. */
export const statusEntries = (output: string): StatusEntry[] => {
    const fields = output.split("\0").filter((field) => field !== "");
    const entries: StatusEntry[] = [];

    for (let index = 0; index < fields.length; index += 1) {
        const field = fields[index] ?? "";
        // Either column: a file added with `git add -N` is paired with a deletion in the working copy (` R`), whose old path follows too.
        const isMove = field[0] === "R" || field[0] === "C" || field[1] === "R" || field[1] === "C";
        const source = isMove ? fields[index + 1] : undefined;

        entries.push({
            isPartlyStaged: field[0] !== " " && field[0] !== "?" && field[1] !== " ",
            isUnstaged: field[1] !== " ",
            name: field.slice(3),
            xy: field.slice(0, 2),
            ...(source !== undefined && { source }),
        });
        index += isMove ? 1 : 0;
    }

    return entries;
};

/**
 * One state for each path of a plan, by index: "" for a file with nothing to commit, `A` added, `M` changed, `D` deleted, `P` staged in part (no
 * commit takes it), `R<index>` renamed from the path at that index. No path is in the answer.
 */
export const statesOf = (paths: ReadonlyArray<string>, entries: ReadonlyArray<StatusEntry>): string[] => {
    const states = paths.map(() => "");

    for (const { isPartlyStaged, name, source, xy } of entries) {
        const at = paths.indexOf(name);

        if (at === -1) {
            continue;
        }

        if (isPartlyStaged) {
            states[at] = "P";
        } else if (source !== undefined) {
            states[at] = `R${paths.indexOf(source)}`;
        } else if (xy === "??" || xy.includes("A")) {
            // Either column: `git add -N` leaves the new file as ` A`.
            states[at] = "A";
        } else {
            states[at] = xy.includes("D") ? "D" : "M";
        }
    }

    return states;
};

/** The whole tree's changes by name, to tell whether one appeared, went or changed its kind. */
export const treeOf = (entries: ReadonlyArray<StatusEntry>): Map<string, string> => new Map(entries.map(({ name, source, xy }) => [name, `${xy}\0${source ?? ""}`]));

/**
 * What one file holds now: its kind, its mode bit and a hash of its bytes or of where a link points. Only a regular file is opened. A path under
 * what is now a file is as gone as a missing one. Any other failure is thrown as it is, with the computer's path in it: the caller words it.
 */
export const printOf = async (folder: string, name: string): Promise<string> => {
    const target = path.join(folder, name);

    try {
        const found = await lstat(target);

        if (found.isSymbolicLink()) {
            return `link ${await readlink(target)}`;
        }

        if (!found.isFile()) {
            return "other";
        }

        const hash = createHash("sha256");

        for await (const chunk of createReadStream(target)) {
            hash.update(chunk as Buffer);
        }

        // eslint-disable-next-line no-bitwise -- the executable bit, which git commits
        return `file ${found.mode & 0o111 ? "x" : "-"} ${hash.digest("hex")}`;
    } catch (error) {
        if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) {
            return "gone";
        }

        throw error;
    }
};

export interface HeldPlan {
    branch: string;
    /** The folder the plan was read in: the approved one, or the thread's worktree. */
    folder: string;
    /** The tip the next commit goes on. */
    head: string;
    /** The changed files of the plan that no commit has taken yet. */
    paths: string[];
    /** Each of {@link HeldPlan.paths}: its bytes ({@link printOf}). */
    prints: Map<string, string>;
    /** Set once a commit of this plan was pushed: `head` is then on the remote, even where no tracking ref says so. */
    pushed: boolean;
    /** The address the person's commits are pushed to. */
    remote: string;
    /** The index entry (`mode object stage`) of each of {@link HeldPlan.paths} that had one. */
    staged: Map<string, string>;
    tree: Map<string, string>;
}

/** How long a plan is kept, and how many at once: the person reads and edits the proposal meanwhile. */
const PLAN_TTL_MS = 60 * 60_000;
const PLANS_MAX = 16;

const held = new Map<string, { plan: HeldPlan; until: number }>();

/** Keeps a plan under `token`, or under a new one, and returns it. The oldest goes when there are too many. */
export const holdPlan = (plan: HeldPlan, now: number, token: string = randomBytes(16).toString("hex")): string => {
    held.set(token, { plan, until: now + PLAN_TTL_MS });

    // A map keeps the order its keys were put in, so the first are the oldest.
    for (const key of held.keys()) {
        if (held.size <= PLANS_MAX) {
            break;
        }

        held.delete(key);
    }

    return token;
};

/** Takes a plan out: a commit that does not succeed ends it, and one that does puts the rest back. */
export const takePlan = (token: string, now: number): HeldPlan | undefined => {
    const found = held.get(token);

    held.delete(token);

    return found !== undefined && found.until > now ? found.plan : undefined;
};

/** The most read from the listing of every change in the folder, untracked files included: a build folder nobody ignored lists thousands. */
const TREE_LISTING_BYTES = 32 * 1024 * 1024;

/** What one file holds now ({@link printOf}), or the fixed phrase: the system's words name it by its path on this computer, and a refusal is stored. */
const bytesOf = async (folder: string, name: string): Promise<string> => {
    try {
        return await printOf(folder, name);
    } catch (error) {
        throw new Error(STAGE_FAILED, { cause: error });
    }
};

/**
 * Refuses unless what is about to be committed under a plan is what the person was shown: asked after `add`, so a file saved since the plan was
 * last compared is either still as shown or ends the series. A file `add` did not touch must have the index entry the plan found, and one it did
 * has none only when it is gone: a commit of the plan removes every name without one.
 */
export const requireShown = async (
    folder: string,
    plan: HeldPlan,
    changes: Changes,
    entries: ReadonlyMap<string, string>,
): Promise<void> => {
    for (const name of changes.all) {
        // eslint-disable-next-line no-await-in-loop -- one file at a time
        const print = await bytesOf(folder, name);
        const isStagedAsShown = changes.toAdd.includes(name) ? print === "gone" || entries.has(name) : entries.get(name) === plan.staged.get(name);

        if (!isStagedAsShown || print !== plan.prints.get(name)) {
            throw new Error(TREE_CHANGED);
        }
    }
};

/** Every change git sees in the whole tree, or in what it tracks of it (`untracked: "no"`), which a large new folder does not make longer. */
export const readTree = async (run: Run, untracked: "all" | "no" = "all") => {
    const status = await run(["status", "--porcelain=v1", "-z", `--untracked-files=${untracked}`, "--ignore-submodules=all"], { maxOutputBytes: TREE_LISTING_BYTES });

    // A failed read is not "nothing changed".
    if (status.code !== 0) {
        throw new Error(STAGE_FAILED);
    }

    return statusEntries(status.stdout);
};

/** The bytes and the index entry of each of these files. */
export const printsOf = async (run: Run, folder: string, paths: ReadonlyArray<string>): Promise<Pick<HeldPlan, "prints" | "staged">> => {
    const staged = await indexEntries(async (args) => await run(args), paths);
    const prints = new Map<string, string>();

    for (const name of paths) {
        // eslint-disable-next-line no-await-in-loop -- one file at a time, so a large set does not open them all at once
        prints.set(name, await bytesOf(folder, name));
    }

    return { prints, staged };
};

const isSameMap = (one: ReadonlyMap<string, string>, other: ReadonlyMap<string, string>): boolean =>
    one.size === other.size && [...one].every(([key, value]) => other.get(key) === value);

/** Refuses a commit of a plan unless it takes only the plan's files and everything not yet committed stands as the plan found it. */
export const requirePlanned = async (
    session: { folder: string; run: Run },
    plan: HeldPlan,
    asked: { branch: string; head: string; paths: ReadonlyArray<string>; remote: string },
): Promise<void> => {
    const now = await printsOf(session.run, session.folder, plan.paths);

    if (
        plan.folder !== session.folder ||
        plan.remote !== asked.remote ||
        plan.branch !== asked.branch ||
        plan.head !== asked.head ||
        asked.paths.some((name) => !plan.paths.includes(name)) ||
        !isSameMap(plan.tree, treeOf(await readTree(session.run))) ||
        !isSameMap(plan.prints, now.prints) ||
        !isSameMap(plan.staged, now.staged)
    ) {
        throw new Error(TREE_CHANGED);
    }
};

/** The plan with what a commit took gone from it, on the new tip. */
export const planAfter = (plan: HeldPlan, taken: ReadonlyArray<string>, sha: string): HeldPlan => {
    const gone = new Set(taken);

    return {
        ...plan,
        head: sha,
        paths: plan.paths.filter((name) => !gone.has(name)),
        prints: new Map([...plan.prints].filter(([name]) => !gone.has(name))),
        pushed: true,
        staged: new Map([...plan.staged].filter(([name]) => !gone.has(name))),
        tree: new Map([...plan.tree].filter(([name]) => !gone.has(name))),
    };
};
