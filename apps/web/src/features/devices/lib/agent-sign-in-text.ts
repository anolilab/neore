import type { I18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import type { AgentSignInEndReason, AgentSignInRefusalCode, SignInRowHint } from "@neore/client-runtime";
import { agentSignInEndReason, agentSignInRefusalCode } from "@neore/client-runtime";

/** The sentence of each refusal `devices/auth.ts` makes; the codes are the shared list, so a new one cannot be left without words. */
const REFUSALS = {
    AGENT_UNCHECKED: msg`Check the agent first, then start the sign-in.`,
    DEVICE_BUSY: msg`This computer is busy. Try again in a moment.`,
    DEVICE_OFFLINE: msg`This computer is offline.`,
    DEVICE_OUTDATED: msg`Update the Neore app on this computer to sign in from here.`,
    METHOD_NOT_REMOTE: msg`That sign-in is finished on the computer itself.`,
    SIGN_IN_OFF: msg`Signing in from other devices is switched off on this computer. Turn it on in the Neore app there.`,
    SIGN_IN_RUNNING: msg`A sign-in is already running on this computer.`,
} satisfies Record<AgentSignInRefusalCode, ReturnType<typeof msg>>;

const FAILED = msg`That did not work. Try again.`;

/** What to tell the person about an agent the computer was never asked about: no sign-in method is known until it is checked. */
const uncheckedAgentText = (i18n: Pick<I18n, "_">): string => i18n._(REFUSALS.AGENT_UNCHECKED);

/** What to tell the person when a sign-in request was refused, in their language (the backend's own sentences are English). */
export const signInRefusalText = (error: unknown, i18n: Pick<I18n, "_">): string => {
    const code = agentSignInRefusalCode(error);

    return i18n._(code === undefined ? FAILED : REFUSALS[code]);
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
    no_link: msg`The agent sent no sign-in link within about 30 seconds, so the sign-in was stopped. Sign in on the computer instead.`,
    not_remote: msg`This sign-in method is finished on the computer itself.`,
    not_signed_in: msg`The sign-in finished but the agent still shows no account.`,
    switched_off: msg`Signing in from other devices was switched off on the computer.`,
    timed_out: msg`The sign-in took too long and was stopped.`,
    unreachable: msg`The computer did not answer.`,
    unreadable: msg`The computer's answer could not be read.`,
} satisfies Record<AgentSignInEndReason, ReturnType<typeof msg>>;

/** A fixed reason word as a sentence; a word this version does not know reads as a plain failure. */
export const signInEndText = (reason: string | undefined, i18n: Pick<I18n, "_">): string => {
    const known = agentSignInEndReason(reason);

    return i18n._(known === undefined ? FAILED : ENDS[known]);
};

/** Why a row has no working sign-in button, in one line: fixed sentences chosen by the status data, never anything the agent said. */
export const signInHintText = (hint: SignInRowHint, computer: string, i18n: Pick<I18n, "_">): string => {
    switch (hint) {
        case "offline": {
            return i18n._(msg`${computer} is offline, so nothing can be asked of it right now.`);
        }
        case "other_running": {
            return i18n._(msg`Another sign-in is running on ${computer}. Wait for it to finish, or cancel it.`);
        }
        default: {
            return uncheckedAgentText(i18n);
        }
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
