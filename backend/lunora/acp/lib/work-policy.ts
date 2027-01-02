/**
 * Which work nobody typed a question is about. "Continue" after an API key's work asks whether the agent would go on with anything nobody typed
 * ({@link ANY_UNTYPED}: the computer then holds it to the mode in which it asks); Codex asks only for a key's ({@link KEYS_ONLY}), since it goes on with none of that
 * (`codex-keys.ts`). The two differ in a few named things, and the walks in `untyped-work.ts` and `source-chat.ts` ask the policy instead of a mode.
 */
import { agentSwitchOf } from "../../agent/agent-switch-logic";
import { carriesOthersAppText, isKeyPrompt, isStrangersPrompt, promptOriginOf } from "../../chat/lib/attached-text";
import type { Doc } from "../../_generated/dataModel";

type Message = Parameters<typeof isKeyPrompt>[0] & Parameters<typeof isStrangersPrompt>[0] & Parameters<typeof promptOriginOf>[0];

/** A prompt nobody typed: a stranger's, or one the app wrote, such as a webhook's or the run of a task an API key made. A task the person wrote is theirs. */
const isUntyped = (message: Parameters<typeof isStrangersPrompt>[0]): boolean => isStrangersPrompt(message) || carriesOthersAppText(message);

export interface WorkPolicy {
    /** Whether a chat imported from elsewhere counts as work nobody typed here. No key can make an import, and counting each would keep every imported chat from Codex. */
    countsImport: boolean;
    /** Whether a saved row of a chat this one was made from holds that work. What a divider says was handed over names no sender, so only a policy for any work reads it. */
    holdsWork: (row: Doc<"messages">) => boolean;
    /** Whether such a prompt is the work asked for. */
    isAsked: (message: Message) => boolean;
    /** Whether a prompt that was written elsewhere than by the person at the keyboard is a judgement to be made here (`isAsked`), not skipped over. */
    isJudged: (message: Message) => boolean;
    /**
     * Whether what was saved of work that was handed on (the session's `originPrompted`, a row's `untypedWork`) stands for it. Those marks say that work was nobody's typing,
     * not whose, so a policy for a key's work looks past them to the prompt itself.
     */
    trustsMarks: boolean;
}

export const ANY_UNTYPED: WorkPolicy = {
    countsImport: true,
    holdsWork: (row) => isUntyped(row.message as Parameters<typeof isUntyped>[0]) || agentSwitchOf(row)?.originPrompted === true,
    isAsked: () => true,
    isJudged: (message) => promptOriginOf(message) !== undefined,
    trustsMarks: true,
};

export const KEYS_ONLY: WorkPolicy = {
    countsImport: false,
    holdsWork: (row) => isKeyPrompt(row.message as Parameters<typeof isKeyPrompt>[0]),
    isAsked: (message) => isKeyPrompt(message),
    isJudged: (message) => promptOriginOf(message) !== undefined || isKeyPrompt(message),
    trustsMarks: false,
};
