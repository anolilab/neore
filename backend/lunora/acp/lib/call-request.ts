/** The request an `acp_permission_answer` or `acp_answer` call answers, from its stored input (cleared once the call ends). */
export const requestOf = (input: string): string | undefined => {
    try {
        const { requestId } = JSON.parse(input) as { requestId?: unknown };

        return typeof requestId === "string" ? requestId : undefined;
    } catch {
        return undefined;
    }
};

/** Whether an `acp_answer` call's input carries this very answer: the same action and, for an accept, the same values in the same order (a card sends the form's). */
export const isSameAnswer = (input: string, action: "accept" | "decline", answers: ReadonlyArray<unknown>): boolean => {
    try {
        const queued = JSON.parse(input) as { action?: unknown; answers?: unknown };

        return queued.action === action && (action === "decline" || JSON.stringify(queued.answers) === JSON.stringify(answers));
    } catch {
        return false;
    }
};

/** The option an `acp_permission_answer` call's input names; undefined for a decline that names none, or an input already cleared. */
export const optionOf = (input: string): string | undefined => {
    try {
        const { optionId } = JSON.parse(input) as { optionId?: unknown };

        return typeof optionId === "string" ? optionId : undefined;
    } catch {
        return undefined;
    }
};
