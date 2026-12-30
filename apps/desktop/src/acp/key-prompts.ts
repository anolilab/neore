/**
 * Prompts an API key of the person's sent (the call's signed `origin`). Nobody typed them, so the agent must ask the person about what it does for one. The
 * switch is the core's to judge and the agent's mode is judged here (`asking-mode.ts`), both right before the prompt goes out.
 */

/** Why a key's prompt was not handed to the agent, or its turn was cut: fixed words the backend matches (`backend/lunora/acp/validators.ts#vKeyRefusal`), some of them the core's own. */
export const KEY_REFUSALS = ["agent_mode", "agent_mode_left", "key_not_recorded", "key_starts_not_here", "key_starts_off", "key_turns_full"] as const;

export type KeyRefusal = (typeof KEY_REFUSALS)[number];

export const keyRefusalOf = (word: string): KeyRefusal | undefined => KEY_REFUSALS.find((refusal) => refusal === word);

/** What a call an API key made carries besides its command, as the core judged it (`KeyCall` in `acp_call.rs`). */
export interface KeyCall {
    /** The key's name, shown to the person. */
    name: string;
    /** Of a start: the key makes the chat. Believed only of one that asks for no saved session, so it never says anything of a chat that is there. */
    startsChat: boolean;
    switchId: string;
}

/** A key's prompt on its way to the agent. */
export interface KeyPrompt {
    /** Whether the person's switch still is the one the call was signed under. */
    isAllowed: () => boolean;

    /**
     * The last step before the agent gets the prompt: the core judges the switch once more and, in the same step, notes the prompt on disk by the agent's own
     * id of the session and marks the session. Answers why the prompt must stay, or undefined when it may leave.
     */
    leaves: (nativeSessionId: string) => KeyRefusal | undefined;
    name: string;
}

/** The most turns of API keys that run or wait on this computer at once. The backend holds the same number (`MAX_KEY_TURNS_PER_DEVICE`, whose test reads this). */
export const MAX_KEY_TURNS = 3;

/** What the person and the caller read: the agent and the mode to choose, and nothing else of the chat. */
export const refusalWords = (refusal: KeyRefusal, { agentLabel, askingMode }: { agentLabel: string; askingMode?: string }): string => {
    switch (refusal) {
        case "agent_mode": {
            return askingMode === undefined
                ? `Neore does not know in which mode ${agentLabel} asks you first, so a message from an API key was not sent. Send it from the app.`
                : `${agentLabel} is in a mode in which it does not ask you first, so a message from an API key was not sent. Choose the mode ${askingMode} for this chat in the Neore window on the computer, then send again.`;
        }
        case "agent_mode_left": {
            return `${agentLabel} left the mode in which it asks you first while it worked on a message from an API key, so it was stopped. What it did until then stays.`;
        }
        case "key_not_recorded": {
            return "This computer could not note that the message came from an API key, so it was not sent.";
        }
        case "key_starts_not_here": {
            return "API keys cannot start agents on that machine.";
        }
        case "key_turns_full": {
            return `At most ${String(MAX_KEY_TURNS)} messages from API keys run on one computer at once.`;
        }
        default: {
            return "Starts from API keys are switched off on this computer, so the message was not sent.";
        }
    }
};
