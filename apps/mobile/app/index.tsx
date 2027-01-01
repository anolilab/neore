import { api } from "@neore/backend/api";
import type { SnoozeEnd } from "@neore/client-runtime";
import { snoozeColumnsOf, snoozeUntil } from "@neore/client-runtime";
import { Link, useFocusEffect, useRouter } from "expo-router";
import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { AccessibilityInfo, Alert, FlatList, Platform, Pressable, Text, View } from "react-native";

import { useAuth } from "@/auth/auth-state";
import { CollectionHeader } from "@/chat/collections/collection-header";
import type { ListItem } from "@/chat/collections/list-items";
import { buildListItems, shownThreadIds } from "@/chat/collections/list-items";
import { isCommandWaiting, isSnoozedAt } from "@/chat/collections/status";
import { fill } from "@/chat/collections/text";
import type { CollectionChange } from "@/chat/collections/use-collection-controls";
import { useCollectionControls } from "@/chat/collections/use-collection-controls";
import { useExpiring } from "@/chat/collections/use-expiring";
import { forgetDeletedChats, forgetGoneChats, forgetUnlistedGoneChats } from "@/chat/gone-chats";
import { lastChatToReopen } from "@/chat/last-thread-store";
import { canClaimLaunchReopen } from "@/chat/launch-reopen";
import type { ListChanges } from "@/chat/list-changes";
import { withListChanges, withRowsBack } from "@/chat/list-changes";
import { returnedPrompts, useUnsavedChats } from "@/chat/returned-prompts";
import { searchText } from "@/chat/search/text";
import { isSettledRow, NOTHING_SETTLES, settleInputsOf } from "@/chat/settled";
import { SettledHeader } from "@/chat/settled-header";
import { SwipeRow } from "@/chat/swipe/swipe-row";
import type { SwipeChoice } from "@/chat/swipe/swipe-setting";
import { useSwipeActions } from "@/chat/swipe/use-swipe-actions";
import type { ThreadAction } from "@/chat/thread-actions";
import { applyThreadAction, describeResult, shouldDropFromList } from "@/chat/thread-actions";
import { ThreadListRow } from "@/chat/thread-list-row";
import type { ThreadSheet } from "@/chat/thread-menu/thread-action-sheet";
import { ThreadActionSheet } from "@/chat/thread-menu/thread-action-sheet";
import type { ThreadChange } from "@/chat/thread-menu/thread-changes";
import { threadChanges } from "@/chat/thread-menu/thread-changes";
import { readPagesUntilListed } from "@/chat/thread-pages";
import { isListed, markRemoved, splitRemoved } from "@/chat/thread-removals";
import { keepListed, NO_SELECTION, selectAll, toggleSelected, without } from "@/chat/thread-selection";
import type { BarAction } from "@/chat/thread-selection-bar";
import { ThreadSelectionBar } from "@/chat/thread-selection-bar";
import { snoozeLineOf, threadText, wakeWords } from "@/chat/thread-text";
import { UnsavedChatRow } from "@/chat/unsaved-chat-row";
import { useSnoozeClock } from "@/chat/use-snooze-clock";
import { useThreadReadAhead } from "@/chat/use-thread-read-ahead";
import { computersText } from "@/computers/text";
import { withCatch, withFinally } from "@/lib/guarded";
import { getClient } from "@/lib/lunora";
import { createSerialQueue } from "@/lib/serial-queue";
import { listReady } from "@/lib/splash-gate";
import { isNetworkFailure } from "@/offline/connectivity";
import { displayStatus } from "@/offline/labels";
import { isAtLeastAsNew, mergeRows } from "@/offline/merge";
import { OfflineBanner } from "@/offline/offline-banner";
import { useOffline, useWriteControl } from "@/offline/offline-context";
import { settleQuietly } from "@/offline/quietly";
import { useResumeTick } from "@/offline/resume-tick";
import type { ThreadPage } from "@/offline/thread-list";
import { combineFirstPage, listNotice, loadCachedCollections, loadCachedThreads, persistThreadPage, readLiveThreadList } from "@/offline/thread-list";
import type { CollectionRow, ShownStatus, ThreadRow } from "@/offline/types";
import { useHostStatuses } from "@/offline/use-host-statuses";
import { pullRequestText } from "@/pull-requests/text";
import { TravelZoneBanner } from "@/time-zone/travel-zone-banner";

/** How long an archive can be undone from the list. */
const UNDO_MS = 10_000;

/** The same after an Undo that did not bring every chat back: long enough for the server's request limit to end. */
const UNDO_AGAIN_MS = 90_000;

const NO_ROWS: ReadonlyArray<ThreadRow> = [];

/** Threads per request. The list asks for the next page when its end comes into view. */
const PAGE_SIZE = 100;

/** Pages read at once when archived chats fill them: such a page adds no row to scroll to the end of, so the list would stall. */
const MAX_PAGES_PER_LOAD = 5;

const fetchThreadPage = async (cursor: string | null, startedAt: number): Promise<ThreadPage> => {
    const data = await getClient().query(api.chat.composite.getThreadListData, { paginationOpts: { cursor, numItems: PAGE_SIZE } });
    // eslint-disable-next-line no-underscore-dangle -- `_id` is the Lunora document id, not a private field
    const onPage = new Set(data.threads.page.map((thread) => thread._id as string));
    // A collection's members come apart from the page, since one can sit past it. They ride the first read only: a later page that
    // carried them would show a listed chat on a page of archived ones, and the read-through of archived pages would stop there.
    // They pass the same checks as the page's rows.
    const read
        = cursor === null
            // eslint-disable-next-line no-underscore-dangle -- `_id` is the Lunora document id, not a private field
            ? [...data.threads.page, ...data.collectedThreads.filter((thread) => !onPage.has(thread._id as string))]
            : data.threads.page;

    return {
        collections: data.threadCollections.map((collection): CollectionRow => {
            /* eslint-disable no-underscore-dangle -- `_id` is the Lunora document id, not a private field */
            return {
                color: collection.color,
                id: collection._id,
                name: collection.name,
                syncedAt: startedAt,
                updatedAt: collection.updatedAt,
                ...collection.pinnedAt !== undefined && collection.pinnedAt !== null && { pinnedAt: collection.pinnedAt },
            };
            /* eslint-enable no-underscore-dangle */
        }),
        continueCursor: data.threads.continueCursor,
        // A locked thread's title is its content: it is listed, never saved to the device.
        // A chat whose delete has started is refused for good (`deletedIds`); the server may answer a read of it until its purge ends.
        deletedIds: new Set(
            read
                .filter((thread) => thread.deletingAt !== undefined && thread.deletingAt !== null)
                // eslint-disable-next-line no-underscore-dangle -- `_id` is the Lunora document id, not a private field
                .map((thread) => thread._id as string),
        ),
        isDone: data.threads.isDone,
        lockedIds: new Set(
            // eslint-disable-next-line no-underscore-dangle -- `_id` is the Lunora document id, not a private field
            read.filter((thread) => thread.lockedAt !== undefined && thread.lockedAt !== null).map((thread) => thread._id as string),
        ),
        // A chat whose delete has started is still on the server until its purge ends: it is gone for the person already.
        rows: read.filter((thread) => thread.deletingAt === undefined || thread.deletingAt === null).map((thread): ThreadRow => {
            /* eslint-disable no-underscore-dangle -- `_id` and `_creationTime` are the Lunora document fields, not private ones */
            return {
                id: thread._id,
                status: thread.status,
                syncedAt: startedAt,
                title: thread.title || "Untitled",
                updatedAt: thread.updatedAt ?? thread._creationTime,
                ...thread.awaitingInput !== undefined && thread.awaitingInput !== null && { awaitingInput: thread.awaitingInput },
                ...thread.collectionId !== undefined && thread.collectionId !== null && { collectionId: thread.collectionId },
                ...thread.inputNeededUntil !== undefined && thread.inputNeededUntil !== null && { inputNeededUntil: thread.inputNeededUntil },
                ...thread.lockedAt !== undefined && thread.lockedAt !== null && { isLocked: true as const },
                ...thread.lastReplyAt !== undefined && thread.lastReplyAt !== null && { lastReplyAt: thread.lastReplyAt },
                ...thread.lastViewedAt !== undefined && thread.lastViewedAt !== null && { lastViewedAt: thread.lastViewedAt },
                ...thread.runner === "host" && { runner: "host" as const },
                settle: {
                    isPinned: thread.pinnedAt !== undefined && thread.pinnedAt !== null,
                    ...thread.lastUserMessageAt !== undefined && thread.lastUserMessageAt !== null && { lastUserMessageAt: thread.lastUserMessageAt },
                    ...thread.pullRequestEventAt !== undefined && thread.pullRequestEventAt !== null && { pullRequestEventAt: thread.pullRequestEventAt },
                },
                ...thread.snoozedUntil !== undefined && thread.snoozedUntil !== null && { snoozedUntil: thread.snoozedUntil },
                ...thread.snoozePullRequestSince !== undefined && thread.snoozePullRequestSince !== null && { snoozePullRequestSince: thread.snoozePullRequestSince },
                ...thread.snoozeWake !== undefined && thread.snoozeWake !== null && { snoozeWake: thread.snoozeWake },
            };
            /* eslint-enable no-underscore-dangle */
        }),
    };
};

/** The person's settle setting and schedules. A failed read settles nothing: every chat stays where it is. */
const fetchSettleInputs = async () => {
    const client = getClient();

    try {
        const [settings, resumable] = await Promise.all([
            client.query(api.auth.functions.getUserSettings, {}),
            client.query(api.chat.composite.getResumableThreadIds, {}),
        ]);

        return settleInputsOf(settings, resumable);
    } catch {
        return NOTHING_SETTLES;
    }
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
    const resumeTick = useResumeTick();
    // New chats left with messages that did not go through: listed to reopen, gone once their messages are sent or discarded.
    const unsavedChats = useUnsavedChats(returnedPrompts);
    const startChat = useWriteControl("start");
    const manageChats = useWriteControl("manage");
    const statuses = useHostStatuses();
    const [threads, setThreads] = useState<ThreadRow[]>([]);
    const [collections, setCollections] = useState<CollectionRow[]>([]);
    // The collections the person folded away: a header stays, its chats leave the list.
    const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
    // The settled chats are folded away until the person opens the group.
    const [isSettledOpen, setIsSettledOpen] = useState(false);
    const [settleInputs, setSettleInputs] = useState(NOTHING_SETTLES);
    const [isSnoozedOpen, setIsSnoozedOpen] = useState(false);
    const swipeActions = useSwipeActions();
    // The chat a swipe asked the snooze choices for.
    const [sheet, setSheet] = useState<{ kind: ThreadSheet; thread: ThreadRow }>();
    // The chats the last archive put away, while it can be undone.
    const [undoable, setUndoable] = useExpiring<ReadonlyArray<ThreadRow>>(UNDO_MS);
    // When the list was last read, for the snoozes that have ended by then.
    const [readAt, setReadAt] = useSnoozeClock(threads);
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
    const readAhead = useThreadReadAhead({ accountId: userId, cache, isBusy: isActing || picked.size > 0, isOffline, isSignedIn: status === "signed-in" && hasToken });
    const [actionNotice, setActionNotice] = useState<string | undefined>();
    // Read the list again: after a delete that removed fewer chats than it was asked to, none is known to be gone.
    const [rereadTick, setRereadTick] = useState(0);
    // When each chat was removed here, so a read that started before then does not bring it back.
    const removedAt = useRef(new Map<string, number>());
    // The same for a chat snoozed, woken or restored here.
    const changes = useRef<ListChanges>(new Map());
    // The actions on chats run one after another: a second swipe made while the first is out waits for it.
    const [inTurn] = useState(createSerialQueue);
    // Set once the person picks a row: the launch reopen must not push a chat over a selection begun meanwhile.
    const hasPicked = useRef(false);
    // Moves on with every first-page read: a page still coming from before it belongs to a list that is gone.
    const listRead = useRef(0);

    /** Chats that are deleted leave the list, and a read that began before does not bring them back. */
    const dropRows = useCallback((ids: ReadonlyArray<string>) => {
        if (ids.length === 0) {
            return;
        }

        markRemoved(removedAt.current, ids);
        setThreads((current) => current.filter((thread) => !ids.includes(thread.id)));
    }, []);

    useEffect(() => {
        if (status !== "signed-in") {
            return undefined;
        }

        let isCancelled = false;

        // The saved list paints first. Live rows replace it when they arrive, and a cached row never replaces a newer live one.
        const showCached = async () => {
            const [cached, cachedCollections] = await Promise.all([loadCachedThreads(cache), loadCachedCollections(cache)]);

            if (!isCancelled) {
                if (!hasLiveData.current && cached.length > 0) {
                    setThreads((current) => mergeRows(current, cached));
                    setCollections(cachedCollections);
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

            const settleRead = fetchSettleInputs();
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

                    const { removed, shown } = splitRemoved(withListChanges(read, changes.current), removedAt.current);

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

                    // The answer holds the whole collection list: a collection missing from it is gone.
                    if (result.page.collections !== undefined) {
                        setCollections(result.page.collections);
                    }

                    setReadAt(result.startedAt);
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

                    // A chat deleted elsewhere is missing from the list, which proves it only for a list read to its end: the server is asked.
                    settleQuietly(async () =>
                        dropRows(
                            await forgetUnlistedGoneChats(
                                getClient(),
                                { cache, userId },
                                result.page.rows.map((thread) => thread.id),
                            ),
                        ),
                    );

                    // Last, so the list paints without it: until it answers, no chat has settled.
                    const inputs = await settleRead;

                    if (!isCancelled) {
                        setSettleInputs(inputs);
                        // After the list is shown and what it settles is in.
                        settleQuietly(readAhead.afterListRead(shown, result.startedAt));
                    }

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
    }, [cache, dropRows, hasToken, readAhead, refreshTick, reportRead, rereadTick, resumeTick, setReadAt, status, userId]);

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

            const page = { ...read, rows: splitRemoved(withListChanges(read.rows, changes.current), removedAt.current).shown };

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
                        // A chat folded away with the snoozed or the settled ones adds no row to scroll to either.
                        isShown: (row) =>
                            isListed(row) && (isSnoozedOpen || !isSnoozedAt(row, readAt)) && (isSettledOpen || !isSettledRow(row, settleInputs, readAt)),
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
    const items = buildListItems({
        collapsed,
        collections,
        isSettled: (thread) => isSettledRow(thread, settleInputs, readAt),
        isSettledOpen,
        isSnoozedOpen,
        now: readAt,
        showStatus: isLive,
        threads,
    });
    const onScreen = shownThreadIds(items);
    // A refresh that removes a chat, or a fold that hides one, must not leave it picked: only the chats on screen count.
    const selection = keepListed(picked, onScreen);

    // An outcome is told above the rows, and read out on iOS (queued, so the new selected count does not cut it short).
    const tell = (message: string) => {
        setActionNotice(message);

        if (Platform.OS === "ios") {
            AccessibilityInfo.announceForAccessibilityWithOptions(message, { queue: true });
        }
    };

    const onCollectionChange = (change: CollectionChange) => {
        if (change.kind !== "reread") {
            // What the call took in or archived is no longer picked; it is picked again only by a new choice.
            setPicked((current) => without(current, change.ids));
        }

        if (change.kind === "archived") {
            const archived = new Set(change.ids);

            // After the answer, never before: the members leave their section, and stay filed (the header counts them).
            setThreads((current) =>
                current.map((thread) => {
                    return { ...thread, ...archived.has(thread.id) && { status: "archived" } };
                }),
            );
        }

        // The list answers for what the call did to the collections and chats it did not name.
        setRereadTick((tick) => tick + 1);
    };

    const controls = useCollectionControls({
        canWrite: !manageChats.disabled,
        collections,
        notify: tell,
        onChange: onCollectionChange,
        selection,
        threads,
    });

    // The saved copies follow, or the next partial read would paint the old state from them. A locked chat has none.
    const keepSaved = (rows: ReadonlyArray<ThreadRow>) => {
        const saved = withListChanges(rows, changes.current).filter((row) => !row.isLocked);

        settleQuietly(cache?.saveThreads(saved));
    };

    const settleSnooze = (ids: ReadonlyArray<string>, until: SnoozeEnd | undefined) => {
        const at = Date.now();
        const snooze = { ...snoozeColumnsOf(until, at), snoozeWake: undefined };

        for (const id of ids) {
            changes.current.set(id, { at, patch: { ...changes.current.get(id)?.patch, ...snooze } });
        }

        setThreads((current) => withListChanges(current, changes.current));
        keepSaved(threads.filter((thread) => ids.includes(thread.id)));
    };

    // `asked`: the rows of the chats an Undo asked back; none for a chat restored from its title, which the next read brings.
    const settleRestore = (ids: ReadonlyArray<string>, asked: ReadonlyArray<ThreadRow>) => {
        const at = Date.now();
        const back = asked.filter((row) => ids.includes(row.id));

        for (const row of back) {
            removedAt.current.delete(row.id);
            changes.current.set(row.id, { at, patch: { ...changes.current.get(row.id)?.patch, status: row.status } });
        }

        setThreads((current) => withRowsBack(current, withListChanges(back, changes.current)));
        keepSaved(back);

        if (asked.length === 0) {
            setRereadTick((tick) => tick + 1);
        }

        // What an Undo did not bring back can be asked for again: the list shows no archived chat to do it from.
        const missing = asked.filter((row) => !ids.includes(row.id));

        setUndoable(missing.length > 0 ? missing : undefined, UNDO_AGAIN_MS);
    };

    // What an action did to the chats shows here at once, whether it ran on this screen or from a chat's title.
    const settleAction = async ({ action, result }: ThreadChange, asked: ReadonlyArray<ThreadRow> = NO_ROWS) => {
        const { done } = result;

        if (shouldDropFromList(action) && done.length > 0) {
            markRemoved(removedAt.current, done);
            setThreads((current) => current.filter((thread) => !done.includes(thread.id)));
        }

        if (action.kind === "restore") {
            settleRestore(done, asked);
        } else {
            // An archived chat keeps its saved messages (it still opens), and stays the one to reopen on the next launch.
            const archived = action.kind === "archive" ? threads.filter((thread) => done.includes(thread.id)) : NO_ROWS;

            setUndoable(archived.length > 0 ? archived : undefined);
        }

        if (action.kind === "snooze" || action.kind === "unsnooze") {
            settleSnooze(done, action.kind === "snooze" ? action.until : undefined);
        } else if (action.kind === "delete") {
            if (done.length > 0) {
                await forgetDeletedChats({ cache, userId }, done);
            }

            // A chat it could not delete may be gone already, deleted elsewhere: then it leaves this phone as well.
            settleQuietly(async () => dropRows(await forgetGoneChats(getClient(), { cache, userId }, result.failed)));
        }

        // Which chats a short delete left is not known: the server's list is read again.
        if (result.deletedCount !== undefined) {
            setRereadTick((tick) => tick + 1);
        }

        setPicked((current) => without(current, done));
        tell(describeResult(action, result));
    };

    const onThreadChange = useEffectEvent((change: ThreadChange) => {
        settleQuietly(settleAction(change));
    });

    useEffect(() => threadChanges.subscribe((change) => onThreadChange(change)), []);

    const runAction = (action: ThreadAction, threadIds: ReadonlyArray<string>, undoneRows?: ReadonlyArray<ThreadRow>) =>
        inTurn(async () => {
            setIsActing(true);
            setActionNotice(undefined);
            await settleAction({ action, result: await applyThreadAction(getClient(), action, threadIds) }, undoneRows);
            setIsActing(false);
        });

    // Always asked, by the bar and by a swipe.
    const confirmDelete = (threadIds: ReadonlyArray<string>) => {
        const label = threadIds.length === 1 ? "this chat" : `these ${String(threadIds.length)} chats`;

        Alert.alert(`Delete ${label}?`, "They are deleted from your account for good, with their messages and files. This cannot be undone.", [
            { style: "cancel", text: "Cancel" },
            { onPress: () => runAction({ kind: "delete" }, threadIds), style: "destructive", text: "Delete" },
        ]);
    };

    const onSwipe = (choice: Exclude<SwipeChoice, "none">, thread: ThreadRow, isSnoozed: boolean) => {
        hasPicked.current = true;

        if (choice === "delete") {
            confirmDelete([thread.id]);
        } else if (choice === "archive") {
            runAction({ kind: "archive" }, [thread.id]);
        } else if (isSnoozed) {
            runAction({ kind: "unsnooze" }, [thread.id]);
        } else {
            setSheet({ kind: "snooze", thread });
        }
    };

    const onBarAction = (action: BarAction) => {
        if (isActing) {
            return;
        }

        if (action.kind === "snooze") {
            runAction({ kind: "snooze", until: snoozeUntil(action.choice, new Date()) }, [...selection]);

            return;
        }

        if (action.kind === "delete") {
            confirmDelete([...selection]);

            return;
        }

        runAction(action, [...selection]);
    };

    // The running batch settles against the picks it started with, so they stay put until it ends.
    const cancelSelection = () => {
        if (!isActing) {
            setPicked(NO_SELECTION);
        }
    };
    const selectEvery = () => {
        if (!isActing) {
            setPicked(selectAll(onScreen));
        }
    };

    const isSelecting = selection.size > 0;
    const canSwipe = !isSelecting && !manageChats.disabled;
    const words = threadText();
    const syncedAt = listed.length === 0 ? undefined : Math.max(...listed.map((thread) => thread.syncedAt));
    const notice = listNotice({ cacheChecked, isOffline, loadError, rowCount: listed.length });

    /** The row above a group: a collection, the snoozed chats or the settled ones. */
    const sectionHeader = (item: Exclude<ListItem, { kind: "thread" }>) => {
        if (item.kind === "collection") {
            return (
                <CollectionHeader
                    collection={item.collection}
                    isCollapsed={item.isCollapsed}
                    onOpenMenu={isSelecting || controls.openMenu === undefined ? undefined : () => controls.openMenu?.(item.collection)}
                    onToggle={() => {
                        setCollapsed((current) => {
                            const next = new Set(current);

                            if (!next.delete(item.collection.id)) {
                                next.add(item.collection.id);
                            }

                            return next;
                        });
                    }}
                    summary={item.summary}
                    text={controls.text}
                />
            );
        }

        if (item.kind === "settled") {
            return (
                <SettledHeader
                    count={item.count}
                    isCollapsed={item.isCollapsed}
                    onToggle={() => {
                        setIsSettledOpen((current) => !current);
                    }}
                    text={controls.text.settledCount}
                />
            );
        }

        return (
            <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: !item.isCollapsed }}
                onPress={() => setIsSnoozedOpen(item.isCollapsed)}
                style={{ minHeight: 44, padding: 16 }}
            >
                <Text style={{ fontWeight: "600" }}>{`${fill(words.snoozedSection, { count: item.count })} ${item.isCollapsed ? "▸" : "▾"}`}</Text>
            </Pressable>
        );
    };

    return (
        <View style={{ flex: 1 }}>
            {actionNotice
                ? (
                <Text accessibilityLiveRegion="polite" accessibilityRole="alert" style={{ padding: 16 }}>
                    {actionNotice}
                </Text>
                )
                : null}
            {undoable && !manageChats.disabled
                ? (
                <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ disabled: isActing }}
                    disabled={isActing}
                    onPress={() => {
                        setUndoable(undefined);
                        runAction({ kind: "restore" }, undoable.map((row) => row.id), undoable);
                    }}
                    style={{ justifyContent: "center", minHeight: 44, paddingHorizontal: 16 }}
                >
                    <Text style={{ fontWeight: "600" }}>{words.undo}</Text>
                </Pressable>
                )
                : null}
            {controls.offer
                ? (
                <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ disabled: controls.isBusy }}
                    disabled={controls.isBusy}
                    onPress={controls.restore}
                    style={{ minHeight: 44, paddingHorizontal: 16 }}
                >
                    <Text style={{ fontWeight: "600" }}>{controls.restoreLabel}</Text>
                </Pressable>
                )
                : null}
            {isSelecting
                ? (
                <ThreadSelectionBar
                    addToCollectionLabel={controls.text.addToCollection}
                    client={getClient}
                    disabled={manageChats.disabled || isActing}
                    onAction={onBarAction}
                    onAddToCollection={controls.openPicker}
                    onCancel={cancelSelection}
                    onSelectAll={selectEvery}
                    reason={manageChats.reason}
                    threadIds={selection}
                />
                )
                : null}
        <FlatList
            data={items}
            extraData={selection}
            keyExtractor={(item) => item.key}
            ListHeaderComponent={(
                <>
                    <OfflineBanner syncedAt={syncedAt} />
                    <TravelZoneBanner />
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
                    <Link asChild href="/search">
                        <Pressable accessibilityRole="link" style={{ padding: 16 }}>
                            <Text style={{ fontWeight: "600" }}>{searchText().title}</Text>
                        </Pressable>
                    </Link>
                    {unsavedChats.map((chat) => (
                        <UnsavedChatRow chat={chat} key={chat.key} />
                    ))}
                    <Link asChild href="/computers">
                        <Pressable accessibilityRole="link" style={{ padding: 16 }}>
                            <Text style={{ fontWeight: "600" }}>{computersText().entry}</Text>
                        </Pressable>
                    </Link>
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
                    <Link asChild href="/pull-requests">
                        <Pressable accessibilityRole="link" style={{ padding: 16 }}>
                            <Text style={{ fontWeight: "600" }}>{pullRequestText().title}</Text>
                        </Pressable>
                    </Link>
                </>
              )}
            onEndReached={loadMore}
            onEndReachedThreshold={0.5}
            renderItem={({ item }) => {
                if (item.kind !== "thread") {
                    return sectionHeader(item);
                }

                const { isMember, isSnoozed, thread } = item;
                const swipes = canSwipe ? [swipeActions.right, swipeActions.left].filter((choice) => choice !== "none") : [];

                return (
                <SwipeRow
                    actions={swipeActions}
                    isEnabled={canSwipe}
                    isSnoozed={isSnoozed}
                    onSwipe={(choice) => onSwipe(choice, thread, isSnoozed)}
                    text={words}
                >
                <ThreadListRow
                    actions={[...new Set(swipes)].map((choice) => {
                        return { label: choice === "snooze" && isSnoozed ? words.wake : words[choice], name: choice, onPress: () => onSwipe(choice, thread, isSnoozed) };
                    })}
                    href={`/chat/${thread.id}`}
                    isDimmed={isSnoozed}
                    isIndented={isMember}
                    isSelected={selection.has(thread.id)}
                    isSelecting={isSelecting}
                    onToggle={() => {
                        // The running batch settles against the picks it started with, so they stay put until it ends.
                        if (isActing) {
                            return;
                        }

                        hasPicked.current = true;
                        setPicked((current) => toggleSelected(current, thread.id));
                    }}
                    title={thread.title}
                >
                    {isCommandWaiting(thread, readAt) ? <Text style={{ fontSize: 12, fontWeight: "600" }}>{controls.text.stateNeedsYou}</Text> : null}
                    {statusLine(thread, statuses.get(thread.id), isOffline, isLive)}
                    {isSnoozed ? <Text style={{ fontSize: 12 }}>{snoozeLineOf(thread, words)}</Text> : null}
                    {!isSnoozed && thread.snoozeWake ? <Text style={{ fontSize: 12, fontWeight: "600" }}>{wakeWords(thread.snoozeWake, words)}</Text> : null}
                </ThreadListRow>
                </SwipeRow>
                );
            }}
        />
            {controls.overlays}
            {sheet
                ? (
                <ThreadActionSheet
                    client={getClient}
                    isArchived={false}
                    isSnoozed={false}
                    onAction={(action) => runAction(action, [sheet.thread.id])}
                    onClose={() => setSheet(undefined)}
                    onOpen={(kind) => setSheet({ ...sheet, kind })}
                    sheet={sheet.kind}
                    threadId={sheet.thread.id}
                    title={sheet.thread.title}
                />
                )
                : null}
        </View>
    );
};

/** Keyed by the signed-in account, so the rows of one account never stay in screen state for the next. */
// eslint-disable-next-line react/function-component-definition -- the default export is declared inline (unicorn/default-export-style), which makes it a function declaration
export default function ThreadListScreen() {
    const { user } = useAuth();

    return <ThreadList key={user?.id ?? "none"} />;
}
