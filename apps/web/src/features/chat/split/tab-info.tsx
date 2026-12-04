"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { skipToken, useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { useEffect } from "react";
import { useShallow } from "zustand/react/shallow";

import useAllThreadsData from "@/features/chat/core/hooks/use-all-threads-data";
import { useThreadShardState } from "@/features/chat/sharing/use-thread-shard";
import { isThreadLocked } from "@/features/chat/thread-list/thread-lock";
import type { ThreadStatus } from "@/features/chat/thread-list/thread-status-icon";
import { useCRPC, useLunoraAuth } from "@/lib/lunora/crpc";

import { openThreadIds } from "./split-layout";
import { forgetDeletedChats, useSplitLayoutStore } from "./split-layout-store";

export type TabInfo = { status?: ThreadStatus; suffix?: string; title: string };

type ThreadFields = { awaitingInput?: "approval" | "question"; lockedAt?: number; status?: string; title?: string };

/** The sidebar's reading of a chat's state: running, waiting on the person, or failed. */
export const tabStatusOf = (thread: ThreadFields | undefined): ThreadStatus | undefined => {
    if (thread?.status === "running") {
        return "running";
    }

    if (thread?.awaitingInput !== undefined) {
        return thread.awaitingInput;
    }

    return thread?.status === "error" ? "error" : undefined;
};

/**
 * What each open chat's tab shows. A chat on the sidebar's page gives its title and status from there; any other open chat gives them
 * through `TabThreadReaders`, and a pane that has shown a chat gives its title. A locked chat is the placeholder, never its title.
 * A `#abcd` suffix tells two tabs with the same title apart.
 */
export const useTabInfo = (): Record<string, TabInfo> => {
    const { t } = useLingui();
    const ids = useSplitLayoutStore(useShallow((state) => openThreadIds(state.layout)));
    const shown = useSplitLayoutStore(useShallow((state) => ids.map((id) => state.titles[id])));
    const read = useSplitLayoutStore(useShallow((state) => ids.map((id) => state.tabThreads[id])));
    const { lunora } = useAllThreadsData();
    const rows = new Map(lunora.map((row) => [String(row._id), row as ThreadFields]));
    const threads = ids.map((id, i) => rows.get(id) ?? read[i]);
    // The live sources first: the sidebar's row, then the chat's own read. What a pane once reported is the last resort, since a rename
    // made elsewhere never reaches a pane that is no longer mounted.
    const titles = ids.map((id, i) => {
        if (isThreadLocked(threads[i]?.lockedAt)) {
            return t`Locked chat`;
        }

        return rows.get(id)?.title ?? read[i]?.title ?? shown[i] ?? t`Chat`;
    });
    const info: Record<string, TabInfo> = {};

    for (const [i, id] of ids.entries()) {
        const title = titles[i] as string;

        info[id] = { status: tabStatusOf(threads[i]), suffix: titles.some((other, j) => j !== i && other === title) ? `#${id.slice(-4)}` : undefined, title };
    }

    return info;
};

/** How often a tab's chat is read again. */
const TAB_REFRESH_MS = 30_000;

/** Reads one chat the sidebar does not list (past its first page, or shared) and files its title and status for the tab. */
const TabThreadReader: FC<{ isRoute: boolean; threadId: string }> = ({ isRoute, threadId }) => {
    const crpc = useCRPC();
    const { failed: isShardLookupFailed, ready: isShardReady } = useThreadShardState(threadId);
    const setTabThread = useSplitLayoutStore((state) => state.setTabThread);
    // Not live: a socket holds 32 subscriptions, and a full split layout can have more tabs than that off the sidebar. A one-shot read
    // never goes stale on its own, so it is read again every half minute while the page is visible, which keeps a background tab's title
    // and status reasonably fresh without a live slot per tab.
    const { data } = useQuery({
        ...crpc.chat.functions.getThread.queryOptions(isShardReady ? { threadId: threadId as Id<"threads"> } : skipToken, { live: false }),
        refetchInterval: TAB_REFRESH_MS,
        staleTime: TAB_REFRESH_MS,
    });

    useEffect(() => {
        if (data === undefined) {
            return;
        }

        if (data === null) {
            // Gone, or not the person's to read: a definite answer, since the readers mount only once the session and the list are in and
            // the chat's shard was resolved. After a failed shard lookup the read went to the wrong shard, so null proves nothing.
            // The tab goes, as a pane's does. The chat in the address is the page's own and stays.
            if (!isRoute && !isShardLookupFailed) {
                void forgetDeletedChats([threadId]);
            }

            return;
        }

        setTabThread(threadId, { awaitingInput: data.awaitingInput, lockedAt: data.lockedAt, status: data.status, title: data.title });
    }, [data, isRoute, isShardLookupFailed, setTabThread, threadId]);

    return null;
};

/**
 * One reader per open chat that the sidebar's data does not cover. Nothing reads before the session is in and the list has answered:
 * until then every chat looks unlisted, and a read refused for want of a session must not close anyone's tab.
 */
export const TabThreadReaders: FC<{ routeThreadId?: string }> = ({ routeThreadId }) => {
    const ids = useSplitLayoutStore(useShallow((state) => openThreadIds(state.layout)));
    const { isAuthenticated, isLoading } = useLunoraAuth();
    const { isLoaded, lunora } = useAllThreadsData();

    if (!isAuthenticated || isLoading || !isLoaded) {
        return null;
    }

    const listed = new Set(lunora.map((row) => String(row._id)));

    return ids.filter((id) => !listed.has(id)).map((id) => <TabThreadReader isRoute={id === routeThreadId} key={id} threadId={id} />);
};
