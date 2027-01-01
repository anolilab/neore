"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { shardRegistryGeneration } from "@neore/client-runtime";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";
import { useEffect, useEffectEvent, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { useChatThread } from "@/features/chat/core/context/chat-context";
import useAllThreadsData from "@/features/chat/core/hooks/use-all-threads-data";
import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import shownChatTitle from "@/features/chat/lib/shown-chat-title";
import { useRetryShardLookup, useThreadShardState } from "@/features/chat/sharing/use-thread-shard";
import useMinuteClock from "@/features/chat/thread-list/hooks/use-minute-clock";
import { waitOf } from "@/features/chat/thread-list/lib/thread-state-rules";
import { isThreadLocked } from "@/features/chat/thread-list/thread-lock";
import type { ThreadStatus } from "@/features/chat/thread-list/thread-status-icon";
import { guarded } from "@/lib/guarded";
import { useCRPC, useLunoraAuth } from "@/lib/lunora/crpc";

import { useParkedDraftStore } from "./composer-drafts";
import { activeThreadIds, focusedThreadIdOf, openThreadIds } from "./split-layout";
import { forgetDeletedChats, useSplitLayoutStore } from "./split-layout-store";

export type TabInfo = {
    /** The sidebar's thread list holds the chat, so its status is the list's own and current. Without it the status is read, late or never. */
    isListed?: boolean;
    status?: ThreadStatus;
    suffix?: string;
    title: string;
};

type ThreadFields = { awaitingInput?: "approval" | "question"; inputNeededUntil?: number; lockedAt?: number; status?: string; title?: string };

/** The sidebar's reading of a chat's state: running, waiting on the person, or failed. */
export const tabStatusOf = (thread: ThreadFields | undefined, now: number): ThreadStatus | undefined => {
    const wait = thread && waitOf({ ...thread, status: thread.status ?? "" }, now);

    if (wait !== undefined) {
        return wait;
    }

    if (thread?.status === "running") {
        return "running";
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
    const { lunora, temporary } = useAllThreadsData();
    const rows = new Map([...lunora, ...temporary].map((row) => [String(row._id), row as ThreadFields]));
    const threads = ids.map((id, i) => rows.get(id) ?? read[i]);
    // The live sources first: the sidebar's row, then the chat's own read. What a pane once reported is the last resort, since a rename
    // made elsewhere never reaches a pane that is no longer mounted.
    const titles = ids.map((id, i) => {
        if (isThreadLocked(threads[i]?.lockedAt)) {
            return t`Locked chat`;
        }

        return shownChatTitle(rows.get(id)?.title ?? read[i]?.title ?? shown[i], t`New chat`) ?? t`Chat`;
    });
    const now = useMinuteClock();
    const info: Record<string, TabInfo> = {};

    for (const [i, id] of ids.entries()) {
        const title = titles[i] as string;

        info[id] = {
            isListed: rows.has(id),
            status: tabStatusOf(threads[i], now),
            suffix: titles.some((other, j) => j !== i && other === title) ? `#${id.slice(-4)}` : undefined,
            title,
        };
    }

    return info;
};

/**
 * The open chats a full strip must not drop silently, with the title their tab shows: every chat the thread list does not know to be
 * idle. A chat off the sidebar has a status that is read late (or never, after a failed shard lookup) and polled, so it counts as busy.
 */
export const busyTabsOf = (info: Record<string, TabInfo>, hasDraft: (threadId: string) => boolean): Record<string, string> => {
    const busy: Record<string, string> = {};

    for (const [id, tab] of Object.entries(info)) {
        const isWorking = tab.status !== undefined && ["action", "approval", "question", "running"].includes(tab.status);

        if (tab.isListed !== true || isWorking || hasDraft(id)) {
            busy[id] = tab.title;
        }
    }

    return busy;
};

/** The suffix that gives a tab's background read a query key of its own. */
const TAB_READER_KEY = "tab-reader";

/** How often a tab's chat is read again. */
const TAB_REFRESH_MS = 30_000;

/** The first retry of a failed owner-shard lookup; each later one waits twice as long, up to `MAX_SHARD_RETRIES` tries. */
const SHARD_RETRY_MS = 30_000;
const MAX_SHARD_RETRIES = 5;

/** Reads one chat the sidebar does not list (past its first page, or shared) and files its title and status for the tab. */
const TabThreadReader: FC<{ threadId: string }> = ({ threadId }) => {
    const crpc = useCRPC();
    const { failed: isShardLookupFailed, ready: isShardReady } = useThreadShardState(threadId);
    const retryShardLookup = useRetryShardLookup(threadId);
    // Bumped when a retry has registered the owner's shard: the shard is part of the query's key, so the options are rebuilt on the next
    // render and the read goes to the right shard. Invalidating the old key would not re-render this reader.
    const [, setShardResolved] = useState(0);
    const setTabThread = useSplitLayoutStore((state) => state.setTabThread);
    const options = crpc.chat.functions.getThread.queryOptions(isShardReady ? { threadId: threadId as Id<"threads"> } : skipToken, { live: false });
    // Not live, and under a key of its own: a socket holds 32 subscriptions, and a full split layout can have more tabs than that off the
    // sidebar; and one opted-out observer opts the whole query out, which on the chat's own key would freeze what else watches it live
    // (the routed chat, a sub-agent's parent). A one-shot read never goes stale by itself, so it is read again every half minute while
    // the page is visible: a background tab's title and status stay reasonably fresh without a live slot per tab.
    const queryKey = [...options.queryKey, TAB_READER_KEY];
    const { data, isError } = useQuery({ ...options, queryKey, refetchInterval: TAB_REFRESH_MS, staleTime: TAB_REFRESH_MS });

    // A failed owner lookup left the chat on the caller's own shard, where a shared chat is not found: ask again, a few times, with
    // backoff. A success registers the answer and the read is made again on the right shard.
    useEffect(() => {
        if (!isShardLookupFailed) {
            return undefined;
        }

        let attempt = 0;
        // Cleared when the reader goes (its tab closed, or the lookup settled): an attempt that is still awaited must not schedule the next.
        let isAlive = true;
        const generation = shardRegistryGeneration();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const schedule = (): void => {
            if (attempt >= MAX_SHARD_RETRIES) {
                return;
            }

            timer = setTimeout(
                guarded(async () => {
                    attempt += 1;

                    const resolved = await retryShardLookup();

                    // The reader was cleaned up, or the account changed, while the lookup was on its way.
                    if (!isAlive || generation !== shardRegistryGeneration()) {
                        return;
                    }

                    if (resolved) {
                        setShardResolved((count) => count + 1);

                        return;
                    }

                    schedule();
                }),
                SHARD_RETRY_MS * 2 ** attempt,
            );
        };

        schedule();

        return () => {
            isAlive = false;
            clearTimeout(timer);
        };
        // The key is rebuilt each render and only changes with the thread.
    }, [isShardLookupFailed, retryShardLookup, threadId]);

    useEffect(() => {
        if (data === undefined) {
            return;
        }

        if (data === null) {
            // Gone, or not the person's to read: a definite answer, since the readers mount only once the session and the list are in and
            // the chat's shard was resolved. After a failed shard lookup the read went to the wrong shard, so null proves nothing.
            // The tab goes, as a pane's does.
            if (!isShardLookupFailed && !isError) {
                void forgetDeletedChats([threadId]);
            }

            return;
        }

        // A poll that failed after an earlier success keeps the title, but its status is no longer known: no spinner, no badge.
        setTabThread(
            threadId,
            isError
                ? { lockedAt: data.lockedAt, title: data.title }
                : {
                      awaitingInput: data.awaitingInput,
                      inputNeededUntil: data.inputNeededUntil,
                      lockedAt: data.lockedAt,
                      status: data.status,
                      title: data.title,
                  },
        );
    }, [data, isError, isShardLookupFailed, setTabThread, threadId]);

    return null;
};

const NONE_PAUSED: ReadonlyArray<string> = [];

/**
 * One reader per open chat that the sidebar's data does not cover and nothing else observes live: a pane's active chat and the chat in
 * the address already hold a live read of the chat, and a one-shot read on the same key would switch that subscription off. A pane out of
 * view (`pausedIds`) has not mounted its chat, so it is read like a background tab.
 * Nothing reads before the session is in and the list has answered: until then every chat looks unlisted, and a read refused for want
 * of a session must not close anyone's tab.
 */
export const TabThreadReaders: FC<{ pausedIds?: ReadonlyArray<string>; routeThreadId?: string }> = ({ pausedIds = NONE_PAUSED, routeThreadId }) => {
    const ids = useSplitLayoutStore(useShallow((state) => openThreadIds(state.layout)));
    const shown = useSplitLayoutStore(useShallow((state) => activeThreadIds(state.layout)));
    const { isAuthenticated, isLoading } = useLunoraAuth();
    const { isLoaded, lunora, temporary } = useAllThreadsData();

    if (!isAuthenticated || isLoading || !isLoaded) {
        return null;
    }

    const skipped = new Set([
        ...[...lunora, ...temporary].map((row) => String(row._id)),
        ...shown.filter((id) => !pausedIds.includes(id)),
        ...(routeThreadId === undefined ? [] : [routeThreadId]),
    ]);

    return ids.filter((id) => !skipped.has(id)).map((id) => <TabThreadReader key={id} threadId={id} />);
};

/**
 * Inside a pane's provider: files the mounted chat's own title and status for its tab, live. The readers skip a pane's active chat (its
 * live read must stay on), so without this a tab that was read while it was in the background would freeze at that read once shown.
 */
export const ActiveTabSync: FC = () => {
    const { thread, threadId } = useChatThread();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const setTabThread = useSplitLayoutStore((state) => state.setTabThread);
    const { awaitingInput, inputNeededUntil } = (thread ?? {}) as Pick<ThreadFields, "awaitingInput" | "inputNeededUntil">;
    const lockedAt = thread?.lockedAt ?? undefined;
    const status = thread?.status;
    const title = thread?.title;
    const isLoaded = thread !== null && thread !== undefined;

    useEffect(() => {
        if (threadId && isLoaded) {
            setTabThread(threadId, { awaitingInput, inputNeededUntil, lockedAt, status, title });
        }
    }, [awaitingInput, inputNeededUntil, isLoaded, lockedAt, setTabThread, status, threadId, title]);

    // The tab's background read keeps what it read last. When the tab goes back to the background its reader remounts and files that at
    // once: it starts from the newest data, so what this pane saw is carried over into it.
    const carryOver = useEffectEvent(() => {
        const key = [...crpc.chat.functions.getThread.queryOptions({ threadId: threadId as Id<"threads"> }, { live: false }).queryKey, TAB_READER_KEY];

        queryClient.setQueryData(key, (old: Record<string, unknown> | null | undefined) =>
            old ? { ...old, awaitingInput, inputNeededUntil, lockedAt, status, title } : old,
        );
    });

    useEffect(() => {
        if (threadId && isLoaded) {
            carryOver();
        }
        // `carryOver` is an effect event: it always reads the latest values and is not a dependency.
    }, [awaitingInput, inputNeededUntil, isLoaded, lockedAt, status, threadId, title]);

    return null;
};

/**
 * Rendered while the lock gate refuses a chat (the provider, and `ActiveTabSync` with it, is unmounted): files that the chat is locked,
 * so its tab, its pane's name and the tab menu show the placeholder instead of the title it had before it was locked.
 */
export const LockedTabSync: FC<{ threadId: string }> = ({ threadId }) => {
    const setTabThread = useSplitLayoutStore((state) => state.setTabThread);

    useEffect(() => {
        setTabThread(threadId, { lockedAt: Date.now() });
    }, [setTabThread, threadId]);

    return null;
};

/**
 * Works out what every tab shows and which tabs are busy, and files both in the store. It is its own component so that a change of
 * the thread list re-renders this and not the view and its panes: they read the result, which only changes when a tab's own title,
 * status or suffix does.
 */
export const TabInfoSync: FC = () => {
    const info = useTabInfo();
    const { isLoaded } = useAllThreadsData();
    const parkedDrafts = useParkedDraftStore((state) => state.threadIds);
    const focused = useSplitLayoutStore((state) => focusedThreadIdOf(state.layout));
    const hasLiveDraft = useChatUIStore((state) => state.composerText !== "" || state.composerAttachments.length > 0 || state.attachedReferences.length > 0);
    const setTabInfo = useSplitLayoutStore((state) => state.setTabInfo);
    const setBusyThreads = useSplitLayoutStore((state) => state.setBusyThreads);

    useEffect(() => {
        setTabInfo(info);
        // Nothing is known idle until the thread list has answered.
        setBusyThreads(
            busyTabsOf(info, (id) => parkedDrafts.has(id) || (hasLiveDraft && id === focused)),
            isLoaded,
        );
    }, [focused, hasLiveDraft, info, isLoaded, parkedDrafts, setBusyThreads, setTabInfo]);

    return null;
};
