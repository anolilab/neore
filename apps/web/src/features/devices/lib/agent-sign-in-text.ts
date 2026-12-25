import type { I18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";

/** `error.data.code` of the refusals `devices/auth.ts` makes (`AGENT_SIGN_IN_REFUSALS`). */
const REFUSALS = {
    AGENT_UNCHECKED: msg`Check the agent first, then start the sign-in.`,
    DEVICE_BUSY: msg`This computer is busy. Try again in a moment.`,
    DEVICE_OFFLINE: msg`This computer is offline.`,
    DEVICE_OUTDATED: msg`Update the Neore app on this computer to sign in from here.`,
    METHOD_NOT_REMOTE: msg`That sign-in is finished on the computer itself.`,
    SIGN_IN_OFF: msg`Signing in from other devices is switched off on this computer. Turn it on in the Neore app there.`,
    SIGN_IN_RUNNING: msg`A sign-in is already running on this computer.`,
} as const;

const FAILED = msg`That did not work. Try again.`;

/** What to tell the person about an agent the computer was never asked about: no sign-in method is known until it is checked. */
export const uncheckedAgentText = (i18n: Pick<I18n, "_">): string => i18n._(REFUSALS.AGENT_UNCHECKED);

/** What to tell the person when a sign-in request was refused, in their language (the backend's own sentences are English). */
export const signInRefusalText = (error: unknown, i18n: Pick<I18n, "_">): string => {
    const code = ((typeof error === "object" && error !== null ? error : {}) as { data?: { code?: unknown } }).data?.code;
    const known = typeof code === "string" && Object.hasOwn(REFUSALS, code) ? REFUSALS[code as keyof typeof REFUSALS] : undefined;

    return i18n._(known ?? FAILED);
};

/** Why a sign-in ended, from the fixed words the computer and the backend give (never text the agent wrote). */
const ENDS = {
    agent_error: msg`The agent could not finish the sign-in. Its own message is on the computer.`,
    busy: msg`A sign-in is already running on this computer.`,
    cancelled: msg`The sign-in was cancelled.`,
    cannot_sign_out: msg`This agent cannot be signed out from Neore. Use the agent's own sign-out on the computer.`,
    failed: msg`That did not work. Try again.`,
    gone: msg`That sign-in is no longer running.`,
    link_refused: msg`The agent offered a sign-in link that is not a plain https address, so it was not shown.`,
    no_link: msg`The agent sent no sign-in link. Sign in on the computer instead.`,
    not_remote: msg`This sign-in method is finished on the computer itself.`,
    not_signed_in: msg`The sign-in finished but the agent still shows no account.`,
    switched_off: msg`Signing in from other devices was switched off on the computer.`,
    timed_out: msg`The sign-in took too long and was stopped.`,
    unreachable: msg`The computer did not answer.`,
    unreadable: msg`The computer's answer could not be read.`,
} as const;

/** A fixed reason word as a sentence; a word this version does not know reads as a plain failure. */
export const signInEndText = (reason: string | undefined, i18n: Pick<I18n, "_">): string =>
    i18n._(reason !== undefined && Object.hasOwn(ENDS, reason) ? ENDS[reason as keyof typeof ENDS] : FAILED);

/** The host of a link and the link itself, only for a plain `https` address; anything else is not offered as a link. */
export const safeSignInLink = (raw: string): { host: string; href: string } | undefined => {
    try {
        const url = new URL(raw);

        return url.protocol === "https:" && url.username === "" && url.password === "" ? { host: url.hostname, href: url.href } : undefined;
    } catch {
        return undefined;
    }
};

/** Copies the agent's words beside a link. A refused write (no permission, no clipboard) is left alone: the words stay on screen. */
export const copySignInText = async (text: string): Promise<void> => {
    try {
        await navigator.clipboard.writeText(text);
    } catch {
        // Nothing to do: the person can select the words.
    }
};
