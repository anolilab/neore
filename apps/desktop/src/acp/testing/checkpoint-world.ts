import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach } from "vitest";

import type { CheckpointRoot, CheckpointsDependencies } from "../checkpoints";
import { Checkpoints } from "../checkpoints";
import type { Expect } from "../checkpoints/types";
import type { RootWriter } from "../checkpoints/writer";
import { WriteRefused } from "../checkpoints/writer";
import type { WorktreeLocks } from "../worktree-locks";
import { stampOfSync } from "./stamp";

/**
 * A temp folder to be a session root, a temp app-data folder, and a `Checkpoints` over them. The writer is a plain-`fs` stand-in for the Rust
 * confined writer (which has its own tests in `device-core/src/fs/writer/tests.rs`): it holds a write to the identity it expects and replaces a
 * name by renaming, so the journal and plan logic is tested without the native addon.
 */
export interface World {
    checkpoints: Checkpoints;
    /** The app stops after this many more changes have landed in the folder. */
    crashIn: (changes: number) => void;
    dataDirectory: string;
    folder: string;
    readAll: () => Record<string, string>;
    root: CheckpointRoot;
    set: {
        /** Runs before the writer says what a path is; `call` counts the earlier looks at that path. */
        beforeStat: ((relativePath: string, call: number) => void) | undefined;
        beforeWrite: ((relativePath: string) => void) | undefined;
        busy: boolean;
        crashAfterWrite: number | undefined;
        /** The app stops inside this change, counted from now on, after the old file went aside and before the name is used again (`install` and `remove` in `writer.rs`). */
        cutOffAt: number | undefined;
        enabled: boolean;
        failWriteAfter: number | undefined;
        /** The word the writer refuses a step with, before it touches anything. */
        refuse: ((step: "putBack" | "stat" | "write", relativePath: string) => string | undefined) | undefined;
        /** As `cutOffAt`, but the app goes on: the writer can neither put the new file in place nor the old one back, and says `io`. */
        strandedAt: number | undefined;
        /** The pairing that restore calls are signed under is over. */
        withdrawn: boolean;
    };
    shared: string[];
    write: (relativePath: string, content: Buffer | string) => void;
    writer: RootWriter;
}

export interface WorldOptions {
    clock?: () => number;
    env?: NodeJS.ProcessEnv;
    /** The name of the session root's folder (a root can have any name). */
    folderName?: string;
    /** Told when files are about to be put back (the manager keeps the root's hooks quiet then); returns what ends the hold. */
    hold?: (root: CheckpointRoot) => () => void;
    isGone?: CheckpointsDependencies["isGone"];
    limits?: CheckpointsDependencies["limits"];
    /** The root's lock, when the test holds it itself (as a restore in the middle of its apply does). */
    locks?: WorktreeLocks;
    onOverBudget?: (folderId: string) => void;
    /** The ids of the session's root, when they are not `f1`. */
    root?: Omit<CheckpointRoot, "path">;
    shared?: (folder: string, dataDirectory: string) => string[];
}

export const git = (cwd: string, ...args: string[]): string =>
    // eslint-disable-next-line sonarjs/no-os-command-from-path -- the person's own git, run in a temp folder of the test
    execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });

const stampMatches = (file: string, expect: Expect): boolean => {
    if (expect === "any") {
        return true;
    }

    const now = stampOfSync(file);

    return expect === "absent" ? now === null : JSON.stringify(now) === JSON.stringify(expect.is);
};

/** The names the writer gives what it moves aside or has ready, with the count that orders them. */
const LEFT_ASIDE = /^\.neore-restore-\d+-(\d+)-\d+$/u;

const isSecret = (relativePath: string): boolean => relativePath.split("/").some((segment) => segment === ".env" || segment.endsWith(".pem"));

export const makeWorld = (options: WorldOptions = {}): World => {
    const made = mkdtempSync(path.join(tmpdir(), "checkpoints-"));
    const base = realpathSync(made);
    const folder = path.join(base, options.folderName ?? "folder");
    const dataDirectory = path.join(base, "data");

    mkdirSync(folder, { recursive: true });
    mkdirSync(dataDirectory, { recursive: true });

    const set: World["set"] = { beforeStat: undefined, beforeWrite: undefined, busy: false, crashAfterWrite: undefined, cutOffAt: undefined, enabled: true, failWriteAfter: undefined, refuse: undefined, strandedAt: undefined, withdrawn: false };
    const shared = options.shared?.(folder, dataDirectory) ?? [folder];
    let writes = 0;
    const looks = new Map<string, number>();
    const abs = (relativePath: string): string => path.join(folder, relativePath);
    const judge = (step: "putBack" | "stat" | "write", relativePath: string): void => {
        const phrase = set.refuse?.(step, relativePath);

        if (phrase !== undefined) {
            throw new WriteRefused(phrase);
        }
    };
    // The write is refused when the file is not what the plan read; a new name is made beside it and renamed over it, as the real writer does.
    const begin = (relativePath: string, expect: Expect): string => {
        writes += 1;

        if (set.failWriteAfter !== undefined && writes > set.failWriteAfter) {
            throw new Error("the app stopped here");
        }

        judge("write", relativePath);
        set.beforeWrite?.(relativePath);

        if (!stampMatches(abs(relativePath), expect)) {
            throw new WriteRefused("changed");
        }

        mkdirSync(path.dirname(abs(relativePath)), { recursive: true });

        return `${abs(relativePath)}.new-${String(writes)}`;
    };
    const cutOff = (relativePath: string, ready?: string): void => {
        const how = set.strandedAt === undefined ? "cutOffAt" : "strandedAt";
        const rest = (set[how] ?? 0) - 1;

        if (rest < 0) {
            return;
        }

        set[how] = rest;

        if (rest > 0 || stampOfSync(abs(relativePath)) === null) {
            return;
        }

        const beside = (name: string): string => path.join(path.dirname(abs(relativePath)), name);

        set[how] = undefined;
        renameSync(abs(relativePath), beside(`.neore-restore-7-${String(2 * writes + 1)}-1`));

        if (ready !== undefined) {
            renameSync(ready, beside(`.neore-restore-7-${String(2 * writes)}-1`));
        }

        throw how === "cutOffAt" ? new Error("the app stopped here") : new WriteRefused("io");
    };
    const landed = (): void => {
        if (set.crashAfterWrite === writes) {
            throw new Error("the app stopped here");
        }
    };
    const writer: RootWriter = {
        putBack: (relativePath, was, isReplaced) => {
            judge("putBack", relativePath);

            const directory = path.dirname(abs(relativePath));

            if (stampOfSync(abs(relativePath)) !== null || !existsSync(directory)) {
                return false;
            }

            const left = readdirSync(directory).flatMap((name) => {
                const count = LEFT_ASIDE.exec(name)?.[1];
                const stamp = stampOfSync(path.join(directory, name));

                return count === undefined || stamp === null ? [] : [{ count: Number(count), name, stamp }];
            });
            const aside = left.find(({ stamp }) => stamp.ino === was.ino && stamp.kind === was.kind);

            if (aside === undefined) {
                return false;
            }

            const isChanged = aside.stamp.mtimeNs !== was.mtimeNs || aside.stamp.size !== was.size;

            if (isReplaced ? left.every(({ count, stamp }) => count >= aside.count || stamp.ino === was.ino) : isChanged) {
                throw new WriteRefused("changed");
            }

            try {
                renameSync(path.join(directory, aside.name), abs(relativePath));
            } catch {
                throw new WriteRefused("aside_denied");
            }

            if (isChanged) {
                throw new WriteRefused("changed");
            }

            return true;
        },
        remove: (relativePath, expect) => {
            begin(relativePath, expect);
            cutOff(relativePath);
            rmSync(abs(relativePath), { force: true });
            landed();
        },
        removeEmptyDir: (relativePath) => {
            rmdirSync(abs(relativePath));
        },
        stat: (relativePath) => {
            judge("stat", relativePath);

            const call = looks.get(relativePath) ?? 0;

            looks.set(relativePath, call + 1);
            set.beforeStat?.(relativePath, call);

            const segments = relativePath.split("/");

            // As the real writer: a link or a file where a folder must be is refused, which is not the same as "nothing there".
            for (let depth = 1; depth < segments.length; depth += 1) {
                const parent = stampOfSync(abs(segments.slice(0, depth).join("/")));

                if (parent !== null && parent.kind !== "dir") {
                    throw new WriteRefused("outside_folder");
                }
            }

            return stampOfSync(abs(relativePath));
        },
        writeFile: (relativePath, bytes, executable, expect) => {
            const temporary = begin(relativePath, expect);

            writeFileSync(temporary, bytes);
            chmodSync(temporary, executable ? 0o755 : 0o644);
            cutOff(relativePath, temporary);
            renameSync(temporary, abs(relativePath));
            landed();
        },
        writeLink: (relativePath, target, expect) => {
            const temporary = begin(relativePath, expect);

            symlinkSync(target, temporary);
            cutOff(relativePath, temporary);
            renameSync(temporary, abs(relativePath));
            landed();
        },
    };
    const checkpoints = new Checkpoints({
        clock: options.clock,
        dataDirectory,
        enabled: () => set.enabled,
        env: options.env,
        hold: options.hold,
        isGone: options.isGone,
        isSecret,
        isWithdrawn: () => set.withdrawn,
        limits: options.limits,
        locks: options.locks,
        onOverBudget: options.onOverBudget,
        rootBusy: () => set.busy,
        shared: () => shared,
        writerFor: () => writer,
    });

    const readAll = (): Record<string, string> => {
        const found: Record<string, string> = {};
        const walk = (directory: string): void => {
            const entries = readdirSync(path.join(folder, directory), { withFileTypes: true });

            for (const entry of entries) {
                const relativePath = directory === "" ? entry.name : `${directory}/${entry.name}`;

                if (entry.isDirectory()) {
                    walk(relativePath);
                } else if (entry.isSymbolicLink()) {
                    found[relativePath] = `-> ${readlinkSync(abs(relativePath))}`;
                } else {
                    found[relativePath] = readFileSync(abs(relativePath)).toString("latin1");
                }
            }
        };

        walk("");

        return found;
    };

    return {
        checkpoints,
        crashIn: (changes) => {
            set.crashAfterWrite = writes + changes;
        },
        dataDirectory,
        folder,
        readAll,
        root: { ...(options.root ?? { folderId: "f1" }), path: folder },
        set,
        shared,
        write: (relativePath, content) => {
            mkdirSync(path.dirname(abs(relativePath)), { recursive: true });
            writeFileSync(abs(relativePath), content);
        },
        writer,
    };
};

/** Makes worlds for a test file and removes them all after each test. */
export const trackedWorlds = (): ((options?: WorldOptions) => World) => {
    const made: World[] = [];

    afterEach(() => {
        const finished = [...made];

        made.length = 0;

        for (const world of finished) {
            rmSync(path.dirname(world.folder), { force: true, recursive: true });
        }
    });

    return (options) => {
        const world = makeWorld(options);

        made.push(world);

        return world;
    };
};
