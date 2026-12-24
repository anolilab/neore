import { api } from "@neore/backend/api";
import type { PullComparison, PullRequestFile, PullRequestRef, ReviewThread, ViewedFile } from "@neore/backend/source-control/types";

import type { HostClient, HostResult } from "./ask-host";
import { askHost } from "./ask-host";
import { isReadAt } from "./pull-requests-api";
import type { HostPage, ReadContext } from "./use-host-read";

export const readFilesPage = async (
    client: HostClient,
    address: PullRequestRef,
    shown: PullComparison,
    page: number,
    context: ReadContext,
): Promise<HostResult<HostPage<PullRequestFile, number>>> => {
    const answer = await askHost(
        async (signal) => await client.action(api.source_control.functions.getPullRequestFiles, { ...address, page }, { signal }),
        context,
    );

    if (answer.status !== "ok") {
        return answer;
    }

    // A comment's line numbers mean something only on the patch they were read from: a page of another comparison is not shown.
    return isReadAt(answer.comparison, shown)
        ? { status: "ok", value: { items: answer.files, next: answer.hasMore ? answer.page + 1 : undefined } }
        : { status: "changed" };
};

export const readThreadsPage = async (
    client: HostClient,
    address: PullRequestRef,
    after: string | undefined,
    context: ReadContext,
): Promise<HostResult<HostPage<ReviewThread, string>>> => {
    const answer = await askHost(
        async (signal) => await client.action(api.source_control.review_functions.getReviewThreads, { ...address, ...after !== undefined && { after } }, { signal }),
        context,
    );

    return answer.status === "ok"
        ? { status: "ok", value: { items: answer.threads, next: answer.hasMore ? answer.endCursor ?? undefined : undefined } }
        : answer;
};

/** The host's viewed marks, a page at a time. */
export const readViewedPage = async (
    client: HostClient,
    address: PullRequestRef,
    after: string | undefined,
    context: ReadContext,
): Promise<HostResult<HostPage<ViewedFile, string>>> => {
    const answer = await askHost(
        async (signal) => await client.action(api.source_control.review_functions.getViewedFiles, { ...address, ...after !== undefined && { after } }, { signal }),
        context,
    );

    return answer.status === "ok"
        ? { status: "ok", value: { items: answer.files, next: answer.hasMore ? answer.endCursor ?? undefined : undefined } }
        : answer;
};
