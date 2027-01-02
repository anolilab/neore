import { useLingui } from "@lingui/react/macro";

import type { Row, Severity, SourceName } from "./findings";

/** The word a severity is said in, beside its icon: never only a colour. */
export const useSeverityWords = (): Record<Severity, string> & { comment: string; finding: string } => {
    const { t } = useLingui();

    return { comment: t`Comment`, finding: t`Finding`, minor: t`Minor`, must_fix: t`Must fix`, should_fix: t`Should fix` };
};

export const severityWordOf = (row: Row, words: ReturnType<typeof useSeverityWords>): string => {
    if (row.severity !== null) {
        return words[row.severity];
    }

    return row.kind === "finding" ? words.finding : words.comment;
};

/** The three sources of the findings, named for a sentence that says which of them could not be read in full. */
export const useSourceNames = (): Record<SourceName, string> => {
    const { t } = useLingui();

    return { discussions: t`the comments on the whole change`, store: t`Neore's findings`, threads: t`the review threads` };
};
