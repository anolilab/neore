import type { I18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";

/** `error.data.code` of a start the backend refused because the computer cannot make the thread's worktree (`WORKTREE_UNAVAILABLE_CODE`). */
export const WORKTREE_UNAVAILABLE_CODE = "WORKTREE_UNAVAILABLE";

/** The client's own code of a call it did not make, or could not finish, for want of a connection. */
export const OFFLINE_CODE = "OFFLINE_NOT_QUEUED";

const OFFLINE = msg`You are offline. Reconnect and try again.`;
const START_FAILED = msg`The agent could not be started on that computer.`;

/**
 * Every code the backend refuses a start with (`HOST_START_CODES` and the two beside it in `backend/lunora/acp/lib/`), of one agent or of several, in the
 * person's language: the backend's own sentence is English.
 */
const REFUSALS: ReadonlyMap<string, ReturnType<typeof msg>> = new Map([
    ["HOST_START_BUSY", msg`Your computer is busy. Try again in a moment.`],
    ["HOST_START_EMPTY", msg`Write a message first.`],
    ["HOST_START_FAILED", START_FAILED],
    ["HOST_START_FAN_OUT_FULL", msg`One message can go to three agents at most.`],
    ["HOST_START_LEFT_ORGANIZATION", msg`You are no longer a member of that organization, so no agent can run for it.`],
    ["HOST_START_MODEL_UNKNOWN", msg`That agent does not offer this model on that computer any more. Choose another one.`],
    ["HOST_START_NO_WORKTREES_HERE", msg`Several agents can only be started on a computer with the Neore desktop app, not on a server.`],
    ["HOST_START_NOT_ALLOWED", msg`Your organization does not allow agents on your computer.`],
    ["HOST_START_NOT_APPROVED", msg`That agent is not approved for that folder. Approve it in the Neore desktop app on that computer first.`],
    ["HOST_START_OFFLINE", msg`Your computer is offline. Open Neore on it and try again.`],
    ["HOST_START_OUT_OF_SCOPE", msg`That computer may not be used for this project. Change which projects it may be used in, in its settings.`],
    ["HOST_START_OUTDATED", msg`Neore on your computer is out of date. Update it, then try again.`],
    ["HOST_START_RATE_LIMITED", msg`You are sending too fast. Wait a moment.`],
    ["HOST_START_TOO_LARGE", msg`That message is too long to send from here.`],
    ["HOST_START_WORKTREES_OFF", msg`Worktrees are off for that folder. Turn them on under Folder features, in the Neore desktop app on that computer.`],
    ["TOO_MANY_REQUESTS", msg`You are sending too fast. Wait a moment.`],
    [
        WORKTREE_UNAVAILABLE_CODE,
        msg`That computer cannot run this chat in its own worktree. Update the Neore app on it, or start the chat from a computer that can.`,
    ],
]);

/** The codes this list words, so a test can pin them to the backend's. */
export const WORDED_START_CODES: ReadonlyArray<string> = [...REFUSALS.keys()];

/** What to tell the person when a start was refused: by its code, else as the backend worded it. */
export const startRefusalText = (error: unknown, i18n: Pick<I18n, "_">): string => {
    const { code, data, message } = (typeof error === "object" && error !== null ? error : {}) as {
        code?: unknown;
        data?: { code?: unknown };
        message?: unknown;
    };

    if (code === OFFLINE_CODE) {
        return i18n._(OFFLINE);
    }

    const known = typeof data?.code === "string" ? REFUSALS.get(data.code) : undefined;

    if (known !== undefined) {
        return i18n._(known);
    }

    return typeof message === "string" ? message : i18n._(START_FAILED);
};

/** Why a folder cannot take several agents, as the device list says it (`worktreeRefusal`): the words its refused start has. */
export const folderRefusalText = (refusal: "outdated" | "unsupported" | "worktrees_off", i18n: Pick<I18n, "_">): string => {
    const codes = { outdated: "HOST_START_OUTDATED", unsupported: "HOST_START_NO_WORKTREES_HERE", worktrees_off: "HOST_START_WORKTREES_OFF" } as const;

    return i18n._(REFUSALS.get(codes[refusal]) ?? START_FAILED);
};
