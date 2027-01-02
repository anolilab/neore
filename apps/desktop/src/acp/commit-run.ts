import type { GitResult } from "./commit";

/**
 * `untilDeadline`: a step that runs hooks or sends data gets all the time left, since cutting it off can leave a lock or a half push, and may print as much as it
 * likes, for the same reason. Its output is not read.
 */
export type Run = (args: ReadonlyArray<string>, options?: RunOptions) => Promise<GitResult>;

export interface RunOptions {
    /** The index the step reads and writes, in place of the repository's own. */
    indexFile?: string;
    /** The most output this step may print; defaults to the 1 MiB every step may print. */
    maxOutputBytes?: number;
    untilDeadline?: boolean;
}

/** The exit code of one git step. */
export const exitOf = async (run: Run, args: ReadonlyArray<string>, options?: RunOptions): Promise<number> => {
    const result = await run(args, options);

    return result.code;
};
