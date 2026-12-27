/**
 * Custom error classes for the AI Chat application
 * Provides structured error handling with specific error types
 */

import { ContentError } from "./content-error";

/** Which text of the improver was too long: what the person typed, a system prompt, or the last version kept for another round. */
export type PromptSubject = "previous" | "prompt" | "system";

/** The names of the texts in the English messages kept for logs. */
export const PROMPT_SUBJECT_NAMES: Record<PromptSubject, string> = { previous: "Previous prompt", prompt: "Prompt", system: "System prompt" };

/**
 * A prompt past the most the improver takes. The English message is for logs; `ErrorUtilities.getUserMessageDescriptor` words it for the
 * person from `subject` and `maxChars`.
 */
export class PromptTooLongError extends ContentError {
    public readonly maxChars: number;

    public readonly subject: PromptSubject;

    constructor(subject: PromptSubject, maxChars: number) {
        super(`${PROMPT_SUBJECT_NAMES[subject]} is too long. Please keep it under ${maxChars.toLocaleString()} characters.`, "prompt");
        this.maxChars = maxChars;
        this.subject = subject;
    }
}
