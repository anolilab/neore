import type { LunoraClient } from "@lunora/client";
import { api } from "@neore/backend/api";
import { useEffect, useState } from "react";

/** The slice of the client this uses, so tests can fake it. */
export type PullRequestCountClient = Pick<LunoraClient, "query">;

/** The chats one read may name (`countsForThreads`). */
const MAX_CHATS_PER_READ = 200;

/**
 * How many open pull requests the chats are linked to, the most any one of them has: asked when their snooze choices open, since only a
 * chat with one can wait for it. 0 until the answer is in, and when it cannot be had: the other choices need none.
 */
export const useOpenPullRequests = (client: () => PullRequestCountClient, threadIds: ReadonlyArray<string>): number => {
    const [answer, setAnswer] = useState<{ key: string; open: number }>();
    const key = threadIds.slice(0, MAX_CHATS_PER_READ).join(" ");

    useEffect(() => {
        if (key === "") {
            return undefined;
        }

        let isCurrent = true;

        client()
            .query(api.source_control.pr_thread_attach.countsForThreads, { threadIds: key.split(" ") })
            .then((counts) => {
                if (isCurrent) {
                    setAnswer({ key, open: Math.max(0, ...counts.map(({ open }) => open)) });
                }

                return undefined;
            })
            .catch(() => undefined);

        return () => {
            isCurrent = false;
        };
    }, [client, key]);

    return answer?.key === key ? answer.open : 0;
};
