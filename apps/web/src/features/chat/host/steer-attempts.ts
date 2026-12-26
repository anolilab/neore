/**
 * The request id of a message sent into the turn that runs ("Add to this turn"). `/hosts/send` treats a repeated id as the same message, so a retry of the
 * same text after a lost answer or a timeout is not a second instruction to the agent: the id is kept for the text until an answer settles it (taken, or
 * refused for a reason that is not the network's). Its own id space: the text that goes out as an ordinary message when no turn runs has the ids of
 * `direct-sends.ts`, so neither reads as a duplicate of the other, and the same words sent again on purpose after they were taken get a new id.
 */
const ids = new Map<string, string>();

const keyOf = (threadId: string, text: string): string => `${threadId}\n${text}`;

/** The id for sending `text` into the thread's running turn: the one an earlier unanswered try used, else a new one. */
export const steerRequestId = (threadId: string, text: string): string => {
    const key = keyOf(threadId, text);
    const known = ids.get(key);

    if (known !== undefined) {
        return known;
    }

    const id = crypto.randomUUID();

    ids.set(key, id);

    return id;
};

/** The words were taken, or refused for good: the next send of them is a new message. */
export const settleSteerRequest = (threadId: string, text: string): void => {
    ids.delete(keyOf(threadId, text));
};
