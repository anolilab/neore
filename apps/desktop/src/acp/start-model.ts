/**
 * The model a chat was started for. The agent opens its session on a model of its own, and only then can another be set: a start that names one takes it before
 * the session is said to be open, so no prompt, from the web or typed here, leaves on another model.
 */

/** One value of one of the agent's options, by the ids the agent gave them (`StartModel` in `acp_call.rs`). */
export interface StartModel {
    optionId: string;
    valueId: string;
}

const WORDS = {
    gone: "The agent does not offer the model this chat was started for. Nothing was sent to it.",
    refused: "The agent did not take the model this chat was started for. Nothing was sent to it.",
} as const;

/** The start ended because the agent is not on the chosen model. The words are the app's own: the agent's can quote its environment. */
export class StartModelError extends Error {
    public readonly problem: keyof typeof WORDS;

    public constructor(problem: keyof typeof WORDS) {
        super(WORDS[problem]);
        this.name = "StartModelError";
        this.problem = problem;
    }
}
