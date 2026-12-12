/**
 * A prompt was refused BEFORE it was handed to the agent, for a reason that is not the fork hold (the agent was no longer idle, the hooks
 * approval no longer covers it). The prompt certainly did not go: whoever reserved a rate-limit mark for it puts the mark back. Any other
 * failure of a send may have reached the agent, so its marks stay.
 */
export class PromptNotSentError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = "PromptNotSentError";
    }
}
