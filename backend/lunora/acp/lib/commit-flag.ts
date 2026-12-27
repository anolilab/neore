import type { LunoraFlags } from "@lunora/flags";

/** The PostHog flag that shows the direct "commit and open a pull request" action, per account. Off unless it is turned on. */
export const DIRECT_COMMIT_FLAG = "direct-commit-pr";

/** The flag for `userId`, named outright (the caller's own, never from arguments): `false` for anything it cannot tell. */
export const readDirectCommitFlag = async (flags: Pick<LunoraFlags, "boolean">, userId: string): Promise<boolean> => {
    try {
        return await flags.boolean(DIRECT_COMMIT_FLAG, false, { targetingKey: userId });
    } catch {
        return false;
    }
};
