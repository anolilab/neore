/**
 * Puts the caller's own sensitive terms back into the messages of a shared thread that still hold their placeholders: the rows a
 * collaborator wrote, whose terms live on their own shard (`restoreOwnText`, `restore-own-text.ts`). Each app passes the call
 * (`restore`) because this package never imports the generated `api`. The placeholders stay on screen until the answer arrives, and
 * for good if the call fails: nothing is revealed by leaving them.
 */
import { useEffect, useMemo, useRef, useState } from "react";

import { applyRestored, placeholderStrings, RESTORE_BATCH } from "./restore-own-text";

/** The `restoreOwnText` action: the answers come back in the order of `texts`. */
export type RestoreOwnTexts = (texts: string[]) => Promise<string[]>;

/** What `restore` answered for each of `texts`, asked in batches; a failed batch is left out, so its texts keep their placeholders. */
export const restoreInBatches = async (restore: RestoreOwnTexts, texts: readonly string[]): Promise<Map<string, string>> => {
    const answers = new Map<string, string>();

    for (let from = 0; from < texts.length; from += RESTORE_BATCH) {
        const batch = texts.slice(from, from + RESTORE_BATCH);

        try {
            const restored = await restore(batch);

            for (const [index, text] of batch.entries()) {
                const answer = restored[index];

                if (answer !== undefined) {
                    answers.set(text, answer);
                }
            }
        } catch {
            // The placeholders stay; they hold no term.
        }
    }

    return answers;
};

export const useRestoredOwnText = <MESSAGE>(messages: MESSAGE[], restore: RestoreOwnTexts): MESSAGE[] => {
    const [restored, setRestored] = useState<ReadonlyMap<string, string>>(() => new Map());
    // Asked once per string, answered or not: a failed call is not repeated on every render.
    const asked = useRef(new Set<string>());
    const wanted = useMemo(() => placeholderStrings(messages), [messages]);

    useEffect(() => {
        const fresh = [...wanted].filter((text) => !asked.current.has(text));

        if (fresh.length === 0) {
            return;
        }

        for (const text of fresh) {
            asked.current.add(text);
        }

        void restoreInBatches(restore, fresh).then((answers) => {
            if (answers.size > 0) {
                setRestored((previous) => new Map([...previous, ...answers]));
            }
        });
    }, [wanted, restore]);

    return useMemo(() => (restored.size === 0 ? messages : applyRestored(messages, restored)), [messages, restored]);
};
