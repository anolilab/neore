import { statfs } from "node:fs/promises";
import path from "node:path";

import type { AcpView } from "../types";
import type { CreateResult } from "../worktree";
import { createWorktree, dropEmptyContainer, undoCreatedWorktree, WorktreeRefused } from "../worktree";
import { folderKey, worktreeKey } from "../worktree-locks";
import { placesTaken } from "../worktree-registry";
import type { MoveEntry, SourceLook } from "./enumerate";
import { parentsOf } from "./enumerate";
import type { MoveEnvironment, MoveRun } from "./environment";
import type { MoveFiles, Observed } from "./files";
import { coreFiles, MoveFileRefused } from "./files";
import { inspectFolder, totalsOf } from "./plan";
import { asStopped, stopFor } from "./stop";
import type { MoveReady, MoveRefusal, MoveRequest } from "./types";
import { MoveRefused } from "./types";
import type { Created } from "./undo";
import { holdsOnlyOurs, Ledger } from "./undo";

/** The free space a move wants beside the copies themselves: they are written once and read back once. */
const COPY_SPACE_MULTIPLE = 2;

/** What the engine's phrases become: the words a move answers with (`MOVE_REFUSALS`). */
const WORKTREE_PHRASES: Readonly<Record<string, MoveRefusal>> = {
    already_exists: "worktree_taken",
    branch_in_use: "worktree_taken",
    branch_taken: "worktree_taken",
    cancelled: "failed",
    folder_not_approved: "not_a_repository",
    git_failed: "git_failed",
    git_missing: "git_failed",
    low_disk_space: "no_room",
    not_plain_repository: "not_a_repository",
    settings_refused: "unsafe_state",
    size_unknown: "no_room",
    timed_out: "deadline",
    too_many: "too_many_worktrees",
};

/** What the core refuses a registration with (`acp_worktree.rs`), as a move's word. */
const REGISTRATION_PHRASES = new Map<string, MoveRefusal>([
    ["that worktree belongs to another thread", "worktree_taken"],
    ["too many worktrees; remove one first", "too_many_worktrees"],
]);

const FILE_PHRASES = new Map<string, MoveRefusal>([
    ["changed", "changed_since"],
    ["too_large", "too_many_changes"],
    ["unsupported_platform", "unsupported_platform"],
]);

const worktreeRefusal = (error: unknown): MoveRefused =>
    new MoveRefused(error instanceof WorktreeRefused ? (WORKTREE_PHRASES[error.reason] ?? "worktree_failed") : "worktree_failed");

/** A file step that failed: a name that changed or went (`changed`) is the folder changing under the move; the rest is the copy itself. */
const fileRefusal = (error: unknown, env: MoveEnvironment): MoveRefused => {
    if (error instanceof MoveRefused) {
        return error;
    }

    if (!(error instanceof MoveFileRefused)) {
        // Never the error's own text: it may carry a path.
        env.log?.(`acp_move apply: ${error instanceof Error ? error.constructor.name : typeof error} in the copy`);
    }

    return new MoveRefused((error instanceof MoveFileRefused ? FILE_PHRASES.get(error.phrase) : undefined) ?? "copy_failed");
};

const depthOf = (relativePath: string): number => relativePath.split("/").length;

/** The same bytes, bits and kind: what a copy has to be, as the core read each side. */
const same = (left: Observed, right: Observed): boolean => left.kind === right.kind && left.mode === right.mode && left.sha256 === right.sha256 && left.size === right.size;

export const freeBytesOf = async (directory: string): Promise<number> => {
    const { bavail, bsize } = await statfs(directory);

    return Number(bavail) * Number(bsize);
};

/** What the worktree holds at a name the folder no longer has: nothing, a folder (one took its place), or a name below a file or a link, which the core does not look through. */
const leftAt = async (files: MoveFiles, text: string): Promise<Observed | undefined> => {
    try {
        return await files.observe("worktree", text);
    } catch (error) {
        if (error instanceof MoveFileRefused && error.phrase === "outside_folder") {
            return undefined;
        }

        throw error;
    }
};

/** The files that go: removed deepest first, then the folders they leave empty, so a file can take the place of a folder and a folder that of a file. */
const removeGone = async (gone: ReadonlyArray<MoveEntry>, files: MoveFiles, ledger: Ledger, check: () => void): Promise<void> => {
    for (const entry of gone) {
        const text = entry.text as string;

        check();
        // eslint-disable-next-line no-await-in-loop -- one name at a time, so a refusal stops the rest
        await files.remove(text);
        ledger.removed.add(text);
    }

    const folders = [...new Set(gone.flatMap((entry) => parentsOf(entry.text as string)))].toSorted((first, second) => depthOf(second) - depthOf(first));

    for (const folder of folders) {
        // eslint-disable-next-line no-await-in-loop -- deepest first
        await files.removeEmptyDir(folder);
    }
};

/**
 * Puts the files into the new worktree; what the core read of each source comes back by name. `oldNames` has the one a file had before a rename that changed
 * only its case, by the new one: on a disk that ignores case it is found, and the call's, under both.
 */
const writeAll = async (written: ReadonlyArray<MoveEntry>, oldNames: ReadonlyMap<string | undefined, string>, files: MoveFiles, ledger: Ledger, check: () => void): Promise<void> => {
    for (const entry of written) {
        const text = entry.text as string;

        check();
        ledger.tried.add(entry.raw);

        // eslint-disable-next-line no-await-in-loop -- one file at a time, so a refusal stops the rest
        const seen = await files.copy(text, entry.source as SourceLook);

        // Recorded before it is judged: the core installed it, so it is the call's to take back.
        ledger.written.set(text, seen);

        const oldName = oldNames.get(entry.raw);

        if (oldName !== undefined) {
            ledger.written.set(oldName, seen);
        }

        if (seen.kind !== entry.kind) {
            throw new MoveRefused("changed_since");
        }
    }
};

/** Reads the worktree again: it holds exactly what the copy read. The folder is not read again: the final listing's token covers every look of it. */
const confirmAll = async (gone: ReadonlyArray<MoveEntry>, written: ReadonlyArray<MoveEntry>, ledger: Ledger, files: MoveFiles, check: () => void): Promise<void> => {
    for (const entry of gone) {
        check();

        // eslint-disable-next-line no-await-in-loop -- one name at a time
        const left = await leftAt(files, entry.text as string);

        // The old name of a file that was renamed only in case leads to the new one.
        const wrote = ledger.written.get(entry.text as string);

        if (left !== undefined && left.kind !== "dir" && (wrote === undefined || !same(left, wrote))) {
            throw new MoveRefused("copy_failed");
        }
    }

    for (const entry of written) {
        check();

        const text = entry.text as string;
        // eslint-disable-next-line no-await-in-loop -- one name at a time
        const worktree = await files.observe("worktree", text);

        if (worktree === undefined || !same(worktree, ledger.written.get(text) as Observed)) {
            throw new MoveRefused("copy_failed");
        }
    }
};

/** Puts the files into the new worktree and reads the worktree again: what is there is exactly what the core read of the folder. */
const copyAll = async (entries: ReadonlyArray<MoveEntry>, files: MoveFiles, ledger: Ledger, check: () => void): Promise<void> => {
    const copied = entries.filter((entry) => entry.fate === "copied" && entry.text !== undefined);
    const gone = copied.filter((entry) => entry.change === "deleted");
    const written = copied.filter((entry) => entry.change !== "deleted");

    await removeGone(gone, files, ledger, check);
    await writeAll(written, new Map(gone.map(({ renamedTo, text }) => [renamedTo, text as string])), files, ledger, check);

    await confirmAll(gone, written, ledger, files, check);
};

/** What a held session lets an apply do: the checks, the worktree made and recorded, the copies, and an undo that only this call can make. */
const applyHeld = async (request: MoveRequest, env: MoveEnvironment, expiresAt: number): Promise<MoveReady> => {
    const { folderId, folderPath } = request;
    const { id, prefix } = request.worktree as { id: string; prefix?: string };
    const threadId = env.sessions.threadOf(request.sessionId);

    if (threadId === undefined) {
        throw new MoveRefused("no_thread");
    }

    const stop = stopFor(env, expiresAt, request.sessionId);
    const dependencies = { ...(env.freeBytes !== undefined && { freeBytes: env.freeBytes }), ...(env.git !== undefined && { git: env.git }), ...(env.limits !== undefined && { limits: env.limits }) };
    const ledger = new Ledger();
    const files = coreFiles(env.core, folderId, id);
    let run: MoveRun | undefined;
    let created: Created | undefined;
    let registered = false;

    /**
     * Takes the worktree away again, only ever from the call that made it and only while it holds nothing but what this call put there (`undo.ts`):
     * its folder, git's record and branch, the registry entry and an emptied container. A worktree that holds anything else is kept, registered and
     * listed, for the person to find in the local window. Always inside the worktree's lock.
     */
    const undo = async (holdsFolderLock: boolean): Promise<void> => {
        const made = created;

        if (made === undefined || !(await undoCreatedWorktree(made, folderPath, async (aside, listing) => await holdsOnlyOurs(made, aside, listing, env, ledger), dependencies))) {
            return;
        }

        const forget = async (): Promise<void> => {
            if (registered) {
                try {
                    env.core.acpWorktreeUnregister(folderId, id);
                } catch {
                    // Left listed: the window shows it as a worktree without a thread, and removes it.
                }
            }

            if (((JSON.parse(env.core.acpView()) as AcpView).worktrees ?? []).every((other) => other.folderId !== folderId)) {
                await dropEmptyContainer(folderPath, made.container);
            }
        };

        await (holdsFolderLock ? forget() : env.locks.run(folderKey(folderId), forget));
        created = undefined;
    };

    /** Under the folder's lock: the folder as the plan saw it, the room, the worktree made and recorded. */
    const prepare = async (): Promise<{ entries: ReadonlyArray<MoveEntry>; omitted: number }> => {
        run = env.run(folderPath);

        if (run === undefined) {
            throw new MoveRefused("work_running");
        }

        stop.attach(run);
        stop.check();

        const found = await inspectFolder(request, env, stop.signal, false);

        if (found.token !== request.token) {
            throw new MoveRefused("changed_since");
        }

        const bytes = found.entries.reduce((sum, entry) => sum + entry.size, 0);

        if ((await (env.freeBytes ?? freeBytesOf)(path.dirname(folderPath))) < bytes * COPY_SPACE_MULTIPLE) {
            throw new MoveRefused("no_room");
        }

        const view = JSON.parse(env.core.acpView()) as AcpView;
        const siblings = (view.worktrees ?? []).filter((candidate) => candidate.folderId === folderId);
        const [first] = siblings;
        let result: CreateResult;

        try {
            result = await createWorktree(
                { ...(first !== undefined && { container: { dev: first.containerDev, ino: first.containerIno } }), folderPath, id, live: placesTaken(siblings), ...(prefix !== undefined && { prefix }), signal: stop.signal },
                dependencies,
            );
        } catch (error) {
            throw error instanceof WorktreeRefused && error.reason === "cancelled" ? stop.stopped() : worktreeRefusal(error);
        }

        if (result.status === "not_created") {
            throw new MoveRefused("not_a_repository");
        }

        created = result;

        // Recorded at once, before a byte is copied: a crash after this leaves a worktree the core and the window know, whose copies are only
        // partial. One that was made and not recorded would leave a container nobody knows, and every later worktree there would be refused.
        try {
            env.core.acpWorktreeRegister(JSON.stringify({ branch: result.branch, containerDev: result.container.dev, containerIno: result.container.ino, folderId, id, threadId }));
            registered = true;
        } catch (error) {
            await undo(true);

            throw new MoveRefused(REGISTRATION_PHRASES.get(error instanceof Error ? error.message : "") ?? "worktree_failed");
        }

        // The commit moved between the listing and the checkout: the worktree is not of the one the person confirmed.
        if (result.base !== found.head) {
            throw new MoveRefused("changed_since");
        }

        return { entries: found.entries, omitted: found.omitted };
    };

    try {
        // The worktree's own lock outside, the repository's inside, as a start takes them. A restore, a start or a removal that holds the folder's
        // lock is work running there, so the move says so at once instead of waiting an hour behind a checkout. The undo runs inside the worktree's lock too.
        if (env.locks.isHeld(worktreeKey(folderId, id))) {
            throw new MoveRefused("work_running");
        }

        return await env.locks.run(worktreeKey(folderId, id), async () => {
            if (env.locks.isHeld(folderKey(folderId))) {
                throw new MoveRefused("work_running");
            }

            try {
                const { entries: listed, omitted } = await env.locks.run(folderKey(folderId), prepare);

                await copyAll(listed, files, ledger, stop.check);

                // The folder again: a file saved while the copies were made means they are a state that is gone.
                const after = await inspectFolder(request, env, stop.signal, false);

                if (after.token !== request.token) {
                    throw new MoveRefused("changed_since");
                }

                // A session that closed meanwhile is not one to answer `ready` for: the thread would switch to a session that has gone.
                stop.check();

                return { branch: (created as Created | undefined)?.branch ?? "", phrase: "ready", totals: totalsOf(listed, omitted) } satisfies MoveReady;
            } catch (error) {
                // The failure is the answer; the worktree this call made is taken away when it holds nothing else, and the folder is as it was.
                const refusal = asStopped(error instanceof MoveRefused ? error : fileRefusal(error, env), stop);

                await undo(false);

                throw refusal;
            }
        });
    } finally {
        stop.dispose();
        (run as MoveRun | undefined)?.end();
    }
};

/**
 * `apply`: makes the worktree and carries the files, or answers one fixed word and leaves nothing: no folder, no registration, no branch, and a
 * container that later worktrees can use. Held for the session: while it runs a turn cannot start in it, and its folder's hooks are quiet. The
 * deadline is the call's own, less a margin to answer in.
 */
export const applyMove = async (request: MoveRequest, env: MoveEnvironment, expiresAt: number): Promise<MoveReady> => {
    if (request.token === undefined || request.worktree === undefined) {
        throw new MoveRefused("failed");
    }

    if ((env.platform ?? process.platform) === "win32") {
        throw new MoveRefused("unsupported_platform");
    }

    const release = env.sessions.hold(request.sessionId);

    if (release === undefined) {
        throw new MoveRefused(env.sessions.blocker(request.sessionId) ?? "not_idle");
    }

    try {
        return await applyHeld(request, env, expiresAt);
    } finally {
        release();
    }
};
