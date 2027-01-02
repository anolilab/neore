import { useLingui } from "@lingui/react/macro";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { isSessionUnder } from "./session-live";
import type { PullRequestAddress } from "./use-develop";
import { useDevelopGrant, useDevelopUser, useStartWorkOnPullRequest } from "./use-develop";
import { useReviewMessages } from "./use-review-messages";

/** The status the server names when the host refused the check of the pull request (`host_<status>`), or undefined for any other error. */
const hostFailureStatus = (error: unknown): string | undefined => {
    const { code, data } = (typeof error === "object" && error !== null ? error : {}) as { code?: unknown; data?: { code?: unknown } };
    const named = [code, data?.code].find((value) => typeof value === "string" && value.startsWith("host_"));

    return typeof named === "string" ? named.slice("host_".length) : undefined;
};

/**
 * Starts a chat on a pull request (or names the one already working on it) and opens it. `beforeOpen` runs once the chat exists, before
 * it is opened: the place to put a prompt into its message box.
 */
export const useStartWork = ({
    address,
    baseBranch,
    baseSha,
    headBranch,
    headSha,
    hostLabel,
    requestNoun,
    stale,
}: {
    address: PullRequestAddress;
    baseBranch: string;
    baseSha: string;
    headBranch: string;
    headSha: string;
    hostLabel: string;
    requestNoun: string;
    stale: boolean;
}) => {
    const { t } = useLingui();
    const messages = useReviewMessages(hostLabel);
    const navigate = useNavigate();
    const start = useStartWorkOnPullRequest(address);
    const userId = useDevelopUser();
    const grant = useDevelopGrant(userId);
    const [error, setError] = useState<string | null>(null);

    const run = async (beforeOpen?: (threadId: string) => Promise<void> | void) => {
        if (stale || start.isPending || userId === undefined) {
            return;
        }

        setError(null);

        let failure: unknown;
        const result = await start
            .mutateAsync({ confirmedBy: userId, expected: { baseBranch, baseSha, headSha }, headBranch, stillUnder: () => isSessionUnder(userId, grant) })
            .catch((error_: unknown) => {
                failure = error_;

                return undefined;
            });

        if (result === undefined) {
            // A refusal the host gave says what to do (sign in again, wait); a moved pull request only asks for another try.
            const status = hostFailureStatus(failure);

            setError(status === undefined ? t`Could not open a chat for this ${requestNoun}. Try again.` : messages.write({ status }));

            return;
        }

        // The chat belongs to the account that asked: another one signed in meanwhile cannot open it.
        if (isSessionUnder(userId, grant)) {
            await beforeOpen?.(result.threadId);
            await navigate({ params: { threadId: result.threadId }, to: "/chat/$threadId" });
        }
    };

    return { error, isPending: start.isPending, run };
};
