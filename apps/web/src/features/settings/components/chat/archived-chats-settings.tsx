"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { ARCHIVED_SEARCH_MAX_QUERY } from "@neore/backend/chat/archived-threads";
import type { Id } from "@neore/backend/dataModel";
import { Alert, AlertDescription } from "@neore/ui/components/alert";
import { Button } from "@neore/ui/components/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@neore/ui/components/card";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import { Skeleton } from "@neore/ui/components/skeleton";
import { TrayArrowUpIcon } from "@phosphor-icons/react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

import { useUpdateThread } from "@/features/chat/core/hooks/use-threads";
import shownChatTitle from "@/features/chat/lib/shown-chat-title";
import { useModalState } from "@/features/layout/hooks/use-ui-state";
import type { ArchivedChat } from "@/features/settings/hooks/use-archived-chats";
import { ARCHIVED_CHATS_ROOT, useArchivedChats } from "@/features/settings/hooks/use-archived-chats";
import useDebouncedValue from "@/hooks/use-debounced-value";
import { showError } from "@/lib/toast";

import KeptChatMark from "./kept-chat-mark";

/** How long the box rests before a search is asked: one request per pause in typing, not one per key. */
const SEARCH_DEBOUNCE_MS = 300;

/** The focus target once no row is left to take it: the search box (never a thread id, so it names no button). */
const SEARCH_BOX = "search-box";

interface ArchivedChatRowProps {
    isBusy: boolean;
    locale: string;
    onOpen: () => void;
    onUnarchive: (row: ArchivedChat) => void;
    registerButton: (threadId: string, node: HTMLButtonElement | null) => void;
    row: ArchivedChat;
}

const ArchivedChatRow: FC<ArchivedChatRowProps> = ({ isBusy, locale, onOpen, onUnarchive, registerButton, row }) => {
    const { t } = useLingui();
    const title = row.isLocked ? t`Locked chat` : (shownChatTitle(row.title, t`New chat`) ?? t`Untitled chat`);
    const where = [row.projectTitle, row.folder, row.computerName].filter((part): part is string => part !== undefined && part !== "");
    const archivedOn = row.archivedAt === undefined ? undefined : new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(row.archivedAt);

    return (
        <li className="flex items-center gap-3 py-3">
            <div className="min-w-0 flex-1">
                <Link
                    className="text-foreground block truncate text-sm font-medium underline-offset-4 hover:underline"
                    onClick={onOpen}
                    params={{ threadId: row.threadId }}
                    to="/chat/$threadId"
                >
                    {title}
                </Link>
                {where.length > 0 && (
                    <p className="text-muted-foreground truncate text-xs" dir="auto">
                        {where.join(" · ")}
                    </p>
                )}
                {archivedOn !== undefined && <p className="text-muted-foreground text-xs">{t`Archived ${archivedOn}`}</p>}
                {row.isLocked && <p className="text-muted-foreground text-xs">{t`Unlock this chat to restore it.`}</p>}
                {row.isKept === true && <KeptChatMark threadId={row.threadId} title={title} />}
            </div>
            {!row.isLocked && (
                <Button
                    aria-label={t`Unarchive ${title}`}
                    disabled={isBusy}
                    onClick={() => onUnarchive(row)}
                    ref={(node) => registerButton(row.threadId, node)}
                    size="sm"
                    variant="outline"
                >
                    <TrayArrowUpIcon aria-hidden="true" className="mr-2 size-4" />
                    {t`Unarchive`}
                </Button>
            )}
        </li>
    );
};

const ArchivedChatsSettings: FC = () => {
    const { i18n, t } = useLingui();
    const queryClient = useQueryClient();
    const updateThread = useUpdateThread();
    const { close: closeSettings } = useModalState("settings");
    const searchId = useId();
    const hintId = useId();
    const searchRef = useRef<HTMLInputElement>(null);
    const buttonRefs = useRef(new Map<string, HTMLButtonElement>());
    const [search, setSearch] = useState("");
    // Rows just unarchived are hidden at once; the refetch that follows makes it true on the server's side too.
    const [removed, setRemoved] = useState<ReadonlySet<string>>(() => new Set());
    const [busyId, setBusyId] = useState<string | undefined>();
    // Set by the unarchive, read once the list has re-rendered without the row.
    const focusTarget = useRef<string | undefined>(undefined);

    const query = useDebouncedValue(search.trim(), SEARCH_DEBOUNCE_MS, (candidate) => candidate === "");
    const isSearching = query !== "";
    const archived = useArchivedChats(query);
    const { data, fetchNextPage, hasNextPage, isError, isFetchingNextPage, isPending, refetch } = archived;
    // Typed but not yet asked: the list on screen is for the earlier text.
    const isSettling = search.trim() !== query;

    const rows = useMemo(() => (data?.pages ?? []).flatMap((page) => page.page).filter((row) => !removed.has(row.threadId)), [data, removed]);

    // Focus moves after the list has re-rendered without the row: a row's button is gone by then.
    useEffect(() => {
        const wanted = focusTarget.current;

        if (wanted === undefined) {
            return;
        }

        focusTarget.current = undefined;
        (buttonRefs.current.get(wanted) ?? searchRef.current)?.focus();
    }, [rows]);

    const registerButton = useCallback((threadId: string, node: HTMLButtonElement | null) => {
        if (node === null) {
            buttonRefs.current.delete(threadId);
        } else {
            buttonRefs.current.set(threadId, node);
        }
    }, []);

    const handleUnarchive = async (row: ArchivedChat) => {
        setBusyId(row.threadId);

        try {
            await updateThread({ status: "active", threadId: row.threadId as Id<"threads"> });
        } catch (error) {
            setBusyId(undefined);
            showError(error as Error);

            return;
        }

        const index = rows.findIndex((candidate) => candidate.threadId === row.threadId);
        // The next row that can be restored, else the one before it, else the search box.
        const neighbour = [...rows.slice(index + 1), ...rows.slice(0, index).toReversed()].find((candidate) => !candidate.isLocked);

        setBusyId(undefined);
        setRemoved((current) => new Set(current).add(row.threadId));
        focusTarget.current = neighbour?.threadId ?? SEARCH_BOX;
        toast.success(t`Chat unarchived`);
        void queryClient.invalidateQueries({ queryKey: [ARCHIVED_CHATS_ROOT] });
    };

    const retry = () => {
        void refetch();
    };
    const loadMore = () => {
        void fetchNextPage();
    };
    const unarchive = (candidate: ArchivedChat) => {
        void handleUnarchive(candidate);
    };

    const count = rows.length;
    // Inside `t`: a bare `plural()` compiles to the global i18n, which this app never activates.
    // eslint-disable-next-line no-restricted-syntax -- the macro compiles this to a message, not a string conversion
    let summary = t`${plural(count, { one: "# archived chat", other: "# archived chats" })}`;
    let partialNote = "";

    if (isSearching) {
        // eslint-disable-next-line no-restricted-syntax -- the macro compiles this to a message, not a string conversion
        summary = t`${plural(count, { one: "# matching chat", other: "# matching chats" })}`;
    }

    if (hasNextPage) {
        partialNote = isSearching ? t`Not every archived chat has been searched yet.` : t`More archived chats are available.`;
    }

    let emptyText = t`No archived chats yet.`;

    if (isSearching) {
        emptyText = hasNextPage ? t`No match in the archived chats searched so far.` : t`No archived chats match “${query}”.`;
    }

    const note = partialNote === "" ? "" : `. ${partialNote}`;
    const status = isPending || isError ? "" : `${summary}${note}`;

    return (
        <Card>
            <CardHeader>
                <CardTitle>{t`Archived chats`}</CardTitle>
                <CardDescription>{t`Find a chat by its title, project, folder or computer, and bring it back to your chat list.`}</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
                <div className="space-y-2">
                    <Label htmlFor={searchId}>{t`Search archived chats`}</Label>
                    <Input
                        aria-describedby={hintId}
                        autoComplete="off"
                        id={searchId}
                        maxLength={ARCHIVED_SEARCH_MAX_QUERY}
                        onChange={(event) => setSearch(event.target.value)}
                        ref={searchRef}
                        spellCheck={false}
                        type="search"
                        value={search}
                    />
                    <p className="text-muted-foreground text-xs" id={hintId}>
                        {t`Searches the title, project name, folder path and computer name.`}
                    </p>
                </div>

                <p aria-live="polite" className="text-muted-foreground text-sm" role="status">
                    {status}
                </p>

                {isError && (
                    <Alert variant="destructive">
                        <AlertDescription className="flex items-center justify-between gap-3">
                            {t`Could not load archived chats.`}
                            <Button onClick={retry} size="sm" variant="outline">
                                {t`Try again`}
                            </Button>
                        </AlertDescription>
                    </Alert>
                )}

                {isPending && !isError && (
                    <div aria-busy="true" className="space-y-3">
                        <span className="sr-only">{t`Loading archived chats`}</span>
                        <Skeleton className="h-12 w-full" />
                        <Skeleton className="h-12 w-full" />
                        <Skeleton className="h-12 w-full" />
                    </div>
                )}

                {!isPending && !isError && count === 0 && <p className="text-muted-foreground py-6 text-center text-sm">{emptyText}</p>}

                {count > 0 && (
                    <ul aria-busy={isSettling} className="divide-border divide-y">
                        {rows.map((row) => (
                            <ArchivedChatRow
                                isBusy={busyId === row.threadId}
                                key={row.threadId}
                                locale={i18n.locale}
                                onOpen={closeSettings}
                                onUnarchive={unarchive}
                                registerButton={registerButton}
                                row={row}
                            />
                        ))}
                    </ul>
                )}

                {hasNextPage && (
                    <Button disabled={isFetchingNextPage} onClick={loadMore} variant="outline">
                        {isSearching ? t`Search more chats` : t`Show more`}
                    </Button>
                )}
            </CardContent>
        </Card>
    );
};

export default ArchivedChatsSettings;
