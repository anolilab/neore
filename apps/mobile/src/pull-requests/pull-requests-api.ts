import type { ReturnOf } from "@lunora/client";
import { api } from "@neore/backend/api";
import type { DevelopHost } from "@neore/backend/source-control/develop-hosts";
import { hostsOf } from "@neore/backend/source-control/develop-hosts";
import type { InboxSection, PullComparison, PullRequestCommit, PullRequestRef, PullRequestSummary } from "@neore/backend/source-control/types";

import type { HostClient, HostResult } from "./ask-host";
import { askHost } from "./ask-host";
import type { HostPage, ReadContext } from "./use-host-read";

/** What the server can say of a Git host without asking it: its name, and what it can do. */
export type HostInfo = ReturnOf<typeof api.source_control.functions.getDevelopHost>["host"];

/** A host the account can read, and what the names of the repositories on it start with. */
export type GitHost = DevelopHost<HostInfo>;

type PullRequestAnswer = Extract<ReturnOf<typeof api.source_control.functions.getPullRequest>, { status: "ok" }>;

export type PullRequestInfo = PullRequestAnswer["detail"];

export type ChecksAnswer = Extract<ReturnOf<typeof api.source_control.functions.getPullRequestChecks>, { status: "ok" }>;

export type MergeStatusAnswer = Extract<ReturnOf<typeof api.source_control.merge_functions.getMergeStatus>, { status: "ok" }>;

/** One read of a pull request: the checks are those of the head commit it names, so the two never come from different moments. */
export interface PullRequestSnapshot {
    /** `undefined` while they are still being read. */
    checks: HostResult<ChecksAnswer> | undefined;
    info: PullRequestInfo;
    leftOut: PullRequestAnswer["leftOut"];
    /** Whether and how it may be merged. `undefined` while it is read, and for one that is not open. */
    merge: HostResult<MergeStatusAnswer> | undefined;
}

export const readHosts = async (client: HostClient, context: ReadContext): Promise<HostResult<GitHost[]>> =>
    await askHost(async (signal) => {
        const answer = await client.action(api.source_control.functions.getDevelopHost, {}, { signal });

        return { status: "ok" as const, value: hostsOf(answer) };
    }, context);

export const readInboxPage = async (
    client: HostClient,
    { host, section }: { host: string | undefined; section: InboxSection },
    page: number,
    context: ReadContext,
): Promise<HostResult<HostPage<PullRequestSummary, number>>> => {
    const answer = await askHost(async (signal) => await client.action(api.source_control.functions.getInbox, { ...host !== undefined && { host }, page, section }, { signal }), context);

    return answer.status === "ok" ? { status: "ok", value: { items: answer.items, next: answer.hasMore ? answer.page + 1 : undefined } } : answer;
};

export const readSnapshot = async (
    client: HostClient,
    address: PullRequestRef,
    { show, ...context }: ReadContext & { show: (part: PullRequestSnapshot) => void },
): Promise<HostResult<PullRequestSnapshot>> => {
    const answer = await askHost(async (signal) => await client.action(api.source_control.functions.getPullRequest, address, { signal }), context);

    if (answer.status !== "ok") {
        return answer;
    }

    // The server names whose sign-in it read with: another account's pull request is nothing to show here.
    if (answer.readAs !== undefined && answer.readAs !== context.userId) {
        return { status: "signed_out" };
    }

    const { detail: info, leftOut } = answer;

    show({ checks: undefined, info, leftOut, merge: undefined });

    const readMerge = async (): Promise<PullRequestSnapshot["merge"]> => {
        if (info.state !== "open") {
            return undefined;
        }

        const merge = await askHost(async (signal) => await client.action(api.source_control.merge_functions.getMergeStatus, address, { signal }), context);

        return merge.status === "ok" ? { status: "ok", value: merge } : merge;
    };
    const [checks, merge] = await Promise.all([
        askHost(
            async (signal) => await client.action(api.source_control.functions.getPullRequestChecks, { ...address, headSha: info.headSha }, { signal }),
            context,
        ),
        readMerge(),
    ]);

    return { status: "ok", value: { checks: checks.status === "ok" ? { status: "ok", value: checks } : checks, info, leftOut, merge } };
};

/** What the pull request on screen is compared at. A host that names no base commit leaves it empty. */
export const comparisonOf = ({ baseBranch, baseSha, headSha }: PullRequestInfo): PullComparison => {
    return { baseBranch, baseSha: baseSha ?? "", headSha };
};

/** Whether a page was read at the comparison on screen. A base commit counts only when both sides name one. */
export const isReadAt = (page: PullComparison | undefined, shown: PullComparison): boolean =>
    page === undefined
    || (page.headSha === shown.headSha
        && page.baseBranch === shown.baseBranch
        && (page.baseSha === "" || shown.baseSha === "" || page.baseSha === shown.baseSha));

export const comparisonKey = ({ baseBranch, baseSha, headSha }: PullComparison): string => `${headSha}:${baseSha}:${baseBranch}`;

export const readCommitsPage = async (
    client: HostClient,
    address: PullRequestRef,
    shown: PullComparison,
    page: number,
    context: ReadContext,
): Promise<HostResult<HostPage<PullRequestCommit, number>>> => {
    const answer = await askHost(
        async (signal) => await client.action(api.source_control.functions.getPullRequestCommits, { ...address, page }, { signal }),
        context,
    );

    if (answer.status !== "ok") {
        return answer;
    }

    // Pages read at different comparisons are never put in one list, nor beside a header that names another one.
    return isReadAt(answer.comparison, shown)
        ? { status: "ok", value: { items: answer.commits, next: answer.hasMore ? answer.page + 1 : undefined } }
        : { status: "changed" };
};
