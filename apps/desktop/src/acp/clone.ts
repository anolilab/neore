/**
 * Carries out `acp_clone`: fetches a repository into a NEW folder inside a folder the person shared.
 *
 * The core decided what may be done (`device-core/src/acp_clone.rs`): the folder path is the person's own approval, the
 * address is https on a short host list, and the folder name comes from the repository. This only runs git, with
 * nothing that could ask for a password and nothing that could reach another protocol. A private repository clones
 * only if the person's own git credentials already allow it; none is sent from here or from the backend.
 *
 * The folder is made here, with `mkdir`, which fails when anything is there already (a file, a folder or a link), so an
 * existing project is never written into and a link planted in the name is never followed. A failed or cut-off clone
 * removes the folder this call made and nothing else.
 */
import { execFile } from "node:child_process";
import { lstat, mkdir, realpath, rm } from "node:fs/promises";
import path from "node:path";

/** The longest a clone may take, whatever the call allows. */
export const CLONE_TIMEOUT_MS = 4 * 60_000;
/** Left before the call's expiry for the core to sign the result: it checks the envelope again, and an expired one gets no signature. */
export const SIGN_MARGIN_MS = 15_000;

export interface CloneRequest {
    /** The new folder's name, already checked by the core. */
    directory: string;
    /** When the signed call expires, in epoch milliseconds: the clone ends before it, or it is not started. */
    expiresAt: number;
    /** The shared folder the new one goes in, from the person's approval. */
    folderPath: string;
    /** `https://<host>/<owner>/<name>.git`, already checked by the core. */
    url: string;
}

/** Runs git with these arguments and environment; tests swap it. Rejects with a fixed phrase; git's own output is not passed on. */
export type RunGit = (args: ReadonlyArray<string>, env: NodeJS.ProcessEnv, timeoutMs: number) => Promise<void>;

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
    // No hook from the computer's own templates or hooks path runs for a clone the backend asked for, and a redirect from the named host is not followed.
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

/** The environment git runs in: the person's own, with every `GIT_*` variable dropped (one can move the repository, the work tree or the config) and every way git has of asking for a secret turned off. */
export const gitEnvironment = (base: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
    const kept = Object.entries(base).filter(([name]) => !name.toUpperCase().startsWith("GIT_"));

    // git-lfs has its own HTTP client, which `protocol.allow` does not govern, and a repository's `.lfsconfig` can name any address: the
    // large files stay pointers, so a clone never reaches past the host that was named.
    return { ...Object.fromEntries(kept), GIT_ASKPASS: "", GIT_LFS_SKIP_SMUDGE: "1", GIT_TERMINAL_PROMPT: "0", SSH_ASKPASS: "" };
};

export const runGit: RunGit = async (args, env, timeoutMs) =>
    await new Promise<void>((resolve, reject) => {
        // `git` is the person's own, found on their PATH like the agents they run; the arguments are fixed flags and a checked address.
        // eslint-disable-next-line sonarjs/no-os-command-from-path
        execFile("git", [...args], { env, killSignal: "SIGKILL", maxBuffer: 64 * 1024, timeout: timeoutMs, windowsHide: true }, (error) => {
            if (error === null) {
                resolve();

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

            // Git's own lines can quote a local path, and the signed answer is stored by the backend: the reason stays on this computer.
            reject(new Error("git could not clone the repository"));
        });
    });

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

    let made;

    try {
        made = await lstat(destination, { bigint: true });
    } catch {
        throw new Error("the clone's folder could not be created in the shared folder");
    }

    try {
        // Setup took time of its own: git gets what the call has left now.
        const left = timeLeft();

        if (left <= 0) {
            throw tooLate;
        }

        await run(gitArguments(request.url, destination), gitEnvironment(env), left);
    } catch (error) {
        try {
            // Only the folder made above, and only while the name still points at it: another folder put there since is not ours to remove.
            // An inode number can be handed out again at once, so the creation time is part of the identity where the filesystem keeps one.
            const current = await lstat(destination, { bigint: true });

            if (current.ino === made.ino && current.dev === made.dev && current.birthtimeNs === made.birthtimeNs) {
                await rm(destination, { force: true, recursive: true });
            }
        } catch {
            // Git's reason is the answer. A failed removal (a file still open on Windows) would put a local path in its place.
        }

        throw error;
    }
};
