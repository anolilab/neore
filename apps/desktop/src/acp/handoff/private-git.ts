import { constants } from "node:fs";
import { mkdir, mkdtemp, open, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { guarded } from "../../guarded";
import type { Git } from "../commit";
import { runGitCommand, urlScopedFlags } from "../commit";
import type { MoveGit } from "../move/enumerate";
import { gitIn, need, recordsOf } from "../move/enumerate";
import type { GitAddress } from "./remote";
import { isCommitId } from "./repo";
import { HandoffRefused } from "./types";

/** An ssh that asks nothing (no host key, no passphrase) and carries nothing else along. */
const SSH_COMMAND = "ssh -oBatchMode=yes -oStrictHostKeyChecking=yes -oClearAllForwardings=yes -oForwardAgent=no";
/** Where `git config --show-scope` says a setting is the repository's own, or this app's flag. Any other place is the person's or their system's. */
const NOT_THE_PERSONS = new Set(["command", "local", "submodule", "worktree"]);

/**
 * What is left behind of the person's settings: files that were read already, hooks and filters (no program runs over the folder), remotes (an address that
 * is also a remote's name is taken for that remote), and address rewrites, which `git remote get-url` has applied to the address once.
 */
const LEFT_BEHIND = /^(?:core\.(?:bare|hookspath|worktree)$|filter\.|hook\.|include\.|includeif\.|remote\.|url\.)/u;
/** What is taken of the repository's own settings: how its files are read (line ends, the executable bit, names) and who commits there. */
const REPOSITORY_KEYS = /^(?:core\.(?:autocrlf|eol|filemode|ignorecase|precomposeunicode|symlinks)|user\.(?:email|name))$/u;
const NEWLINE_END = /\n$/u;

/** By itself git offers the remote the tips of every branch of the repository, unpushed ones of other work among them. `:` prints none, whatever git adds to it. */
const NO_OTHER_TIPS = ["-c", "core.alternateRefsCommand=: none"] as const;
/** How often the size of what a fetch has written is looked at. */
const WATCH_MS = 250;

/** A push with no hook, no tags and no signature that would ask. What it sends, and where, follows as literals. */
export const PUSH = ["push", "--no-verify", "--no-signed", "--no-follow-tags", "--recurse-submodules=no"] as const;

export interface Setting {
    key: string;
    value: string;
}

/** How a step signs in to a remote: the settings it runs under, and variables beside them. */
export interface SignIn {
    settings: Setting[];
    variables: NodeJS.ProcessEnv;
}

/**
 * The person's own settings as they apply in the repository, `includeIf` for its folder and all, and the few of the repository's that say how its files are
 * read. Taken once: what is written to any config after this is not read by a step of the private directory.
 */
const settingsOf = async (run: MoveGit): Promise<Setting[]> => {
    const fields = recordsOf(await need(run, ["config", "--list", "--show-scope", "-z"], {}));
    const found: Setting[] = [];

    for (let index = 0; index + 1 < fields.length; index += 2) {
        const scope = fields[index] as string;
        const [key = "", ...lines] = (fields[index + 1] as string).split("\n");
        const isTaken = NOT_THE_PERSONS.has(scope) ? scope === "local" && REPOSITORY_KEYS.test(key) : !LEFT_BEHIND.test(key);

        if (isTaken) {
            // A key written without a value is `true`.
            found.push({ key, value: lines.length === 0 ? "true" : lines.join("\n") });
        }
    }

    return found;
};

/** The settings as git reads them from its environment: no file holds them, so nothing can change them and none is left behind. `missing` is a file that is not there. */
const settingsVariables = (settings: ReadonlyArray<Setting>, missing: string): NodeJS.ProcessEnv => {
    const variables: NodeJS.ProcessEnv = { GIT_CONFIG_COUNT: String(settings.length), GIT_CONFIG_GLOBAL: missing, GIT_CONFIG_NOSYSTEM: "1" };

    for (const [index, { key, value }] of settings.entries()) {
        variables[`GIT_CONFIG_KEY_${String(index)}`] = key;
        variables[`GIT_CONFIG_VALUE_${String(index)}`] = value;
    }

    return variables;
};

/** Not there on Windows, which has neither such links nor such pipes in a folder. */
// eslint-disable-next-line no-bitwise -- open flags are combined with `|`
const READ_PLAIN = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/** Copies a plain file. One of the repository's can be a pipe, whose reader waits for good, or a link: anything but a file is refused, without waiting. */
const copyWhenThere = async (from: string, to: string): Promise<void> => {
    let file: Awaited<ReturnType<typeof open>>;

    try {
        file = await open(from, READ_PLAIN);
    } catch (error) {
        const { code } = error as NodeJS.ErrnoException;

        if (code === "ENOENT") {
            return;
        }

        throw code === "ELOOP" ? new HandoffRefused("unsafe_state") : error;
    }

    try {
        const found = await file.stat();

        if (!found.isFile()) {
            throw new HandoffRefused("unsafe_state");
        }

        await writeFile(to, await file.readFile());
    } finally {
        await file.close();
    }
};

/** The bytes of the files right in this folder; none for one that is not there. */
const sizeOf = async (folder: string): Promise<number> => {
    let bytes = 0;

    try {
        const names = await readdir(folder);

        for (const name of names) {
            // eslint-disable-next-line no-await-in-loop -- a handful of packs
            const { size } = await stat(path.join(folder, name));

            bytes += size;
        }
    } catch {
        // Not made yet, or a file git renamed between the two looks: the next one counts it.
    }

    return bytes;
};

export interface PrivateGit {
    /** For the trees a call makes: the folder is their work tree, the index one of the call's own. */
    build: MoveGit;
    /** For reading the folder: the repository's own index, which nothing here writes. */
    folder: MoveGit;
    /** The commit the folder is on, as it was when this was opened. */
    head: string;

    /**
     * Runs this fetch in a second directory like it, for what is only compared with: git then takes missing objects for normal, which must not reach the
     * others. Hands back git in there, or `undefined` when the fetch failed or wrote more than `limit` bytes, which stops it.
     */
    history: (address: GitAddress, limit: number, args: ReadonlyArray<string>, options: Parameters<MoveGit>[1]) => Promise<MoveGit | undefined>;

    /**
     * Puts the packs git fetched into this directory among the repository's own objects and, with `tracking`, moves `refs/remotes/origin/<branch>` with the
     * reflog line git wrote here. The core does it (`fs/git_store.rs`): through no link, and with no hook of the repository. Resolves to `false` when
     * the ref was not at `before` any more, and rejects when the repository cannot take it.
     */
    keep: (tracking?: { before: string | undefined; branch: string; tip: string }) => Promise<boolean>;
    /** Takes `info/exclude` and `info/attributes` over again, which may have changed since. */
    refresh: () => Promise<void>;
    /** For a step that talks to this address, or reads commits. */
    remote: (address: GitAddress) => MoveGit;
}

interface PrivateGitOptions {
    /** The repository's folder, judged (`requireMovableRepo`) before this. */
    folder: string;
    git: Git | undefined;

    /**
     * For a fetch: what the repository has is made known to the remote, and what comes stays in this directory until `keep` places it with this. Without it
     * nothing of the repository is ever written.
     */
    receives?: Store;
    /** This call's own folder, which the directory is made in and goes with. */
    scratch: string;
    signal: AbortSignal | undefined;
    /** Narrows how the person's settings let a remote step sign in, for one nobody asked for. Without it they are used as they are. */
    signIn?: (settings: ReadonlyArray<Setting>) => SignIn;
}

/** The core's `gitReceive`. */
export type Store = (request: string) => Promise<boolean>;

/**
 * A git directory of this call's own, under the app's data, that every step after the first checks runs in: the folder is listed and its trees are built from
 * it, the commits are judged in it, and it talks to the remote. It reads the repository's objects and index and keeps what it makes to itself. The
 * repository's config, hooks and replacement refs are not there to be read: whoever writes to them while a long scan runs names no program, no filter and no
 * other address. A `.gitattributes` in the folder still says how lines end; a filter it names has no program here.
 */
export const openPrivateGit = async ({ folder, git = runGitCommand, receives, scratch, signal, signIn }: PrivateGitOptions): Promise<PrivateGit> => {
    const run = gitIn(folder, git, signal);
    const found = await settingsOf(run);
    const { settings, variables: signInVariables } = signIn?.(found) ?? { settings: found, variables: {} };
    const located = await need(
        run,
        [
            "rev-parse",
            "--path-format=absolute",
            "--show-object-format",
            "--git-dir",
            "--git-common-dir",
        ],
        {},
    );
    const [format = "", gitDirectory = "", common = "", ...rest] = located.replace(NEWLINE_END, "").split("\n");
    // Put together here: git would name the target of one that is a link.
    const objects = path.join(common, "objects");
    const shallow = path.join(common, "shallow");
    const exclude = path.join(common, "info", "exclude");
    const attributes = path.join(common, "info", "attributes");
    const index = path.join(gitDirectory, "index");
    const commit = await run(["rev-parse", "--verify", "-q", "HEAD^{commit}"]);

    // More lines than were asked for: a path with a line break in it, which cannot be told apart.
    if (!["sha1", "sha256"].includes(format) || rest.length > 0) {
        throw new HandoffRefused("git_failed");
    }

    const head = commit.stdout.trim();

    if (!isCommitId(head)) {
        throw new HandoffRefused("not_a_repository");
    }

    const own = await mkdtemp(path.join(scratch, "git-"));

    await Promise.all(["info", "objects", "refs"].map(async (name) => await mkdir(path.join(own, name))));
    await writeFile(path.join(own, "HEAD"), `${head}\n`);
    await writeFile(
        path.join(own, "config"),
        `[core]\n\tbare = false\n\trepositoryformatversion = ${format === "sha256" ? "1\n[extensions]\n\tobjectformat = sha256" : "0"}\n`,
    );
    // A clone with a cut history says where; without it git would look for commits the repository does not have.
    await copyWhenThere(shallow, path.join(own, "shallow"));

    const refresh = async (): Promise<void> => {
        for (const [from, name] of [
            [exclude, "exclude"],
            [attributes, "attributes"],
        ] as const) {
            // eslint-disable-next-line no-await-in-loop -- two small files
            await rm(path.join(own, "info", name), { force: true });
            // eslint-disable-next-line no-await-in-loop -- as above
            await copyWhenThere(from, path.join(own, "info", name));
        }
    };

    // A fetch reads no files of the folder, and has no use for its index.
    if (receives === undefined) {
        await refresh();

        // An index that is kept in two parts names the other one, beside it.
        const besideIndex = await readdir(path.dirname(index));

        for (const name of besideIndex) {
            if (name.startsWith("sharedindex.")) {
                // eslint-disable-next-line no-await-in-loop -- one or two of them, where there are any
                await copyWhenThere(path.join(path.dirname(index), name), path.join(own, name));
            }
        }
    }

    if (receives !== undefined) {
        // What the repository has, under names of this directory's own: the remote sends only what is missing, and git checks no more than that.
        const known = await need(run, ["for-each-ref", "--format=%(objectname)", "refs/heads", "refs/remotes", "refs/tags"], {});
        const lines = [...new Set(known.split("\n"))].filter((oid) => oid !== "").map((oid, at) => `${oid} refs/known/${String(at)}\n`);

        await writeFile(path.join(own, "packed-refs"), lines.join(""));
    }

    const variables = {
        ...settingsVariables(settings, path.join(own, "no-config")),
        // Quoted, so a `:` in the path does not end it.
        GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects),
        GIT_DIR: own,
    };

    const remoteIn = (directory: string, address: GitAddress, until = signal): MoveGit => {
        // An ssh program among the settings is the person's, and is theirs to choose.
        const isAskingNothing = address.ssh && settings.every(({ key }) => key !== "core.sshcommand");
        const step = gitIn(directory, git, until, { ...variables, GIT_DIR: directory, ...(isAskingNothing && { GIT_SSH_COMMAND: SSH_COMMAND }), ...signInVariables });
        const flags = [
            "-c",
            "gc.auto=0",
            "-c",
            "maintenance.auto=false",
            "-c",
            "fetch.writeCommitGraph=false",
            // Whole packs, however few the objects are: `keep` takes nothing else. And its log line, whatever the person's own setting is.
            ...(receives === undefined ? [] : ["-c", "fetch.unpackLimit=1", "-c", "core.logAllRefUpdates=always"]),
            ...NO_OTHER_TIPS,
            ...(address.ssh ? ["-c", "protocol.ssh.allow=always"] : urlScopedFlags(address.url)),
        ];

        return async (args, stepOptions) => await step([...flags, ...args], stepOptions);
    };

    return {
        build: gitIn(folder, git, signal, { ...variables, GIT_INDEX_FILE: path.join(own, "index"), GIT_WORK_TREE: folder }),
        folder: gitIn(folder, git, signal, { ...variables, GIT_INDEX_FILE: index, GIT_WORK_TREE: folder }),
        head,
        history: async (address, limit, args, options) => {
            const directory = await mkdtemp(path.join(scratch, "history-"));

            await mkdir(path.join(directory, "objects"));
            await mkdir(path.join(directory, "refs"));
            await Promise.all(["HEAD", "config", "shallow"].map(async (name) => await copyWhenThere(path.join(own, name), path.join(directory, name))));

            // One pack, however few the objects are: its size, growing, is that of the fetch.
            const packs = path.join(directory, "objects", "pack");
            const tooMuch = new AbortController();
            const watch = setInterval(
                guarded(async () => {
                    if ((await sizeOf(packs)) > limit) {
                        tooMuch.abort();
                    }
                }),
                WATCH_MS,
            );

            try {
                const until = signal === undefined ? tooMuch.signal : AbortSignal.any([signal, tooMuch.signal]);
                const fetched = await remoteIn(directory, address, until)(["-c", "fetch.unpackLimit=1", ...args], { ...options, stopsWhole: true });

                return fetched.code === 0 && (await sizeOf(packs)) <= limit ? remoteIn(directory, address) : undefined;
            } finally {
                clearInterval(watch);
            }
        },
        keep: async (tracking) => {
            if (receives === undefined) {
                throw new HandoffRefused("failed");
            }

            const log = tracking === undefined ? "" : await readFile(path.join(own, "logs", "refs", "remotes", "origin", ...tracking.branch.split("/")), "utf8");
            // As git reads it. Only a plain no counts: it knows a third value (`always`), and none is a yes here.
            const keepsLogs = await run(["config", "--type=bool", "--get", "core.logallrefupdates"]);

            return await receives(
                JSON.stringify({
                    gitFolder: path.join(folder, ".git"),
                    objects: path.join(own, "objects"),
                    ...(tracking !== undefined && {
                        reference: { ...tracking, ...(keepsLogs.stdout.trim() !== "false" && { log: log.trimEnd().split("\n").at(-1) }) },
                    }),
                }),
            );
        },
        refresh,
        remote: (address) => remoteIn(own, address),
    };
};
