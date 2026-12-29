/** The model a chat was started for, and why a start that names one can end over it. How the session is put on it: `start-model-taker.ts`. */

/** One value of one of the agent's options, by the ids the agent gave them (`StartModel` in `acp_call.rs`). */
export interface StartModel {
    optionId: string;
    valueId: string;
}

const WORDS = {
    gone: "The agent does not offer the model this chat was started for. Nothing was sent to it.",
    refused: "The agent did not take the model this chat was started for. Nothing was sent to it.",
    unanswered: "The agent did not answer when it was asked for the model this chat was started for. Nothing was sent to it.",
    unconfirmed: "The agent did not confirm that it is on the model this chat was started for. Nothing was sent to it.",
    unlisted: "The agent did not list its models, so it could not be put on the one this chat was started for. Nothing was sent to it.",
} as const;

/** The start ended because the agent is not known to be on the chosen model. The words are the app's own: the agent's can quote its environment. */
export class StartModelError extends Error {
    public readonly problem: keyof typeof WORDS;

    public constructor(problem: keyof typeof WORDS) {
        super(WORDS[problem]);
        this.name = "StartModelError";
        this.problem = problem;
    }
}
