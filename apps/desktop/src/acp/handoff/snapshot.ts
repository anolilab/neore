import { createHash } from "node:crypto";

import { runGitCommand } from "../commit";
import { freeBytesOf } from "../move/apply";
import type { MoveEntry, MoveGit } from "../move/enumerate";
import { byRaw, enumerateFolder, gitIn, need, recordsOf, requireMovableRepo } from "../move/enumerate";
import type { Stop } from "../move/stop";
import type { HandoffEnvironment } from "./environment";
import type { Outgoing } from "./outgoing";
import { contentsOf, outgoingOf, readContents, requireSafeCommits } from "./outgoing";
import type { PrivateGit } from "./private-git";
import { openPrivateGit } from "./private-git";
import type { GitAddress } from "./remote";
import { isCommitId, requireOrigin } from "./repo";
import { looksSecret } from "./scan";
import type { HandoffRequest, HandoffWhy } from "./types";
import { HANDOFF_LIMITS, HandoffRefused } from "./types";

/** The room a snapshot wants for each byte of the files: their objects, and as much again for what git writes on the way. */
const SPACE_MULTIPLE = 2;
/** How often files that are left out after they were read are taken out and the rest built again; a folder that needs more is being written to. */
const MAX_BUILDS = 4;
const NO_OBJECT = /^0+$/u;

type Entry = Omit<MoveEntry, "why"> & { why?: HandoffWhy };

/** What a handoff would carry, and the token that stands for exactly that. */
export interface Snapshot {
    address: GitAddress;
    entries: Entry[];
    /** Where everything of it is kept until it is pushed: the repository itself holds none of it. */
    git: PrivateGit;
    /** Whether the folder holds nothing the last commit does not. */
    isClean: boolean;
    omitted: number;
    outgoing: Outgoing;
    /** The same asked again: the remote can lose a branch meanwhile. */
    outgoingNow: () => Promise<Outgoing>;
    /** Reads the folder once more, with no step over the network, and rejects with `changed_since` unless it is still what the token stands for. */
    requireUnchanged: () => Promise<void>;
    token: string;
    tree: string;
}

const stay = (entry: Entry, why: HandoffWhy): Entry => {
    return { change: entry.change, fate: "stays", kind: "none", look: "", raw: entry.raw, size: 0, ...(entry.text !== undefined && { text: entry.text }), why };
};

/** What `check-attr` says of a name whose attribute is not set, or taken back (`-filter`). A `filter` without a value reads `set`, which could be a driver's name too. */
const NO_FILTER = new Set(["unset", "unspecified"]);

/**
 * The changed files git would hand to a filter, each with why it stays. No filter runs here, so what one changes on its way into a commit, encrypts above
 * all, would go out as it is in the folder. Large file storage is told apart: its pointer would go without the content.
 */
const filteredFiles = async (run: MoveGit, names: ReadonlyArray<string>): Promise<Map<string, HandoffWhy>> => {
    const found = new Map<string, HandoffWhy>();

    if (names.length === 0) {
        return found;
    }

    const listing = await need(run, ["check-attr", "--stdin", "-z", "filter"], { bytes: true, input: names.map((name) => `${name}\0`).join("") });
    const fields = listing.split("\0");

    for (let index = 2; index < fields.length; index += 3) {
        const filter = fields[index] as string;

        if (!NO_FILTER.has(filter)) {
            found.set(fields[index - 2] as string, filter === "lfs" ? "large_file" : "filtered");
        }
    }

    return found;
};

/**
 * The executable bits the repository's index holds for these files, where git is told not to read them off the disk (`core.fileMode`): there the index is the
 * only place a changed one is kept.
 */
const stagedModes = async (git: PrivateGit, written: ReadonlyArray<Entry>): Promise<{ off: Entry[]; on: Entry[] }> => {
    const trusted = await git.folder(["config", "--type=bool", "--get", "core.filemode"]);

    if (trusted.stdout.trim() !== "false") {
        return { off: [], on: [] };
    }

    const listing = await need(git.folder, ["ls-files", "-s", "-z"]);
    const modes = new Map(recordsOf(listing).map((record) => [record.slice(record.indexOf("\t") + 1), record.split(" ", 1)[0]]));
    const withMode = (mode: string): Entry[] => written.filter((entry) => entry.kind === "file" && modes.get(entry.raw) === mode);

    return { off: withMode("100644"), on: withMode("100755") };
};

/** The tree of the last commit with these files as they are in the folder now, built in an index of the call's own. */
const buildTree = async (git: PrivateGit, entries: ReadonlyArray<Entry>): Promise<string> => {
    const run = git.build;
    const gone = entries.filter((entry) => entry.change === "deleted");
    const written = entries.filter((entry) => entry.change !== "deleted");
    const update = async (flags: ReadonlyArray<string>, chosen: ReadonlyArray<Entry>): Promise<void> => {
        if (chosen.length > 0) {
            await need(run, ["-c", "core.safecrlf=false", "update-index", ...flags, "-z", "--stdin"], { bytes: true, input: chosen.map((entry) => `${entry.raw}\0`).join("") });
        }
    };

    await need(run, ["read-tree", git.head]);
    // What goes first, so a file can take the place of a folder and a folder that of a file.
    await update(["--force-remove"], gone);
    await update(["--add", "--replace"], written);

    const { off, on } = await stagedModes(git, written);

    await update(["--chmod=+x"], on);
    await update(["--chmod=-x"], off);

    const tree = await need(run, ["write-tree"]);

    return tree.trim();
};

/** The names a tree changes against the commit, each with the object it holds now (`undefined` for a name that is gone). */
const changesOf = async (run: MoveGit, head: string, tree: string): Promise<Map<string, string | undefined>> => {
    const listing = await need(run, ["diff-tree", "-r", "-z", "--raw", "--no-abbrev", "--no-renames", head, tree]);
    const fields = listing.split("\0");
    const found = new Map<string, string | undefined>();

    for (let index = 0; index + 1 < fields.length; index += 2) {
        const oid = fields[index]?.split(" ", 4)[3] ?? "";

        found.set(fields[index + 1] as string, NO_OBJECT.test(oid) ? undefined : oid);
    }

    return found;
};

/** The objects of these changes that no build before looked at. */
const unjudged = (changes: ReadonlyMap<string, string | undefined>, verdicts: ReadonlyMap<string, unknown>): string[] => {
    const found: string[] = [];

    for (const oid of changes.values()) {
        if (oid !== undefined && !verdicts.has(oid)) {
            found.push(oid);
        }
    }

    return found;
};

/** The changed names whose file may not go, each with why. `verdicts` keeps what was judged, by object, from one build to the next. */
const refusedAmong = async (
    run: MoveGit,
    changes: ReadonlyMap<string, string | undefined>,
    verdicts: Map<string, HandoffWhy | undefined>,
    stop: Stop,
): Promise<Map<string, HandoffWhy>> => {
    const blobs = await contentsOf(run, unjudged(changes, verdicts));

    for (const { oid, size } of blobs) {
        verdicts.set(oid, size > HANDOFF_LIMITS.fileBytes ? "too_large" : undefined);
    }

    await readContents(
        run,
        blobs.filter((blob) => verdicts.get(blob.oid) === undefined),
        async ({ oid }, content) => {
            if (await looksSecret(content, stop.check)) {
                verdicts.set(oid, "looks_secret");
            }
        },
    );

    const refused = new Map<string, HandoffWhy>();

    for (const [raw, oid] of changes) {
        const why = verdicts.get(oid ?? "");

        if (why !== undefined) {
            refused.set(raw, why);
        }
    }

    return refused;
};

/**
 * Builds the tree of these files and judges every file in it as it is there; one that is too large or holds a secret stays, and the rest is built again.
 * What comes back is the last build, whose every change the list names as carried.
 */
const judgedTree = async (
    git: PrivateGit,
    listing: ReadonlyArray<Entry>,
    verdicts: Map<string, HandoffWhy | undefined>,
    stop: Stop,
): Promise<{ changes: Map<string, string | undefined>; entries: Entry[]; tree: string }> => {
    let entries = listing;

    for (let builds = 0; builds < MAX_BUILDS; builds += 1) {
        // eslint-disable-next-line no-await-in-loop -- each build leaves out what the one before found
        const tree = await buildTree(
            git,
            entries.filter((entry) => entry.fate === "copied"),
        );
        // eslint-disable-next-line no-await-in-loop -- as above
        const changes = await changesOf(git.build, git.head, tree);
        // eslint-disable-next-line no-await-in-loop -- as above
        const refused = await refusedAmong(git.build, changes, verdicts, stop);

        if (refused.size > 0) {
            entries = entries.map((entry) => {
                const why = refused.get(entry.raw);

                return why === undefined ? entry : stay(entry, why);
            });

            continue;
        }

        const named = entries.filter((entry) => entry.fate === "copied" && changes.has(entry.raw));

        // The tree holds nothing the list does not name, whatever was written to the folder meanwhile.
        if (named.length !== changes.size || !isCommitId(tree)) {
            break;
        }

        // A file git lists and that is the last commit's all the same (staged and put back, or only touched) is no change to carry.
        return { changes, entries: entries.filter((entry) => entry.fate === "stays" || changes.has(entry.raw)), tree };
    }

    throw new HandoffRefused("changed_since");
};

/** One line per thing the person confirms: the repository, what the commit starts from and holds, the very commits that go along, and every file and its fate. */
const tokenOf = (parts: { address: GitAddress; commits: ReadonlyArray<string>; entries: ReadonlyArray<Entry>; head: string; tree: string }): string => {
    const hash = createHash("sha256");

    hash.update(`${parts.address.url}\n${parts.head}\n${parts.tree}\n${parts.commits.join(" ")}\n`);

    for (const entry of parts.entries.toSorted(byRaw)) {
        // An ignored file is not in the commit and may change at any time: it is listed and refuses nothing.
        if (entry.ignored !== true) {
            hash.update(Buffer.from(`${entry.raw}\0${entry.change}\0${entry.fate}\0${entry.why ?? ""}\n`, "latin1"));
        }
    }

    return hash.digest("hex");
};

interface Reading {
    changes: ReadonlyMap<string, string | undefined>;
    entries: Entry[];
    omitted: number;
    tree: string;
}

/** Lists the folder and builds the tree of what goes. `verdicts` holds what was judged before, so a folder that did not change is not judged again. */
const readFolder = async (
    folder: string,
    env: HandoffEnvironment,
    git: PrivateGit,
    scratch: string,
    verdicts: Map<string, HandoffWhy | undefined>,
    stop: Stop,
): Promise<Reading> => {
    await git.refresh();

    const listing = await enumerateFolder({
        folder,
        isSecret: env.isSecret,
        limits: { fileBytes: Infinity, files: HANDOFF_LIMITS.files, totalBytes: Infinity },
        run: git.folder,
    });
    const filtered = await filteredFiles(
        git.folder,
        listing.entries.filter((entry) => entry.fate === "copied" && entry.kind === "file").map((entry) => entry.raw),
    );
    const entries = listing.entries.map((entry): Entry => {
        const why = filtered.get(entry.raw) ?? (entry.size > HANDOFF_LIMITS.fileBytes ? "too_large" : undefined);

        return why === undefined || entry.fate === "stays" ? entry : stay(entry, why);
    });
    const bytes = entries.reduce((sum, entry) => sum + entry.size, 0);

    if (bytes > HANDOFF_LIMITS.totalBytes) {
        throw new HandoffRefused("too_many_changes");
    }

    if ((await (env.freeBytes ?? freeBytesOf)(scratch)) < bytes * SPACE_MULTIPLE) {
        throw new HandoffRefused("no_room");
    }

    stop.check();

    return { ...(await judgedTree(git, entries, verdicts, stop)), omitted: listing.omitted };
};

/**
 * Reads the session's folder (or its worktree) and hands back what a handoff of it is. After the first checks every step runs in a git directory of the
 * call's own (`private-git.ts`): the working tree, the repository's index, its refs, its config and its objects are as they were, and whoever writes to them
 * meanwhile changes nothing but the answer. Every file of the tree is read back and judged, so what is judged is byte for byte what would be pushed.
 */
export const takeSnapshot = async (request: HandoffRequest, env: HandoffEnvironment, key: string, scratch: string, stop: Stop): Promise<Snapshot> => {
    const folder = request.worktree?.path ?? request.folderPath;
    const run = gitIn(folder, env.git ?? runGitCommand, stop.signal);

    const requirePlainRepo = async (): Promise<void> => await requireMovableRepo(run, folder, request.worktree === undefined ? undefined : request.folderPath);

    await requirePlainRepo();

    const address = await requireOrigin(run, key, request.repoKey);
    const git = await openPrivateGit({ folder, git: env.git, scratch, signal: stop.signal });
    const verdicts = new Map<string, HandoffWhy | undefined>();
    const { changes, entries, omitted, tree } = await readFolder(folder, env, git, scratch, verdicts, stop);
    const outgoingNow = async (): Promise<Outgoing> =>
        await outgoingOf(git, address, { check: stop.check, freeBytes: async () => await (env.freeBytes ?? freeBytesOf)(scratch) });
    const outgoing = await outgoingNow();

    await requireSafeCommits(git.remote(address), git.head, outgoing, env.isSecret, stop.check);

    const tokenFor = (reading: Pick<Reading, "entries" | "tree">): string => tokenOf({ ...reading, address, commits: outgoing.commits, head: git.head });
    const token = tokenFor({ entries, tree });

    return {
        address,
        entries,
        git,
        isClean: changes.size === 0,
        omitted,
        outgoing,
        outgoingNow,
        requireUnchanged: async () => {
            // What was written to the repository's config meanwhile was read by no step. It says all the same how the folder is meant to be read now.
            await requirePlainRepo();

            const head = await need(run, ["rev-parse", "--verify", "-q", "HEAD^{commit}"], {});

            if (head.trim() !== git.head || tokenFor(await readFolder(folder, env, git, scratch, verdicts, stop)) !== token) {
                throw new HandoffRefused("changed_since");
            }
        },
        token,
        tree,
    };
};
