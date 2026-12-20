import type { useLingui } from "@lingui/react/macro";

/** `error.data.code` of a start the backend refused because the computer cannot make the thread's worktree (`WORKTREE_UNAVAILABLE_CODE`). */
export const WORKTREE_UNAVAILABLE_CODE = "WORKTREE_UNAVAILABLE";

/**
 * What to tell the person when a start was refused: the worktree refusal in their language (the backend's own sentence is English), any other
 * refusal as the backend worded it.
 */
export const startRefusalText = (error: unknown, t: ReturnType<typeof useLingui>["t"]): string => {
    const { data, message } = (typeof error === "object" && error !== null ? error : {}) as { data?: { code?: unknown }; message?: unknown };

    if (data?.code === WORKTREE_UNAVAILABLE_CODE) {
        return t`That computer cannot run this thread in its own worktree. Update the Neore app on it, or start the thread from a computer that can.`;
    }

    return typeof message === "string" ? message : t`The agent could not be started on that computer.`;
};
