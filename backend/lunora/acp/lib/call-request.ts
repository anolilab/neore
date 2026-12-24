/** The request an `acp_permission_answer` or `acp_answer` call answers, from its stored input (cleared once the call ends). */
export const requestOf = (input: string): string | undefined => {
    try {
        const { requestId } = JSON.parse(input) as { requestId?: unknown };

        return typeof requestId === "string" ? requestId : undefined;
    } catch {
        return undefined;
    }
};
