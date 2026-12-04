"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { skipToken, useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { useEffect } from "react";
import { useShallow } from "zustand/react/shallow";

import useAllThreadsData from "@/features/chat/core/hooks/use-all-threads-data";
import { useThreadShard } from "@/features/chat/sharing/use-thread-shard";
import { isThreadLocked } from "@/features/chat/thread-list/thread-lock";
import type { ThreadStatus } from "@/features/chat/thread-list/thread-status-icon";
import { useCRPC } from "@/lib/lunora/crpc";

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
    const titles = ids.map((_id, i) => (isThreadLocked(threads[i]?.lockedAt) ? t`Locked chat` : (shown[i] ?? threads[i]?.title ?? t`Chat`)));
    const info: Record<string, TabInfo> = {};

    for (const [i, id] of ids.entries()) {
        const title = titles[i] as string;

        info[id] = { status: tabStatusOf(threads[i]), suffix: titles.some((other, j) => j !== i && other === title) ? `#${id.slice(-4)}` : undefined, title };
    }

    return info;
};

/** Reads one chat the sidebar does not list (past its first page, or shared) and files its title and status for the tab. */
const TabThreadReader: FC<{ isRoute: boolean; threadId: string }> = ({ isRoute, threadId }) => {
    const crpc = useCRPC();
    const isShardReady = useThreadShard(threadId);
    const setTabThread = useSplitLayoutStore((state) => state.setTabThread);
    const { data } = useQuery(crpc.chat.functions.getThread.queryOptions(isShardReady ? { threadId: threadId as Id<"threads"> } : skipToken));

    useEffect(() => {
        if (data === undefined) {
            return;
        }

        if (data === null) {
            // Gone (deleted elsewhere): the tab goes, as a pane's does. The chat in the address is the page's own and stays.
            if (!isRoute) {
                void forgetDeletedChats([threadId]);
            }

            return;
        }

        setTabThread(threadId, { awaitingInput: data.awaitingInput, lockedAt: data.lockedAt, status: data.status, title: data.title });
    }, [data, isRoute, setTabThread, threadId]);

    return null;
};

/** One reader per open chat that the sidebar's data does not cover. At most `MAX_TABS` per pane are open, so this stays small. */
export const TabThreadReaders: FC<{ routeThreadId?: string }> = ({ routeThreadId }) => {
    const ids = useSplitLayoutStore(useShallow((state) => openThreadIds(state.layout)));
    const { lunora } = useAllThreadsData();
    const listed = new Set(lunora.map((row) => String(row._id)));

    return ids.filter((id) => !listed.has(id)).map((id) => <TabThreadReader isRoute={id === routeThreadId} key={id} threadId={id} />);
};
