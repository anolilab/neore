import type { ReturnOf } from "@lunora/client";
import { api } from "@neore/backend/api";
import type { MergeMethod, PullComparison, PullRequestRef } from "@neore/backend/source-control/types";

import { fill } from "@/chat/collections/text";

import type { HostClient } from "./ask-host";
import type { MergeText } from "./merge-text";
import { sendToHost } from "./send-to-host";
import type { PullRequestText } from "./text";
import { failureWords } from "./words";

type MergeAnswer = ReturnOf<typeof api.source_control.merge_functions.mergePullRequest> | { status: "signed_out" };

/** Asks for the merge, held to the comparison the person confirmed: the server refuses it when the head or the base has moved. */
export const requestMerge = async (
    client: HostClient,
    { address, expected, method }: { address: PullRequestRef; expected: PullComparison; method: MergeMethod },
): Promise<MergeAnswer> =>
    await sendToHost(
        async (signal) =>
            await client.action(
                api.source_control.merge_functions.mergePullRequest,
                { ...address, expected, headSha: expected.headSha, method },
                { signal },
            ),
    );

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
