import { api } from "@neore/backend/api";
import type { PullComparison, PullRequestRef, ViewedFile, ViewedState } from "@neore/backend/source-control/types";
import { useEffect, useState } from "react";

import { getClient } from "@/lib/lunora";
import { settleQuietly } from "@/offline/quietly";

import type { HostFailure } from "./ask-host";
import { notYetRead } from "./conversation-rules";
import { conversationText } from "./conversation-text";
import { readViewedPage } from "./files-api";
import { comparisonKey } from "./pull-requests-api";
import { useHostPages, useOnRefresh } from "./use-host-read";
import type { HostWrites } from "./use-host-writes";

export interface ViewedFiles {
    /** Why the marks could not be read. */
    failure: HostFailure | undefined;
    mark: (path: string, isViewed: boolean) => Promise<void>;
    /** Each file's mark, by path; `undefined` until every page is read or while it could not be: no mark is claimed or offered then. */
    states: ReadonlyMap<string, ViewedState> | undefined;
}

/** A mark made here: when the host took it, and the comparison it was made at. */
interface Mark {
    at: number;
    comparison: string;
    path: string;
    state: ViewedState;
}

/** Which files the person marked as viewed. The marks are the host's own, so they are on its page and on the web too. */
export const useViewedFiles = ({
    address,
    isOffered,
    onMoved,
    pressed,
    shown,
    writes,
}: {
    address: PullRequestRef;
    isOffered: boolean;
    /** The host refused a mark, as it does once the pull request has left the comparison on screen. */
    onMoved: () => void;
    pressed: number;
    shown: PullComparison;
    writes: HostWrites;
}): ViewedFiles => {
    const comparison = comparisonKey(shown);
    const read = useHostPages<ViewedFile, string>(
        `viewed:${String(isOffered)}:${address.repository}#${String(address.number)}:${comparison}`,
        async (after, context) => {
            if (!isOffered) {
                return { status: "ok", value: { items: [], next: undefined } };
            }

            return await readViewedPage(getClient(), address, after, context);
        },
    );
    const [marks, setMarks] = useState<ReadonlyArray<Mark>>([]);
    const { hasMore, isLoadingMore, loadMore, moreFailure } = read;

    // Marks change on the host's own page and on the web too.
    useOnRefresh(pressed, read.refresh);

    // A file's mark can be on any page, so all of them are read (the host lists a bounded number of files).
    useEffect(() => {
        if (hasMore && !isLoadingMore && moreFailure === undefined) {
            settleQuietly(loadMore());
        }
    }, [hasMore, isLoadingMore, loadMore, moreFailure]);

    const isKnown = isOffered && read.data !== undefined && !hasMore;
    const own = notYetRead(marks, read.readAt).filter((mark) => mark.comparison === comparison);

    return {
        failure: read.failure ?? moreFailure,
        mark: async (path, isViewed) => {
            const done = isViewed ? conversationText().markedViewed : conversationText().markedUnviewed;
            const outcome = await writes.send(path, done, async (signal) => {
                const answer = await getClient().action(
                    api.source_control.review_functions.setFileViewed,
                    { ...address, expected: shown, path, viewed: isViewed },
                    { signal },
                );

                if (answer.status === "rejected") {
                    onMoved();
                }

                return answer;
            });

            if (outcome?.answer !== undefined) {
                const mark = { at: Date.now(), comparison, path, state: isViewed ? "viewed" as const : "unviewed" as const };

                setMarks((current) => [...current, mark]);
            }
        },
        states: isKnown ? new Map([...read.items, ...own].map(({ path, state }) => [path, state])) : undefined,
    };
};
