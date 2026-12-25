import type { MergeMethod, PullRequestRef } from "@neore/backend/source-control/types";
import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo } from "react-native";

import { getClient } from "@/lib/lunora";

import { mergeWords, requestMerge } from "./merge-request";
import { mergeText } from "./merge-text";
import type { PullRequestSnapshot } from "./pull-requests-api";
import { comparisonOf } from "./pull-requests-api";
import { pullRequestText } from "./text";

export interface MergeState {
    /** The host said it is merged: the control goes, whatever a read that lags still shows. */
    isMerged: boolean;
    isMerging: boolean;
    /** Merges the pull request as it was when it was confirmed. */
    merge: (confirmed: PullRequestSnapshot, method: MergeMethod) => Promise<void>;
    /** What came of the last merge asked for, until the next one. */
    notice: string | undefined;
}

/** The merge of one pull request. Held by the screen, not by the panel, so that leaving the tab does not lose a merge that is under way. */
export const useMerge = (address: PullRequestRef, host: string, onSettled: () => void): MergeState => {
    const [state, setState] = useState<{ isMerged: boolean; isMerging: boolean; notice: string | undefined }>({ isMerged: false, isMerging: false, notice: undefined });
    // Answers at the press, before the next render: two presses send one merge.
    const isOut = useRef(false);
    const isMounted = useRef(true);

    useEffect(() => {
        isMounted.current = true;

        return () => {
            isMounted.current = false;
        };
    }, []);

    const merge = async (confirmed: PullRequestSnapshot, method: MergeMethod): Promise<void> => {
        if (isOut.current) {
            return;
        }

        isOut.current = true;
        setState({ isMerged: false, isMerging: true, notice: undefined });

        // `requestMerge` never rejects: every failure comes back as an answer.
        const answer = await requestMerge(getClient(), { address, expected: comparisonOf(confirmed.info), method });

        isOut.current = false;

        // The screen is gone, or another account's: what came of it is not said there.
        if (!isMounted.current) {
            return;
        }

        const notice = mergeWords(answer, host, mergeText(), pullRequestText());

        setState({ isMerged: answer.status === "ok", isMerging: false, notice });
        AccessibilityInfo.announceForAccessibility(notice);
        // A read, never another merge: whatever was answered, the screen shows what the host says now.
        onSettled();
    };

    return { ...state, merge };
};
