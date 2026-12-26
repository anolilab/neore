import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import type { MoveCore } from "../move/environment";
import type { AcpWorktree } from "../types";
import { isSecretPath } from "./move-secret";

/** A refusal with the core's fixed word, as a thrown `Error` carries it across the addon. */
const refuse = (phrase: string): never => {
    throw new Error(phrase);
};

const NOT_PLAIN = /[\0\\:]/u;
const DOTS = new Set(["", ".", ".."]);
const COPY_MAX_BYTES = 100 * 1024 * 1024;
const PERMISSION_BITS = 0o777;
const LONGEST_PATH = 1024;
const NOT_APPROVED = "not approved on this computer";

/** The judgement of a relative path's text, as `writer::judged` makes it. */
const judged = (relativePath: string): string[] => {
    const segments = relativePath.split("/");

    if (relativePath === "" || relativePath.length > LONGEST_PATH || NOT_PLAIN.test(relativePath) || segments.some((segment) => DOTS.has(segment))) {
        return refuse("path");
    }

    return isSecretPath(relativePath) ? refuse("secret") : segments;
};

const digest = (bytes: Buffer | string): string => createHash("sha256").update(bytes).digest("hex");

/** What a name is, as the core reads it: never followed. */
const observed = (target: string): Record<string, unknown> | undefined => {
    let found;

    try {
        found = lstatSync(target);
    } catch {
        return undefined;
    }

    if (found.isSymbolicLink()) {
        const text = readlinkSync(target);

        return { hardLinked: false, kind: "link", mode: PERMISSION_BITS, sha256: digest(text), size: Buffer.byteLength(text) };
    }

    // eslint-disable-next-line no-bitwise -- permission bits are masked out of the mode
    const mode = found.mode & PERMISSION_BITS;

    if (found.isFile()) {
        return { hardLinked: found.nlink > 1, kind: "file", mode, sha256: digest(readFileSync(target)), size: found.size };
    }

    return { hardLinked: false, kind: found.isDirectory() ? "dir" : "other", mode, sha256: "", size: 0 };
};

/** The folder holding the last component, with no link at any component below `root`; `undefined` when a folder on the way is missing and `create` is off. */
const parentOf = (root: string, segments: string[], create: boolean): string | undefined => {
    let directory = root;

    const folders = segments.slice(0, -1);

    for (const segment of folders) {
        directory = path.join(directory, segment);

        let found;

        try {
            found = lstatSync(directory);
        } catch {
            if (!create) {
                return undefined;
            }

            mkdirSync(directory);

            continue;
        }

        if (found.isSymbolicLink() || !found.isDirectory()) {
            return refuse("outside_folder");
        }
    }

    return directory;
};

const lstatOrUndefined = (target: string): ReturnType<typeof lstatSync> | undefined => {
    try {
        return lstatSync(target);
    } catch {
        return undefined;
    }
};

const tryRmdir = (target: string): void => {
    try {
        rmdirSync(target);
    } catch {
        // Not empty, or not a folder: it stays, as in the core.
    }
};

interface StandInHooks {
    /** Runs before a file is copied; a test changes the folder or the worktree here. */
    beforeCopy?: (relativePath: string) => void;
    /** Writes different bytes than it read, to show a copy that is not the source. */
    corrupt?: boolean;
    /** Throws with this word after a file was installed, as a core that fails when it answers would. */
    failAfterInstall?: string;
    /** Throws with this word when a file is copied (after `beforeCopy`). */
    failCopy?: string;
    /** Throws with this word when the worktree is registered. */
    failRegister?: string;
}

/**
 * A plain-`fs` stand-in for the core's move functions (`device-core/src/acp_move.rs`, whose confined writer has its own tests in `fs/writer/tests.rs`):
 * it makes the same refusals (a link at any component, a worktree the registry does not hold, a secret name) so the engine's order of steps is tested without
 * the native addon.
 */
export class MoveStandIn implements MoveCore {
    public readonly hooks: StandInHooks = {};

    public readonly registered: AcpWorktree[] = [];

    public copies = 0;

    public constructor(
        public readonly folderId: string,
        public readonly folderPath: string,
    ) {}

    /** Takes every hook away, as a test does before it makes a move that must succeed. */
    public clearHooks(): void {
        for (const name of Object.keys(this.hooks)) {
            delete this.hooks[name as keyof StandInHooks];
        }
    }

    public acpView = (): string =>
        JSON.stringify({
            agents: [],
            consents: [{ agentKey: "agent", folderId: this.folderId, folderLabel: "repo", folderPath: this.folderPath }],
            envNames: [],
            folderFeatures: { [this.folderId]: { checkpoints: false, files: false, worktrees: true } },
            worktrees: this.registered,
        });

    public acpWorktreeRegister = (request: string): string => {
        if (this.hooks.failRegister !== undefined) {
            return refuse(this.hooks.failRegister);
        }

        const given = JSON.parse(request) as { branch: string; containerDev: string; containerIno: string; folderId: string; id: string; threadId: string };
        const known = this.registered.find((entry) => entry.id === given.id);

        if (known !== undefined && known.threadId !== given.threadId) {
            return refuse("that worktree belongs to another thread");
        }

        const target = path.join(path.dirname(this.folderPath), `${path.basename(this.folderPath)}.neore-worktrees`, given.id);

        if (!existsSync(path.join(target, ".git"))) {
            return refuse("that worktree is not one this computer can register");
        }

        const entry: AcpWorktree = { branch: given.branch, containerDev: given.containerDev, containerIno: given.containerIno, createdAt: 1, folderId: given.folderId, id: given.id, path: target, threadId: given.threadId };
        const others = this.registered.filter((other) => other.id !== given.id);

        this.registered.splice(0, this.registered.length, ...others, entry);

        return JSON.stringify(entry);
    };

    public acpWorktreeRemoving = (_folderId: string, id: string): boolean => this.registered.some((entry) => entry.id === id);

    public acpWorktreeUnregister = (folderId: string, id: string): boolean => {
        const before = this.registered.length;
        const kept = this.registered.filter((entry) => !(entry.folderId === folderId && entry.id === id));

        this.registered.splice(0, this.registered.length, ...kept);

        return this.registered.length !== before;
    };

    /** Where a session of the agent works (`acp_session_root`), for the start that follows a move. */
    public acpSessionRoot = (_agentKey: string, folderId: string, worktreeId?: string): string => this.root(folderId, worktreeId);

    public acpMoveObserveAsync = async (folderId: string, worktreeId: string | undefined, relativePath: string): Promise<string> => {
        const segments = judged(relativePath);
        const directory = parentOf(this.root(folderId, worktreeId), segments, false);

        const seen = directory === undefined ? null : (observed(path.join(directory, segments.at(-1) as string)) ?? null);

        return JSON.stringify(seen);
    };

    public acpMoveCopyAsync = async (folderId: string, worktreeId: string, relativePath: string, expect: string): Promise<string> => {
        const from = this.root(folderId, undefined);
        const to = this.root(folderId, worktreeId);
        const segments = judged(relativePath);

        this.hooks.beforeCopy?.(relativePath);

        if (this.hooks.failCopy !== undefined) {
            return refuse(this.hooks.failCopy);
        }

        const sourceDirectory = parentOf(from, segments, false);
        const source = sourceDirectory === undefined ? undefined : path.join(sourceDirectory, segments.at(-1) as string);
        const seen = source === undefined ? undefined : observed(source);

        if (source === undefined || seen === undefined || seen.hardLinked === true || (seen.kind !== "file" && seen.kind !== "link")) {
            return refuse("changed");
        }

        const wanted = JSON.parse(expect) as { ino: string; mode: number; mtimeNs: string; size: number };
        const found = lstatSync(source, { bigint: true });

        // As the core binds a copy to the file the plan saw.
        const mode = Number(found.mode) % (PERMISSION_BITS + 1);

        if (found.ino.toString() !== wanted.ino || mode !== wanted.mode || found.mtimeNs.toString() !== wanted.mtimeNs || Number(found.size) !== wanted.size) {
            return refuse("changed");
        }

        if ((seen.size as number) > COPY_MAX_BYTES) {
            return refuse("too_large");
        }

        const destination = path.join(parentOf(to, segments, true) as string, segments.at(-1) as string);
        const temporary = `${destination}.part`;

        if (seen.kind === "link") {
            symlinkSync(readlinkSync(source), temporary);
        } else {
            const bytes = readFileSync(source);

            writeFileSync(temporary, this.hooks.corrupt === true ? Buffer.concat([bytes, Buffer.from("!")]) : bytes);
            chmodSync(temporary, seen.mode as number);
        }

        try {
            renameSync(temporary, destination);
        } catch {
            return refuse("io");
        }

        this.copies += 1;

        if (this.hooks.failAfterInstall !== undefined) {
            return refuse(this.hooks.failAfterInstall);
        }

        return JSON.stringify(seen);
    };

    public acpMoveRemove = (folderId: string, worktreeId: string, relativePath: string): void => {
        const segments = judged(relativePath);
        const directory = parentOf(this.root(folderId, worktreeId), segments, false);

        if (directory === undefined) {
            return;
        }

        const target = path.join(directory, segments.at(-1) as string);
        const found = lstatOrUndefined(target);

        if (found?.isDirectory() === true) {
            refuse("io");
        }

        if (found !== undefined) {
            unlinkSync(target);
        }
    };

    public acpMoveRemoveEmptyDir = (folderId: string, worktreeId: string, relativePath: string): void => {
        const segments = judged(relativePath);
        const directory = parentOf(this.root(folderId, worktreeId), segments, false);

        if (directory !== undefined) {
            tryRmdir(path.join(directory, segments.at(-1) as string));
        }
    };

    private root(folderId: string, worktreeId: string | undefined): string {
        if (folderId !== this.folderId) {
            return refuse(NOT_APPROVED);
        }

        if (worktreeId === undefined) {
            return this.folderPath;
        }

        return this.registered.find((entry) => entry.id === worktreeId)?.path ?? refuse(NOT_APPROVED);
    }
}
