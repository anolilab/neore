import type { ReturnOf } from "@lunora/client";
import { isRateLimitedError, isUnauthorizedError } from "@lunora/client";
import { api } from "@neore/backend/api";
import type { MergeMethod, PullComparison, PullRequestRef } from "@neore/backend/source-control/types";
import { isPreHostRefusal } from "@neore/client-runtime";

import { fill } from "@/chat/collections/text";

import type { HostClient } from "./ask-host";
import type { MergeText } from "./merge-text";
import type { PullRequestText } from "./text";
import { failureWords } from "./words";

type MergeAnswer = ReturnOf<typeof api.source_control.merge_functions.mergePullRequest> | { status: "signed_out" };

/** An action has no default timeout. Past this the merge counts as unanswered: it may have gone through. */
export const MERGE_TIMEOUT_MS = 90_000;

/**
 * Asks for the merge ONCE, held to the comparison the person confirmed: the server refuses it when the head or the base has moved. An
 * answer that never came is `unconfirmed`, since the host may have merged; only an error the server throws before it calls the host is
 * a plain failure. Nothing here tries again.
 */
export const requestMerge = async (
    client: HostClient,
    { address, expected, method }: { address: PullRequestRef; expected: PullComparison; method: MergeMethod },
): Promise<MergeAnswer> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MERGE_TIMEOUT_MS);

    try {
        return await client.action(
            api.source_control.merge_functions.mergePullRequest,
            { ...address, expected, headSha: expected.headSha, method },
            { signal: controller.signal },
        );
    } catch (error) {
        if (isRateLimitedError(error)) {
            return { status: "rate_limited" };
        }

        if (isUnauthorizedError(error)) {
            return { status: "signed_out" };
        }

        return { status: isPreHostRefusal(error) ? "host_error" : "unconfirmed" };
    } finally {
        clearTimeout(timer);
    }
};

/** What to tell the person of the answer. The host's own reason is untrusted text, shown as it is. */
export const mergeWords = (answer: MergeAnswer, host: string, text: MergeText, common: PullRequestText): string => {
    switch (answer.status) {
        case "ok": {
            return fill(text.merged, { host });
        }
        case "rejected": {
            return answer.reason === null ? fill(text.refused, { host }) : fill(text.refusedWhy, { host, reason: answer.reason });
        }
        case "unconfirmed": {
            return fill(text.unconfirmed, { host });
        }
        default: {
            return `${text.notMerged} ${failureWords(answer.status, host, common)}`;
        }
    }
};
