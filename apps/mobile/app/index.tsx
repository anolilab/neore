import { api } from "@neore/backend/api";
import { Link, useFocusEffect, useRouter } from "expo-router";
import { useCallback, useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Alert, FlatList, Platform, Pressable, Text, View } from "react-native";

import { useAuth } from "@/auth/auth-state";
import { forgetLastThread, lastChatToReopen } from "@/chat/last-thread-store";
import { canClaimLaunchReopen } from "@/chat/launch-reopen";
import { returnedPrompts, useUnsavedChats } from "@/chat/returned-prompts";
import type { ThreadAction } from "@/chat/thread-actions";
import { applyThreadAction, describeResult, shouldDropFromList, snoozeUntil } from "@/chat/thread-actions";
import { ThreadListRow } from "@/chat/thread-list-row";
import { readPagesUntilListed } from "@/chat/thread-pages";
import { isListed, markRemoved, splitRemoved } from "@/chat/thread-removals";
import { keepListed, NO_SELECTION, selectAll, toggleSelected, without } from "@/chat/thread-selection";
import type { BarAction } from "@/chat/thread-selection-bar";
import { ThreadSelectionBar } from "@/chat/thread-selection-bar";
import { UnsavedChatRow } from "@/chat/unsaved-chat-row";
import { withCatch, withFinally } from "@/lib/guarded";
import { getClient } from "@/lib/lunora";
import { listReady } from "@/lib/splash-gate";
import { isNetworkFailure } from "@/offline/connectivity";
import { displayStatus } from "@/offline/labels";
import { isAtLeastAsNew, mergeRows } from "@/offline/merge";
import { OfflineBanner } from "@/offline/offline-banner";
import { useOffline, useWriteControl } from "@/offline/offline-context";
import type { ThreadPage } from "@/offline/thread-list";
import { combineFirstPage, listNotice, loadCachedThreads, persistThreadPage, readLiveThreadList } from "@/offline/thread-list";
import type { ShownStatus, ThreadRow } from "@/offline/types";
import { useHostStatuses } from "@/offline/use-host-statuses";

/** Threads per request. The list asks for the next page when its end comes into view. */
const PAGE_SIZE = 100;

/** Pages read at once when archived chats fill them: such a page adds no row to scroll to the end of, so the list would stall. */
const MAX_PAGES_PER_LOAD = 5;

const fetchThreadPage = async (cursor: string | null, startedAt: number): Promise<ThreadPage> => {
    const data = await getClient().query(api.chat.composite.getThreadListData, { paginationOpts: { cursor, numItems: PAGE_SIZE } });

    return {
        continueCursor: data.threads.continueCursor,
        // A locked thread's title is its content: it is listed, never saved to the device.
        // A chat whose delete has started is refused for good (`deletedIds`); the server may answer a read of it until its purge ends.
        deletedIds: new Set(
            data.threads.page
                .filter((thread) => thread.deletingAt !== undefined && thread.deletingAt !== null)
                // eslint-disable-next-line no-underscore-dangle -- `_id` is the Lunora document id, not a private field
                .map((thread) => thread._id as string),
        ),
        isDone: data.threads.isDone,
        lockedIds: new Set(
            // eslint-disable-next-line no-underscore-dangle -- `_id` is the Lunora document id, not a private field
            data.threads.page.filter((thread) => thread.lockedAt !== undefined && thread.lockedAt !== null).map((thread) => thread._id as string),
        ),
        // A chat whose delete has started is still on the server until its purge ends: it is gone for the person already.
        rows: data.threads.page.filter((thread) => thread.deletingAt === undefined || thread.deletingAt === null).map((thread): ThreadRow => {
            /* eslint-disable no-underscore-dangle -- `_id` and `_creationTime` are the Lunora document fields, not private ones */
            return {
                id: thread._id,
                status: thread.status,
                syncedAt: startedAt,
                title: thread.title || "Untitled",
                updatedAt: thread.updatedAt ?? thread._creationTime,
                ...thread.runner === "host" && { runner: "host" as const },
            };
            /* eslint-enable no-underscore-dangle */
        }),
    };
};

/** A host or worker status line for a row; any other thread shows one only while it is running. */
const statusLine = (thread: ThreadRow, tracked: ShownStatus | undefined, isOffline: boolean, isLive: boolean) => {
    if (tracked) {
        return (
            <Text accessibilityLiveRegion="polite" style={{ fontSize: 12 }}>
                {displayStatus(tracked.status, { fromCache: tracked.fromCache, isOffline, lastSeenAt: tracked.lastSeenAt })}
            </Text>
        );
    }

    if (thread.status === "running") {
        return (
            <Text accessibilityLiveRegion="polite" style={{ fontSize: 12 }}>
                {displayStatus(thread.status, { fromCache: !isLive, isOffline, lastSeenAt: thread.syncedAt })}
            </Text>
        );
    }

    return null;
};

const ThreadList = () => {
    const { hasToken, status, user } = useAuth();
    const router = useRouter();
    const userId = user?.id;
    const { cache, isOffline, refreshTick, reportRead } = useOffline();
    // New chats left with messages that did not go through: listed to reopen, gone once their messages are sent or discarded.
    const unsavedChats = useUnsavedChats(returnedPrompts);
    const startChat = useWriteControl("start");
    const manageChats = useWriteControl("manage");
    const statuses = useHostStatuses();
    const [threads, setThreads] = useState<ThreadRow[]>([]);
    // Once live data is in, a late read of the cache must not touch the list.
    const hasLiveData = useRef(false);
    // The same fact for the render: until live data is in, every row is a saved copy and a running one reads "Last seen".
    const [isLive, setIsLive] = useState(false);
    const [cursor, setCursor] = useState<string | null>(null);
    const [isDone, setIsDone] = useState(true);
    const [isLoadingMore, setIsLoadingMore] = useState(false);
    const [cacheChecked, setCacheChecked] = useState(false);
    // A refusal of the read, shown above the rows that stay on screen. Cleared when a read starts, so a reconnect ends it.
    const [loadError, setLoadError] = useState<string | undefined>();
    // The chats picked in the list: it is in selection mode while any is. An action's outcome is told above the rows.
    const [picked, setPicked] = useState(NO_SELECTION);
    const [isActing, setIsActing] = useState(false);
    const [actionNotice, setActionNotice] = useState<string | undefined>();
    // Read the list again: after a delete that removed fewer chats than it was asked to, none is known to be gone.
    const [rereadTick, setRereadTick] = useState(0);
    // When each chat was removed here, so a read that started before then does not bring it back.
    const removedAt = useRef(new Map<string, number>());
    // Set once the person picks a row: the launch reopen must not push a chat over a selection begun meanwhile.
    const hasPicked = useRef(false);
    // Moves on with every first-page read: a page still coming from before it belongs to a list that is gone.
    const listRead = useRef(0);

    useEffect(() => {
        if (status !== "signed-in") {
            return undefined;
        }

        let isCancelled = false;

        // The saved list paints first. Live rows replace it when they arrive, and a cached row never replaces a newer live one.
        const showCached = async () => {
            const cached = await loadCachedThreads(cache);

            if (!isCancelled) {
                if (!hasLiveData.current && cached.length > 0) {
                    setThreads((current) => mergeRows(current, cached));
                }

                // Not "checked" while the account's cache is still binding: nothing is known about what is saved yet.
                setCacheChecked(cache !== undefined);

                // The saved rows are in this render: the launch splash may go.
                if (cache !== undefined) {
                    listReady.mark();
                }
            }
        };

        const load = async () => {
            setLoadError(undefined);
            listRead.current += 1;

            const cachedShown = showCached();

            // No token yet (a launch with no network): the saved list is all there is until one is minted.
            if (!hasToken) {
                await cachedShown;

                return;
            }

            const result = await readLiveThreadList({ cache, fetchFirstPage: (startedAt) => fetchThreadPage(null, startedAt) });

            if (isCancelled) {
                return;
            }

            switch (result.kind) {
                case "page": {
                    // A complete list is the whole truth (the cache was just pruned to it). A partial first page is only
                    // the newest 100: the saved rows beyond it stay until later pages replace them.
                    const read = result.page.isDone ? result.page.rows : combineFirstPage(result.page.rows, await loadCachedThreads(cache));

                    if (isCancelled) {
                        return;
                    }

                    const { removed, shown } = splitRemoved(read, removedAt.current);

                    if (removed.length > 0) {
                        // The read was saved before the removal: take the removed chats out of the saved copy again.
                        await withCatch(
                            async () => {
                                await cache?.forgetThreads(removed);
                            },
                            () => undefined,
                        );
                    }

                    hasLiveData.current = true;
                    setIsLive(true);
                    setThreads(shown);
                    // A chat the list no longer holds is not picked, so it is not picked again when a later page brings it back.
                    setPicked((current) =>
                        keepListed(
                            current,
                            shown.filter((thread) => isListed(thread)).map((thread) => thread.id),
                        ),
                    );
                    setCursor(result.page.continueCursor);
                    setIsDone(result.page.isDone);
                    reportRead("succeeded");
                    break;
                }
                case "unreachable": {
                    // No answer is not an error to show: the saved list stays, under the offline banner.
                    reportRead("failed");
                    break;
                }
                default: {
                    // The server answered with a refusal: say so, and keep the saved rows on screen.
                    setLoadError(result.message);
                    break;
                }
            }
        };

        load();

        return () => {
            isCancelled = true;
        };
    }, [cache, hasToken, refreshTick, reportRead, rereadTick, status]);

    // The list is in front on launch, so this is where the last chat reopens: once per launch. A chat opened from a link
    // claims the launch first (see the chat screen), so the list does not reopen one after it.
    useFocusEffect(
        useCallback(() => {
            if (status !== "signed-in" || !userId || !canClaimLaunchReopen()) {
                return undefined;
            }

            let isActive = true;

            const reopen = async () => {
                const threadId = await lastChatToReopen(userId);

                // Leaving the list, or switching account, while the saved chat loads must not open it over what the user chose.
                if (threadId !== undefined && isActive && !hasPicked.current) {
                    router.push(`/chat/${threadId}`);
                }
            };

            reopen();

            return () => {
                isActive = false;
            };
        }, [router, status, userId]),
    );

    const loadMore = async () => {
        if (isDone || isLoadingMore) {
            return;
        }

        setIsLoadingMore(true);

        const startedAt = Date.now();
        const readNumber = listRead.current;

        const showPage = (read: ThreadPage) => {
            if (readNumber !== listRead.current) {
                // Not shown or saved: the list was read again. A locked chat on it still goes from the saved copy.
                persistThreadPage(cache, { ...read, rows: [] }, { isComplete: false, startedAt });

                return;
            }

            const page = { ...read, rows: splitRemoved(read.rows, removedAt.current).shown };

            // A chat the page now shows as archived, newer than the row held, is no longer picked: restored later, it is not picked again.
            const hidden = page.rows
                .filter((row) => !isListed(row) && threads.some((held) => held.id === row.id && isAtLeastAsNew(row, held)))
                .map((row) => row.id);

            if (hidden.length > 0) {
                setPicked((current) => without(current, hidden));
            }

            setThreads((current) => {
                const incoming = new Map(page.rows.map((thread) => [thread.id, thread]));
                // A row the list holds is replaced by the page's when that read is newer: a chat archived elsewhere shows as it now is.
                const updated = current.map((thread) => {
                    const fresh = incoming.get(thread.id);

                    return fresh && isAtLeastAsNew(fresh, thread) ? fresh : thread;
                });
                const known = new Set(current.map((thread) => thread.id));

                return [...updated, ...page.rows.filter((thread) => !known.has(thread.id))];
            });

            setCursor(page.continueCursor);
            setIsDone(page.isDone);
            // A later page says nothing about the threads of the pages before it: it saves, and never prunes.
            persistThreadPage(cache, page, { isComplete: false, startedAt });
        };
        const showFailure = (error_: unknown) => {
            // A page from before the list was read again says nothing about the connection now.
            if (readNumber !== listRead.current) {
                return;
            }

            if (isNetworkFailure(error_)) {
                // The rows already on screen stay; the offline banner says why more did not load.
                reportRead("failed");
            } else {
                setLoadError(error_ instanceof Error ? error_.message : "Could not load chats.");
            }
        };

        // `withFinally`, not `try … finally`: the React Compiler skips a component that holds a `finally`.
        await withFinally(
            async () => {
                await withCatch(async () => {
                    await readPagesUntilListed({
                        cursor,
                        fetchPage: (from) => fetchThreadPage(from, startedAt),
                        isCurrent: () => readNumber === listRead.current,
                        maxPages: MAX_PAGES_PER_LOAD,
                        show: showPage,
                    });
                }, showFailure);
            },
            () => {
                setIsLoadingMore(false);
            },
        );
    };

    const listed = threads.filter((thread) => isListed(thread));
    // A refresh that removes a chat must not leave it picked: only the chats the list still holds count.
    const selection = keepListed(
        picked,
        listed.map((thread) => thread.id),
    );

    const runAction = async (action: ThreadAction) => {
        if (isActing) {
            return;
        }

        setIsActing(true);
        setActionNotice(undefined);

        const result = await applyThreadAction(getClient(), action, [...selection]);

        if (shouldDropFromList(action) && result.done.length > 0) {
            const gone = new Set(result.done);

            markRemoved(removedAt.current, gone);

            setThreads((current) => current.filter((thread) => !gone.has(thread.id)));

            // An archived chat keeps its saved messages (it still opens): the next read saves it as archived. A deleted one is
            // forgotten; a cache that cannot forget is pruned by the next complete list read.
            if (action.kind === "delete") {
                await withCatch(
                    async () => {
                        // Refused first: a cache write that fails must not leave the deleted chat's prompts to reopen.
                        for (const deletedId of result.done) {
                            returnedPrompts.forget(deletedId, undefined, { isGone: true });
                        }

                        await cache?.forgetThreads(result.done);
                    },
                    () => undefined,
                );
            }

            // A deleted chat is not the one to reopen on the next launch (an archived one still opens).
            if (userId && action.kind === "delete") {
                await withCatch(
                    async () => {
                        await Promise.all(result.done.map((threadId) => forgetLastThread({ threadId, userId })));
                    },
                    () => undefined,
                );
            }
        }

        if (result.deletedCount !== undefined) {
            setRereadTick((tick) => tick + 1);
        }

        const message = describeResult(action, result);

        setPicked((current) => without(current, result.done));
        setActionNotice(message);

        if (Platform.OS === "ios") {
            // Queued, so the new selected count read out after it does not cut the result short.
            AccessibilityInfo.announceForAccessibilityWithOptions(message, { queue: true });
        }

        setIsActing(false);
    };

    const onBarAction = (action: BarAction) => {
        if (action.kind === "snooze") {
            runAction({ kind: "snooze", until: snoozeUntil(action.choice, new Date()) });

            return;
        }

        if (action.kind === "delete") {
            const label = selection.size === 1 ? "this chat" : `these ${String(selection.size)} chats`;

            Alert.alert(`Delete ${label}?`, "They are deleted from your account for good, with their messages and files. This cannot be undone.", [
                { style: "cancel", text: "Cancel" },
                { onPress: () => runAction({ kind: "delete" }), style: "destructive", text: "Delete" },
            ]);

            return;
        }

        runAction(action);
    };

    // The running batch settles against the picks it started with, so they stay put until it ends.
    const cancelSelection = () => {
        if (!isActing) {
            setPicked(NO_SELECTION);
        }
    };
    const selectEvery = () => {
        if (!isActing) {
            setPicked(selectAll(listed.map((thread) => thread.id)));
        }
    };

    const isSelecting = selection.size > 0;
    const syncedAt = listed.length === 0 ? undefined : Math.max(...listed.map((thread) => thread.syncedAt));
    const notice = listNotice({ cacheChecked, isOffline, loadError, rowCount: listed.length });

    return (
        <View style={{ flex: 1 }}>
            {actionNotice
                ? (
                <Text accessibilityLiveRegion="polite" accessibilityRole="alert" style={{ padding: 16 }}>
                    {actionNotice}
                </Text>
                )
                : null}
            {isSelecting
                ? (
                <ThreadSelectionBar
                    count={selection.size}
                    disabled={manageChats.disabled || isActing}
                    onAction={onBarAction}
                    onCancel={cancelSelection}
                    onSelectAll={selectEvery}
                    reason={manageChats.reason}
                />
                )
                : null}
        <FlatList
            data={listed}
            extraData={selection}
            keyExtractor={(thread) => thread.id}
            ListHeaderComponent={(
                <>
                    <OfflineBanner syncedAt={syncedAt} />
                    {notice
                        ? (
                        <Text accessibilityRole="alert" style={{ padding: 16 }}>
                            {notice}
                        </Text>
                        )
                        : null}
                    <Link asChild href="/chat/new">
                        <Pressable
                            accessibilityHint={startChat.reason}
                            accessibilityRole="link"
                            accessibilityState={{ disabled: startChat.disabled }}
                            disabled={startChat.disabled}
                            style={{ opacity: startChat.disabled ? 0.5 : 1, padding: 16 }}
                        >
                            <Text style={{ fontWeight: "600" }}>New chat</Text>
                            {startChat.reason ? <Text style={{ fontSize: 12 }}>{startChat.reason}</Text> : null}
                        </Pressable>
                    </Link>
                    {unsavedChats.map((chat) => (
                        <UnsavedChatRow chat={chat} key={chat.key} />
                    ))}
                    <Link asChild href="/projects">
                        <Pressable accessibilityRole="link" style={{ padding: 16 }}>
                            <Text style={{ fontWeight: "600" }}>Projects</Text>
                        </Pressable>
                    </Link>
                    <Link asChild href="/skills">
                        <Pressable accessibilityRole="link" style={{ padding: 16 }}>
                            <Text style={{ fontWeight: "600" }}>Skills</Text>
                        </Pressable>
                    </Link>
                </>
              )}
            onEndReached={loadMore}
            onEndReachedThreshold={0.5}
            renderItem={({ item }) => (
                <ThreadListRow
                    href={`/chat/${item.id}`}
                    isSelected={selection.has(item.id)}
                    isSelecting={isSelecting}
                    onToggle={() => {
                        // The running batch settles against the picks it started with, so they stay put until it ends.
                        if (isActing) {
                            return;
                        }

                        hasPicked.current = true;
                        setPicked((current) => toggleSelected(current, item.id));
                    }}
                    title={item.title}
                >
                    {statusLine(item, statuses.get(item.id), isOffline, isLive)}
                </ThreadListRow>
            )}
        />
        </View>
    );
};

/** Keyed by the signed-in account, so the rows of one account never stay in screen state for the next. */
// eslint-disable-next-line react/function-component-definition -- the default export is declared inline (unicorn/default-export-style), which makes it a function declaration
export default function ThreadListScreen() {
    const { user } = useAuth();

    return <ThreadList key={user?.id ?? "none"} />;
}
