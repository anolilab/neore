import type { PromptOrigin } from "../validators";

/** An origin as a call, a turn and a message keep it: without what belongs to one call alone. */
export const storedOrigin = ({ id, kind, name, source }: PromptOrigin): PromptOrigin => {
    return { id, kind, name, ...(source !== undefined && { source }) };
};
