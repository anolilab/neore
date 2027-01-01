/**
 * What git says of a worktree, for the rules of a run nobody is there for (`packages/device-core/src/request_rules/git.rs`, which reads it). Only fetched here: the core
 * runs no git, and nothing is judged on this side. Read before the agent starts and once more before the prompt.
 */
import type { Git } from "./commit";
import { isolatedGitEnvironment, runGitCommand } from "./commit";

/** As git printed it: `GitOutput` in the core. */
export interface WorktreeGit {
    config: string;
    folders: string;
    index: string;
}

/** A start and a prompt wait for it. */
const TIMEOUT_MS = 10_000;
/** The index of a repository with well over a hundred thousand files. */
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024;

/**
 * What the git on `gitPath` says in `folder`, or undefined when it did not say all of it. Never throws. `gitPath` is the `PATH` of the person's terminal, as the core knows it
 * (`unattendedGitPathAsync`): an app from the Dock finds another git, which reads another file of settings for the whole computer.
 */
export const readWorktreeGit = async (
    folder: string,
    gitPath: string,
    { base = process.env, git = runGitCommand }: { base?: NodeJS.ProcessEnv; git?: Git } = {},
): Promise<WorktreeGit | undefined> => {
    // Windows spells it `Path`, and only one of the two may be left.
    const others = Object.fromEntries(Object.entries(base).filter(([name]) => name.toUpperCase() !== "PATH"));
    // Without any `GIT_*`: whether the person's own git is told more than this one is for the core to say (`request_rules/environment.rs`).
    const env = isolatedGitEnvironment({ ...others, PATH: gitPath }, process.platform);
    const ask = async (args: ReadonlyArray<string>): Promise<string> => {
        const { code, stdout } = await git(args, { cwd: folder, env, maxOutputBytes: MAX_OUTPUT_BYTES, timeoutMs: TIMEOUT_MS });

        if (code !== 0) {
            throw new Error(`git ${String(args.at(-1))} failed`);
        }

        return stdout;
    };

    try {
        const [config, folders, index] = await Promise.all([
            // Without a setting of our own beside them: this lists what is set.
            ask(["config", "--list", "--show-scope", "--show-origin", "-z"]),
            ask(["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"]),
            // A repository can name a program that watches its files, which git would start here.
            ask(["-c", "core.fsmonitor=false", "ls-files", "-v", "-s", "-z"]),
        ]);

        return { config, folders, index };
    } catch {
        return undefined;
    }
};
