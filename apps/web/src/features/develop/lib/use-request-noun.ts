import { useLingui } from "@lingui/react/macro";
import { create } from "zustand";

import type { HostInfo } from "../components/host-info";

type Noun = HostInfo["requestNoun"];

export const isRequestNoun = (value: unknown): value is Noun => value === "merge request" || value === "pull request";

/** The word the person chose for every host; `null` for each host's own. Written by `request-noun-sync.tsx` alone. */
export const useChosenRequestNoun = create<{ noun: Noun | null }>(() => {
    return { noun: null };
});

interface RequestWords {
    /** The word in English, for a prompt that is written in English whatever the reader's language. */
    englishNoun: Noun;
    /** Inside a sentence. */
    requestNoun: string;
    requestNouns: string;
    /** At the start of one, or on its own. */
    requestTitles: string;
}

/**
 * What a change on a Git host is called, in the reader's language: the word they chose in Settings, else the host's own, else, where
 * no host is meant, the more common one. Every sentence that names one takes its word from here.
 */
export const useRequestWords = (ofHost?: Noun): RequestWords => {
    const { t } = useLingui();
    const chosen = useChosenRequestNoun(({ noun }) => noun);
    const words: Record<Noun, RequestWords> = {
        "merge request": {
            englishNoun: "merge request",
            requestNoun: t`merge request`,
            requestNouns: t`merge requests`,
            requestTitles: t`Merge requests`,
        },
        "pull request": {
            englishNoun: "pull request",
            requestNoun: t`pull request`,
            requestNouns: t`pull requests`,
            requestTitles: t`Pull requests`,
        },
    };

    return words[chosen ?? ofHost ?? "pull request"];
};

export const useRequestNoun = (ofHost: Noun): string => useRequestWords(ofHost).requestNoun;
