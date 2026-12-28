/**
 * Puts the caller's own sensitive terms back into the messages of a shared thread that still hold their placeholders: the rows a
 * collaborator wrote, whose terms live on their own shard (`restoreOwnText`, `restore-own-text.ts`). Each app passes the call
 * (`restore`) because this package never imports the generated `api`. The placeholders stay on screen until the answer arrives, and
 * if the call keeps failing: nothing is revealed by leaving them. A failed call is tried again a few times, a few seconds apart, so a
 * dropped connection does not leave a screen showing placeholders until it is reopened.
 */
import { useEffect, useMemo, useRef, useState } from "react";

import { applyRestored, placeholderStrings, RESTORE_BATCH } from "./restore-own-text";

/** The `restoreOwnText` action: the answers come back in the order of `texts`. */
export type RestoreOwnTexts = (texts: string[]) => Promise<string[]>;

/** How many times a text is asked for in all, and how long the hook waits before asking again after a failure. */
export const RESTORE_MAX_ATTEMPTS = 3;
export const RESTORE_RETRY_MS = 4000;

/** The texts that failed and have been asked fewer than `RESTORE_MAX_ATTEMPTS` times: the ones worth asking for again. */
export const textsToRetry = (failed: ReadonlyArray<string>, attempts: ReadonlyMap<string, number>): string[] =>
    failed.filter((text) => (attempts.get(text) ?? 0) < RESTORE_MAX_ATTEMPTS);

/** What `restore` answered for each of `texts`, asked in batches, and the texts of the batches that failed (they keep their placeholders). */
export const restoreInBatches = async (restore: RestoreOwnTexts, texts: ReadonlyArray<string>): Promise<{ answers: Map<string, string>; failed: string[] }> => {
    const answers = new Map<string, string>();
    const failed: string[] = [];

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
            failed.push(...batch);
        }
    }

    return { answers, failed };
};

export const useRestoredOwnText = <MESSAGE>(messages: MESSAGE[], restore: RestoreOwnTexts): MESSAGE[] => {
    const [restored, setRestored] = useState<ReadonlyMap<string, string>>(() => new Map());
    // A text being asked for, or given up on: not asked again by a re-render. A failed one is taken back out to be retried.
    const asked = useRef(new Set<string>());
    const attempts = useRef(new Map<string, number>());
    const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
    const [retryRound, setRetryRound] = useState(0);
    const wanted = useMemo(() => placeholderStrings(messages), [messages]);

    useEffect(() => () => clearTimeout(timer.current), []);

    useEffect(() => {
        const fresh = [...wanted].filter((text) => !asked.current.has(text));

        if (fresh.length === 0) {
            return;
        }

        for (const text of fresh) {
            asked.current.add(text);
            attempts.current.set(text, (attempts.current.get(text) ?? 0) + 1);
        }

        const settle = ({ answers, failed }: Awaited<ReturnType<typeof restoreInBatches>>): void => {
            if (answers.size > 0) {
                setRestored((previous) => new Map([...previous, ...answers]));
            }

            const again = textsToRetry(failed, attempts.current);

            if (again.length === 0) {
                return;
            }

            // Taken back out only when the wait is over, so a re-render in between does not ask again at once.
            clearTimeout(timer.current);
            timer.current = setTimeout(() => {
                for (const text of again) {
                    asked.current.delete(text);
                }

                setRetryRound((round) => round + 1);
            }, RESTORE_RETRY_MS);
        };

        void restoreInBatches(restore, fresh).then(settle);
    }, [wanted, restore, retryRound]);

    return useMemo(() => (restored.size === 0 ? messages : applyRestored(messages, restored)), [messages, restored]);
};
