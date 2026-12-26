/**
 * Carries out `acp_clone`: fetches a repository into a NEW folder inside a folder the person shared.
 *
 * The core decided what may be done (`device-core/src/acp_clone.rs`): the folder path is the person's own approval, the
 * address is https on a short host list, and the folder name comes from the repository. This only runs git, with
 * nothing that could ask for a password and nothing that could reach another protocol. A private repository clones
 * only if the person's own git credentials already allow it; none is sent from here or from the backend.
 *
 * The clone is made in a private staging folder under the app's own data, outside every shared folder, so nothing in the shared
 * folder can redirect where git writes. The shared folder gets an empty folder made with `mkdir`, which fails when anything is
 * there already (a file, a folder or a link), so an existing project is never written into and a link planted in the name is
 * never followed; the finished clone is then moved onto that name with a rename, which does not follow a link and does not
 * replace a folder with files in it (refused, not copied, when the staging folder is on another volume). A failed or cut-off clone removes its staging folder and the empty folder it made, and
 * nothing else.
 */
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readdir, realpath, rename, rm, rmdir, stat } from "node:fs/promises";
import path from "node:path";

import { gitEnvironment, withoutConfigHooks } from "./git-env";

export { gitEnvironment } from "./git-env";

/** The longest a clone may take, whatever the call allows. */
export const CLONE_TIMEOUT_MS = 4 * 60_000;
/** Left before the call's expiry for the core to sign the result: it checks the envelope again, and an expired one gets no signature. */
export const SIGN_MARGIN_MS = 15_000;

export interface CloneRequest {
    /** Every folder the person has shared with any agent: the staging folder is outside all of them, not only the one cloned into. */
    approvedFolders: ReadonlyArray<string>;
    /** The new folder's name, already checked by the core. */
    directory: string;
    /** When the signed call expires, in epoch milliseconds: the clone ends before it, or it is not started. */
    expiresAt: number;
    /** The shared folder the new one goes in, from the person's approval. */
    folderPath: string;
    /** Aborted when the person cancels: git is stopped and nothing is left behind. A clone already moved into place is not undone. */
    signal?: AbortSignal;
    /** Where the clone is made before it is moved in: a folder of the app's own, outside every shared folder. */
    stagingRoot: string;
    /** The address in the one form the core gives it, already checked there. */
    url: string;
}

/** Runs git with these arguments and environment; tests swap it. Rejects with a fixed phrase; git's own output is not passed on. */
export type RunGit = (args: ReadonlyArray<string>, env: NodeJS.ProcessEnv, timeoutMs: number, signal?: AbortSignal) => Promise<void>;

/**
 * Flags that keep a clone to what was asked: https only and no submodules. The computer's own git setup (its credential
 * helper, so a private repository the person can already read) is left as it is; git never prompts for a password here.
 */
export const gitArguments = (url: string, destination: string): string[] => [
    "-c",
    "protocol.allow=never",
    "-c",
    "protocol.https.allow=always",
    "-c",
    "core.fsmonitor=false",
    // No hook from the computer's own templates or hooks path runs for a clone the backend asked for (`runGit` switches off the ones its config
    // names), and a redirect from the named host is not followed.
    "-c",
    "core.hooksPath=",
    "-c",
    "http.followRedirects=false",
    "clone",
    "--quiet",
    "--no-recurse-submodules",
    "--template=",
    "--",
    url,
    destination,
];

export const NEEDS_SIGN_IN = "git needs to be signed in on this computer, or the repository does not exist";
export const NOT_FOUND = "the repository was not found, or this computer's git may not read it";
export const UNREACHABLE = "this computer could not reach that host";
export const GIT_FAILED = "git could not clone the repository";
export const CANCELLED = "the clone was cancelled";

const LINE_BREAK = /\r?\n/u;
const NOT_FOUND_LINES = /repository .* not found|Repository not found|returned error: 404/u;
const SIGN_IN_LINES = /could not read \w+ for|terminal prompts disabled|Authentication failed|returned error: 40[13]|HTTP Basic: Access denied/u;
const UNREACHABLE_LINES = /Could not resolve (?:host|proxy)|Failed to connect|Connection (?:timed out|refused)|Network is unreachable/u;

/**
 * What git's last `fatal:` line said, as one of a few fixed phrases: the lines can quote a local path, so they never leave this
 * function. Only that line is read, since the lines before it (a host's `remote:` commentary, progress, hints) are not git's verdict.
 */
export const gitFailure = (stderr: string): string => {
    const verdict = stderr.split(LINE_BREAK).findLast((line) => line.startsWith("fatal:"));

    if (verdict === undefined) {
        return GIT_FAILED;
    }

    if (NOT_FOUND_LINES.test(verdict)) {
        return NOT_FOUND;
    }

    // Github, Gitlab and Bitbucket ask for a sign-in for a repository that does not exist as well, so the two are not told apart.
    if (SIGN_IN_LINES.test(verdict)) {
        return NEEDS_SIGN_IN;
    }

    return UNREACHABLE_LINES.test(verdict) ? UNREACHABLE : GIT_FAILED;
};

const gitOutput = async (args: ReadonlyArray<string>, env: NodeJS.ProcessEnv, timeoutMs: number, signal?: AbortSignal): Promise<string> =>
    await new Promise<string>((resolve, reject) => {
        // `git` is the person's own, found on their PATH like the agents they run; the arguments are fixed flags and a checked address.
        execFile(
            // eslint-disable-next-line sonarjs/no-os-command-from-path -- see above
            "git",
            [...args],
            { env, killSignal: "SIGKILL", maxBuffer: 1024 * 1024, signal, timeout: timeoutMs, windowsHide: true },
            (error, stdout, stderr) => {
                if (error === null) {
                    resolve(stdout);

                    return;
                }

                // Before the other branches: an aborted git is also `killed`, and its stderr is cut off mid-line.
                if (signal?.aborted === true) {
                    reject(new Error(CANCELLED));

                    return;
                }

                if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                    reject(new Error("git is not installed on this computer"));

                    return;
                }

                if ((error as { killed?: boolean }).killed === true) {
                    reject(new Error("git did not finish the clone in time"));

                    return;
                }

                // Git's own lines can quote a local path, and the signed answer is stored by the backend: only a fixed phrase leaves.
                reject(new Error(gitFailure(stderr)));
            },
        );
    });

export const runGit: RunGit = async (args, env, timeoutMs, signal) => {
    const started = Date.now();
    const quiet = await withoutConfigHooks(env, async (listing) => await gitOutput(listing, env, timeoutMs, signal));

    // At least a millisecond: a timeout of 0 is none at all.
    await gitOutput(args, quiet, Math.max(1, timeoutMs - (Date.now() - started)), signal);
};

/** The shared folder's real path, or a thrown phrase when it is gone or is not a folder. */
const sharedFolderRoot = async (folderPath: string): Promise<string> => {
    try {
        const root = await realpath(folderPath);
        const info = await lstat(root);

        if (info.isDirectory()) {
            return root;
        }
    } catch {
        // The same answer as a file: the folder is not there to clone into.
    }

    throw new Error("the shared folder is not available on this computer");
};

/** A staging folder this old belongs to a clone that ended without cleaning up (the app quit or crashed): no running clone lasts this long. */
const STALE_STAGING_MS = 60 * 60_000;

/** Removes staging folders a clone left behind when the app ended in the middle of it. */
const sweepStaging = async (stagingRoot: string, now: number): Promise<void> => {
    const names = await readdir(stagingRoot);
    const stale: string[] = [];

    /* eslint-disable no-await-in-loop -- a few entries, read one after the other */
    for (const name of names) {
        const folder = path.join(stagingRoot, name);

        if (name.startsWith("clone-")) {
            const { mtimeMs } = await stat(folder);

            if (now - mtimeMs > STALE_STAGING_MS) {
                stale.push(folder);
            }
        }
    }
    /* eslint-enable no-await-in-loop */

    await Promise.all(stale.map(async (folder) => await rm(folder, { force: true, recursive: true })));
};

/** Runs a cleanup step whose failure must not replace the reason the clone failed. */
const quietly = async (step: () => Promise<void>): Promise<void> => {
    try {
        await step();
    } catch {
        // The reason of the clone is the answer; a cleanup error would put a local path in its place.
    }
};

const OTHER_VOLUME = "the app's data folder is on another volume than the shared folder, so the clone cannot be moved in";
const FOLDER_CHANGED = "the shared folder changed while the clone ran";
const STAGING_FAILED = "the clone's staging folder could not be made on this computer";
const STAGING_SHARED = "the app's data folder is inside a shared folder, so the clone cannot be made safely";
/** The reasons a move may be refused with as they are; any other failure of it is signed as a fixed phrase, never its own text. */
const MOVE_REFUSALS: ReadonlySet<string> = new Set([CANCELLED, FOLDER_CHANGED, OTHER_VOLUME]);

/**
 * Moves the finished clone onto the empty folder reserved for it. A rename does not follow a link in the last part of the path and
 * refuses a folder with files in it. Across two volumes a rename is not possible, and a copy would write through the shared folder's
 * path for as long as it runs, where a link put in its place would be followed: that clone is refused, not copied.
 */
const publish = async (from: string, to: string): Promise<void> => {
    if (process.platform === "win32") {
        // Windows does not rename onto a folder that is there, empty or not.
        await rmdir(to);
    }

    try {
        await rename(from, to);
    } catch (error) {
        throw (error as NodeJS.ErrnoException).code === "EXDEV" ? new Error(OTHER_VOLUME) : error;
    }
};

/** Whether `child` is `folder` itself or somewhere under it. */
export const isInside = (folder: string, child: string): boolean => {
    const relative = path.relative(folder, child);

    // A folder called `..data` is inside; only a parent component (`..` alone, or followed by a separator) is outside.
    return relative === "" || !(relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative));
};

/** Makes the folder the clone is made in, under the app's own data and outside the shared folder; a fixed phrase when it cannot be. */
const prepareStaging = async (request: CloneRequest, root: string, now: number): Promise<string> => {
    try {
        await mkdir(request.stagingRoot, { recursive: true });
    } catch {
        throw new Error(STAGING_FAILED);
    }

    // The app's data folder shared with any agent would put the staging folder where that agent can change it.
    let stagingReal;

    try {
        stagingReal = await realpath(request.stagingRoot);
    } catch {
        throw new Error(STAGING_FAILED);
    }

    // A share that is not there any more cannot hold the staging folder: its own path stands in for it.
    const shares = await Promise.all(
        [root, ...request.approvedFolders].map(async (folder) => {
            try {
                return await realpath(folder);
            } catch {
                return folder;
            }
        }),
    );

    if (shares.some((share) => isInside(share, stagingReal))) {
        throw new Error(STAGING_SHARED);
    }

    await quietly(async () => await sweepStaging(request.stagingRoot, now));

    try {
        return await mkdtemp(path.join(request.stagingRoot, "clone-"));
    } catch {
        throw new Error(STAGING_FAILED);
    }
};

/** Clones into `<folderPath>/<directory>`. Resolves when the clone is complete; throws a short phrase for the thread otherwise. */
export const cloneRepo = async (
    request: CloneRequest,
    run: RunGit = runGit,
    env: NodeJS.ProcessEnv = process.env,
    now: () => number = Date.now,
): Promise<void> => {
    const timeLeft = (): number => Math.min(CLONE_TIMEOUT_MS, request.expiresAt - now() - SIGN_MARGIN_MS);
    const tooLate = new Error("the request was too close to its end to clone in time");

    if (timeLeft() <= 0) {
        throw tooLate;
    }

    // A function, not a property read: the signal changes while git runs, which a narrowed read would not see.
    const stopIfCancelled = (): void => {
        if (request.signal?.aborted === true) {
            throw new Error(CANCELLED);
        }
    };

    stopIfCancelled();

    const root = await sharedFolderRoot(request.folderPath);
    const destination = path.join(root, request.directory);

    if (path.dirname(destination) !== root) {
        throw new Error("the clone's folder would not be inside the shared folder");
    }

    try {
        await mkdir(destination);
    } catch (error) {
        throw (error as NodeJS.ErrnoException).code === "EEXIST"
            ? new Error(`a folder named ${request.directory} already exists in the shared folder`)
            : new Error("the clone's folder could not be created in the shared folder");
    }

    let staging = "";

    try {
        staging = await prepareStaging(request, root, now());

        // Setup took time of its own: git gets what the call has left now.
        const left = timeLeft();

        if (left <= 0) {
            throw tooLate;
        }

        // A stop that came while the staging folder was being made: git is not started at all.
        stopIfCancelled();

        const cloned = path.join(staging, request.directory);

        await run(gitArguments(request.url, cloned), gitEnvironment(env), left, request.signal);

        try {
            // A shared folder replaced by a link since the start would take the rename somewhere else.
            if ((await realpath(request.folderPath)) !== root) {
                throw new Error(FOLDER_CHANGED);
            }

            // Last chance to stop, after the last wait before the move: once the clone is renamed into the shared folder it is the person's
            // folder, and a cancel is too late.
            stopIfCancelled();

            await publish(cloned, destination);
        } catch (error) {
            throw MOVE_REFUSALS.has((error as Error).message) ? error : new Error("the clone could not be moved into the shared folder");
        }
    } catch (error) {
        if (staging !== "") {
            await quietly(async () => await rm(staging, { force: true, recursive: true }));
        }

        // The empty folder made above, and only while it is still empty: a folder with files in it is not ours to remove.
        await quietly(async () => await rmdir(destination));

        throw error;
    }

    await quietly(async () => await rm(staging, { force: true, recursive: true }));
};

/** How long a cancel that came before its clone is kept, and how many are kept: every Stop of an ordinary turn arrives here too. */
export const EARLY_CANCEL_MS = 10 * 60_000;
const EARLY_CANCELS_KEPT = 50;

/**
 * The clones running on this computer, by the id of the call that asked for each, so a cancel the backend sends can stop the one it names.
 * A cancel may be delivered before its clone (the two are relayed side by side): it is kept for a short time and met when the clone starts.
 */
export class CloneRuns {
    private readonly running = new Map<string, AbortController>();

    private readonly early = new Map<string, number>();

    private readonly folders = new Map<string, string>();

    public constructor(private readonly now: () => number = Date.now) {}

    /** Starts keeping a clone; its signal is aborted already when its cancel came first. A run given its folder is stopped when that folder's approval goes. */
    public begin(callId: string, folderPath?: string): AbortSignal {
        const controller = new AbortController();

        this.running.set(callId, controller);

        if (folderPath !== undefined) {
            this.folders.set(callId, folderPath);
        }

        if (this.early.delete(callId)) {
            controller.abort();
        }

        return controller.signal;
    }

    /** Whether any clone or commit is under way. */
    public get busy(): boolean {
        return this.running.size > 0;
    }

    /** Whether a run given exactly this folder is under way: what removing the folder must wait for. */
    public isRunningIn(folderPath: string): boolean {
        return [...this.folders].some(([callId, folder]) => folder === folderPath && this.running.has(callId));
    }

    /** The clone ended, whichever way. */
    public end(callId: string): void {
        this.running.delete(callId);
        this.folders.delete(callId);
    }

    /**
     * Stops every run that was given a folder this list no longer holds: the approval for it was withdrawn while the run was under way.
     * A git step already finished is not undone; the steps that have not started do not start.
     */
    public abortOutside(approvedFolders: ReadonlyArray<string>): void {
        for (const [callId, folderPath] of this.folders) {
            if (!approvedFolders.includes(folderPath)) {
                this.running.get(callId)?.abort();
            }
        }
    }

    /** Stops every clone and commit that is running: the pairing they were asked under is going away, or the app is quitting. */
    public abortAll(): void {
        for (const controller of this.running.values()) {
            controller.abort();
        }
    }

    /** Stops the clone this call id names, or remembers the id for a clone that has not started yet. An id that is no clone costs nothing but a slot. */
    public cancel(callId: string): void {
        const running = this.running.get(callId);

        if (running !== undefined) {
            running.abort();

            return;
        }

        const now = this.now();

        // Asked again, it is the newest: a repeat does not take a slot, and does not let the oldest other one be pushed out.
        this.early.delete(callId);

        for (const [id, at] of this.early) {
            if (now - at > EARLY_CANCEL_MS) {
                this.early.delete(id);
            }
        }

        if (this.early.size >= EARLY_CANCELS_KEPT) {
            this.early.delete(this.early.keys().next().value as string);
        }

        this.early.set(callId, now);
    }
}
