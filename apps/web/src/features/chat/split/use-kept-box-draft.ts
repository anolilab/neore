import { useEffect, useEffectEvent, useState } from "react";

import { draftGeneration, saveWorkerDraft } from "./composer-drafts";

/**
 * Keeps what is in a thread's message box when the box goes (another thread is opened, another pane takes focus), for the next box of that
 * thread to start with (`peekWorkerDraft`). For the composers that hold their text themselves: the coding agent's and a worker's. `read`
 * answers the whole draft as text, its chips as the text they stand for. A box that outlives its account keeps nothing for the next one.
 */
export const useKeptBoxDraft = (threadId: string, read: () => string): void => {
    const [generation] = useState(() => draftGeneration());
    const readNow = useEffectEvent(read);

    useEffect(
        () => () => {
            if (draftGeneration() === generation) {
                saveWorkerDraft(threadId, readNow());
            }
        },
        [generation, threadId],
    );
};
