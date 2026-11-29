/**
 * Carries out `acp_clone`: fetches a public repository into a NEW folder inside a folder the person shared.
 *
 * The core decided what may be done (`device-core/src/acp_clone.rs`): the folder path is the person's own approval, the
 * address is https on a short host list, and the folder name comes from the repository. This only runs git, with
 * nothing that could ask for a password and nothing that could reach another protocol.
 *
 * The folder is made here, with `mkdir`, which fails when anything is there already (a file, a folder or a link), so an
 * existing project is never written into and a link planted in the name is never followed. A failed or cut-off clone
 * removes the folder this call made and nothing else.
 */
import { execFile } from "node:child_process";
import { lstat, mkdir, realpath, rm } from "node:fs/promises";
import path from "node:path";

/** The longest a clone may take; the backend's call lives five minutes. */
export const CLONE_TIMEOUT_MS = 4 * 60_000;

export interface CloneRequest {
    /** The new folder's name, already checked by the core. */
    directory: string;
    /** The shared folder the new one goes in, from the person's approval. */
    folderPath: string;
    /** `https://<host>/<owner>/<name>.git`, already checked by the core. */
    url: string;
}

/** Runs git with these arguments and environment; tests swap it. Rejects with the process's message and stderr. */
export type RunGit = (args: ReadonlyArray<string>, env: NodeJS.ProcessEnv, timeoutMs: number) => Promise<void>;

/** Flags that keep a clone to what was asked: https only, no prompt for a credential, no helper that could supply one, no submodules. */
export const gitArguments = (url: string, destination: string): string[] => [
    "-c",
    "protocol.allow=never",
    "-c",
    "protocol.https.allow=always",
    "-c",
    "credential.helper=",
    "-c",
    "core.fsmonitor=false",
    "clone",
    "--quiet",
    "--no-recurse-submodules",
    "--",
    url,
    destination,
];

const REDIRECTING: ReadonlySet<string> = new Set(["GIT_EXEC_PATH", "GIT_PROXY_COMMAND", "GIT_SSH", "GIT_SSH_COMMAND"]);

/** The environment git runs in: the person's own, with every way git has of asking for a secret turned off. */
export const gitEnvironment = (base: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
    // A variable that redirects git's config or its transport is not the person's request for this clone.
    const kept = Object.entries(base).filter(([name]) => !name.startsWith("GIT_CONFIG") && !REDIRECTING.has(name));

    return { ...Object.fromEntries(kept), GIT_ASKPASS: "", GIT_TERMINAL_PROMPT: "0", SSH_ASKPASS: "" };
};

export const runGit: RunGit = async (args, env, timeoutMs) =>
    await new Promise<void>((resolve, reject) => {
        // `git` is the person's own, found on their PATH like the agents they run; the arguments are fixed flags and a checked address.
        // eslint-disable-next-line sonarjs/no-os-command-from-path
        execFile("git", [...args], { env, killSignal: "SIGKILL", maxBuffer: 64 * 1024, timeout: timeoutMs, windowsHide: true }, (error, _stdout, stderr) => {
            if (error === null) {
                resolve();

                return;
            }

            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                reject(new Error("git is not installed on this computer"));

                return;
            }

            // The address was checked and carries no credential; the last lines are git's own reason.
            const reason = stderr.trim().split("\n").slice(-2).join(" ").slice(0, 160);

            reject(new Error(`git could not clone the repository${reason === "" ? "" : `: ${reason}`}`));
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
export const cloneRepo = async (request: CloneRequest, run: RunGit = runGit, env: NodeJS.ProcessEnv = process.env): Promise<void> => {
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

    try {
        await run(gitArguments(request.url, destination), gitEnvironment(env), CLONE_TIMEOUT_MS);
    } catch (error) {
        // Only the folder made above: it was empty when git started, and git wrote only into it.
        await rm(destination, { force: true, recursive: true });

        throw error;
    }
};
