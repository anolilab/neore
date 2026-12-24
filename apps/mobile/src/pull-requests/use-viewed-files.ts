import { api } from "@neore/backend/api";
import type { PullComparison, PullRequestRef, ViewedFile, ViewedState } from "@neore/backend/source-control/types";
import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo } from "react-native";

import { getClient } from "@/lib/lunora";
import { settleQuietly } from "@/offline/quietly";

import type { HostFailure } from "./ask-host";
import { conversationText } from "./conversation-text";
import { readViewedPage } from "./files-api";
import { comparisonKey } from "./pull-requests-api";
import type { HostPage } from "./use-host-read";
import { useHostPages, useRetryOnRefresh } from "./use-host-read";
import type { HostWrites } from "./use-host-writes";

export interface ViewedFiles {
    /** Why the marks could not be read. */
    failure: HostFailure | undefined;
    mark: (path: string, isViewed: boolean) => Promise<void>;
    /** Each file's mark, by path; `undefined` until every page is read or while it could not be: no mark is claimed or offered then. */
    states: ReadonlyMap<string, ViewedState> | undefined;
}

type FirstPage = HostPage<ViewedFile, string> | undefined;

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
    const read = useHostPages<ViewedFile, string>(
        `viewed:${String(isOffered)}:${address.repository}#${String(address.number)}:${comparisonKey(shown)}`,
        async (after, context) => {
            if (!isOffered) {
                return { status: "ok", value: { items: [], next: undefined } };
            }

            return await readViewedPage(getClient(), address, after, context);
        },
    );
    // Marks made here, over the read they were made on: a newer one has them itself.
    const [marked, setMarked] = useState<{ marks: ReadonlyMap<string, ViewedState>; over: FirstPage }>({ marks: new Map(), over: undefined });
    const latest = useRef<FirstPage>(undefined);
    const { hasMore, isLoadingMore, loadMore, moreFailure } = read;

    useRetryOnRefresh(pressed, { failure: read.failure ?? moreFailure, refresh: read.refresh });

    useEffect(() => {
        latest.current = read.data;
    }, [read.data]);

    // A file's mark can be on any page, so all of them are read (the host lists a bounded number of files).
    useEffect(() => {
        if (hasMore && !isLoadingMore && moreFailure === undefined) {
            settleQuietly(loadMore());
        }
    }, [hasMore, isLoadingMore, loadMore, moreFailure]);

    const isKnown = isOffered && read.data !== undefined && !hasMore;
    const marks = marked.over === read.data ? marked.marks : undefined;

    return {
        failure: read.failure ?? moreFailure,
        mark: async (path, isViewed) => {
            const outcome = await writes.send(path, async (signal) => {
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
                setMarked((current) => {
                    const before = current.over === latest.current ? current.marks : new Map<string, ViewedState>();

                    return { marks: new Map(before).set(path, isViewed ? "viewed" : "unviewed"), over: latest.current };
                });
                AccessibilityInfo.announceForAccessibility(isViewed ? conversationText().markedViewed : conversationText().markedUnviewed);
            }
        },
        states: isKnown ? new Map([...read.items.map((file) => [file.path, file.state] as const), ...marks ?? []]) : undefined,
    };
};
