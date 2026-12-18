"use client";

/**
 * Puts the caller's own sensitive terms back into the messages of a shared thread that still hold their placeholders: the rows a
 * collaborator wrote, whose terms live on their own shard (`restoreOwnText`, `lib/restore-own-text.ts`). The placeholders stay on
 * screen until the answer arrives, and for good if the call fails: nothing is revealed by leaving them.
 */
import { api } from "@neore/backend/api";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";

import { useLunoraActionOptions } from "@/lib/lunora/crpc";

import { applyRestored, placeholderStrings, RESTORE_BATCH } from "../lib/restore-own-text";

const useRestoredOwnText = <MESSAGE>(messages: MESSAGE[]): MESSAGE[] => {
    const { mutateAsync: restoreOwnText } = useMutation(useLunoraActionOptions(api.chat.sensitive_terms_store.restoreOwnText));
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

        void (async () => {
            const answers = new Map<string, string>();

            for (let from = 0; from < fresh.length; from += RESTORE_BATCH) {
                const batch = fresh.slice(from, from + RESTORE_BATCH);

                try {
                    const restoredBatch = await restoreOwnText({ texts: batch });

                    for (const [index, text] of batch.entries()) {
                        const answer = restoredBatch[index];

                        if (answer !== undefined) {
                            answers.set(text, answer);
                        }
                    }
                } catch {
                    // The placeholders stay; they hold no term.
                }
            }

            if (answers.size > 0) {
                setRestored((previous) => new Map([...previous, ...answers]));
            }
        })();
    }, [wanted, restoreOwnText]);

    return useMemo(() => (restored.size === 0 ? messages : applyRestored(messages, restored)), [messages, restored]);
};

export default useRestoredOwnText;
