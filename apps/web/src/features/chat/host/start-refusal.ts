import type { I18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";

/** `error.data.code` of a start the backend refused because the computer cannot make the thread's worktree (`WORKTREE_UNAVAILABLE_CODE`). */
export const WORKTREE_UNAVAILABLE_CODE = "WORKTREE_UNAVAILABLE";

const WORKTREE_UNAVAILABLE = msg`That computer cannot run this thread in its own worktree. Update the Neore app on it, or start the thread from a computer that can.`;
const START_FAILED = msg`The agent could not be started on that computer.`;

/**
 * What to tell the person when a start was refused: the worktree refusal in their language (the backend's own sentence is English), any other
 * refusal as the backend worded it.
 */
export const startRefusalText = (error: unknown, i18n: Pick<I18n, "_">): string => {
    const { data, message } = (typeof error === "object" && error !== null ? error : {}) as { data?: { code?: unknown }; message?: unknown };

    if (data?.code === WORKTREE_UNAVAILABLE_CODE) {
        return i18n._(WORKTREE_UNAVAILABLE);
    }

    return typeof message === "string" ? message : i18n._(START_FAILED);
};
