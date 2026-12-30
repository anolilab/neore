"use client";

import { useLingui } from "@lingui/react/macro";
import { registerThreadShard } from "@neore/client-runtime";
import { Avatar, AvatarFallback, AvatarImage } from "@neore/ui/components/avatar";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { Skeleton } from "@neore/ui/components/skeleton";
import cn from "@neore/ui/utils/cn";
import formatTimeAgo from "@neore/ui/utils/relative-time";
import { BuildingsIcon, EnvelopeIcon } from "@phosphor-icons/react";
import type { QueryClient } from "@tanstack/react-query";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import type { FC, MouseEvent } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { matchesWithinWords } from "@/components/command-palette-scope";
import { useAuthActiveOrganization, useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { recordSearch } from "@/features/chat/thread-list/lib/recent-searches";
import { useThreadListUIStore } from "@/features/chat/thread-list/stores/thread-list-ui-store";
import { isOwnAvatarSource } from "@/features/chat/thread-list/thread-participants";
import { useCRPC } from "@/lib/lunora/crpc";

import { handOffFocus, SHARED_GONE_ATTRIBUTE, SHARED_ROW_ATTRIBUTE } from "./focus-handoff";
import { announceShared } from "./shared-announcer";
import type { SharedThreadRow } from "./shared-threads";
import { isStaleShareRefusal } from "./shared-threads";
import { invalidateSharedThreads, useSharedThreads } from "./use-shared-threads";

/** The share a refused row was: a re-share as another source or level is not the share that was refused. */
interface GoneMark {
    permission: SharedThreadRow["permission"];
    via: SharedThreadRow["via"];
}

const isSameShare = (row: SharedThreadRow | undefined, mark: GoneMark | undefined): boolean =>
    row !== undefined && mark !== undefined && row.permission === mark.permission && row.via === mark.via;

type Probe = "failed" | "gone" | "open";

/** Asks the backend whether the caller can still open the chat, with a fresh read: a refusal is "gone", any other failure is not. */
const probeOpen = async (queryClient: QueryClient, crpc: ReturnType<typeof useCRPC>, threadId: string, userId: string): Promise<Probe> => {
    try {
        const options = crpc.chat.sharing.getMyThreadAccess.queryOptions({ threadId: threadId as never }, { live: false });

        await queryClient.fetchQuery({
            ...options,
            // The check is the signed-in account's: its key says whose, so one account's check, still in flight when the account
            // changes, is never joined by the next account's.
            queryKey: [...options.queryKey, userId],
            retry: false,
            staleTime: 0,
        });

        return "open";
    } catch (error) {
        return isStaleShareRefusal(error) ? "gone" : "failed";
    }
};

interface SharedThreadItemProps {
    isGone: boolean;
    isOpening: boolean;
    onFocused: () => void;
    onOpen: (row: SharedThreadRow, event: MouseEvent) => void;
    row: SharedThreadRow;
    shouldFocus: boolean;
}

const GoneRow: FC<{ onFocused: () => void; row: SharedThreadRow; shouldFocus: boolean }> = ({ onFocused, row, shouldFocus }) => {
    const { t } = useLingui();
    const reference = useRef<HTMLLIElement>(null);
    const { threadId } = row;

    // The link the person pressed is gone: focus stays on its row, so a keyboard user is not sent back to the top of the page. Only
    // the refusal that just happened takes focus: a row that mounts again (a search, a refetch) leaves it where it is.
    useEffect(() => {
        if (!shouldFocus) {
            return;
        }

        reference.current?.focus();
        onFocused();
    }, [onFocused, shouldFocus]);

    // A refetch can drop the row while it holds focus: focus then goes to the nearest remaining row (`focus-handoff.ts`).
    useLayoutEffect(() => {
        const element = reference.current;

        return () => {
            if (element !== null) {
                handOffFocus(element, threadId);
            }
        };
    }, [threadId]);

    return (
        <li
            {...{ [SHARED_ROW_ATTRIBUTE]: threadId, [SHARED_GONE_ATTRIBUTE]: "" }}
            className="text-muted-foreground flex items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] focus-visible:ring-2 focus-visible:outline-none"
            ref={reference}
            tabIndex={-1}
        >
            <span className="truncate">{row.title || t`Shared chat`}</span>
            <span className="shrink-0 text-xs">{t`No longer shared`}</span>
        </li>
    );
};

const LiveRow: FC<Omit<SharedThreadItemProps, "isGone" | "onFocused" | "shouldFocus">> = ({ isOpening, onOpen, row }) => {
    const { i18n, t } = useLingui();
    const title = row.title || t`Shared chat`;
    const canEdit = row.permission !== "read";
    const source = row.via === "organization" ? t`Shared with your organization` : t`Shared with you`;
    const SourceIcon = row.via === "organization" ? BuildingsIcon : EnvelopeIcon;
    const reference = useRef<HTMLLIElement>(null);
    const { threadId } = row;

    // A refresh can drop the row while its link holds focus: focus then goes where a refused row's would (`focus-handoff.ts`).
    useLayoutEffect(() => {
        const element = reference.current;

        return () => {
            if (element !== null) {
                handOffFocus(element, threadId);
            }
        };
    }, [threadId]);

    return (
        <li {...{ [SHARED_ROW_ATTRIBUTE]: row.threadId }} ref={reference}>
            <Link
                aria-busy={isOpening}
                className="hover:bg-surface-row-hover focus-visible:ring-ring flex items-center gap-2 rounded-lg px-2 py-1.5 focus-visible:ring-2 focus-visible:outline-none"
                onAuxClick={(event) => {
                    registerThreadShard(row.threadId, row.ownerId);

                    // The middle button opens the chat in a new tab; the right one opens a menu.
                    if (event.button === 1) {
                        recordSearch(useThreadListUIStore.getState().sharedQuery);
                    }
                }}
                onClick={(event) => onOpen(row, event)}
                params={{ threadId: row.threadId }}
                search={{}}
                to="/chat/$threadId"
            >
                <Avatar className="size-6" size="sm">
                    {row.owner.image && isOwnAvatarSource(row.owner.image) && <AvatarImage alt="" src={row.owner.image} />}
                    <AvatarFallback name={row.owner.name || row.ownerId} />
                </Avatar>
                <span className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-[13px] font-medium">{title}</span>
                    <span className="text-muted-foreground flex items-center gap-1.5 text-xs">
                        <SourceIcon aria-hidden={false} aria-label={source} className="size-3 shrink-0" role="img" />
                        <span className="truncate">{row.owner.name}</span>
                        {row.lastActivityAt !== undefined && <span className="shrink-0">{formatTimeAgo(row.lastActivityAt, i18n.locale)}</span>}
                    </span>
                </span>
                <Badge className="shrink-0" variant={canEdit ? "default" : "secondary"}>
                    {canEdit ? t`Can edit` : t`Can view`}
                </Badge>
            </Link>
        </li>
    );
};

const SharedThreadItem: FC<SharedThreadItemProps> = ({ isGone, onFocused, shouldFocus, ...props }) =>
    isGone ? <GoneRow onFocused={onFocused} row={props.row} shouldFocus={shouldFocus} /> : <LiveRow {...props} />;

/**
 * The "Shared" side of the thread list: the chats other people invited the caller to and those shared with their organization, in one
 * list. It is not the thread tree, so drag, pin, rename, the options menu and snooze never apply. A row opens only once the backend
 * still admits the caller; a refused one turns into "No longer shared" and both lists are read again.
 */
const SharedThreadList: FC = () => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    const router = useRouter();
    const { data: read, isError, isPending, refetch } = useSharedThreads({ isVisible: true });
    const rows = read?.rows;
    const { data: session } = useAuthSession();
    const { data: organization } = useAuthActiveOrganization();
    const searchQuery = useThreadListUIStore((state) => state.sharedQuery);
    // Whose list this is: a refusal, a pending open or an announcement belongs to one account in one organization.
    const contextKey = `${session?.user?.id ?? ""}|${organization?.id ?? ""}`;
    const [seenContext, setSeenContext] = useState(contextKey);
    // The newest open attempt, and the context it was made in: an older probe, or one from another account, changes nothing.
    const latest = useRef({ attempt: 0, context: contextKey });

    // Every change of account or organization ends the open attempts made before it: a probe started in one organization must not act
    // when the person is back in it later (X, then Y, then X again).
    useEffect(() => {
        latest.current.context = contextKey;
        latest.current.attempt += 1;
    }, [contextKey]);

    // A probe still out when the list goes away must not open anything afterwards.
    useEffect(() => {
        const attempts = latest.current;

        return () => {
            attempts.attempt += 1;
        };
    }, []);

    // A refused chat, with the share it was refused as. The mark stays through every read that still lists the chat as that share,
    // and goes once a read no longer lists it, or lists it as another (a re-share).
    const [gone, setGone] = useState<ReadonlyMap<string, GoneMark>>(() => new Map());

    if (
        rows !== undefined &&
        [...gone].some(
            ([threadId, mark]) =>
                !isSameShare(
                    rows.find((row) => row.threadId === threadId),
                    mark,
                ),
        )
    ) {
        setGone(
            (previous) =>
                new Map(
                    [...previous].filter(([threadId, mark]) =>
                        isSameShare(
                            rows.find((row) => row.threadId === threadId),
                            mark,
                        ),
                    ),
                ),
        );
    }

    const [opening, setOpening] = useState<string | null>(null);

    // Any navigation ends a pending open: a probe that answers after the person went elsewhere (another row, a Mine row, back) opens
    // nothing. The location compared at the click is the second line of defence.
    useEffect(() => {
        const attempts = latest.current;

        return router.subscribe("onBeforeNavigate", () => {
            attempts.attempt += 1;
            // The row's busy state belongs to the attempt just ended: with no answer to come for it, nothing else would clear it.
            setOpening(null);
        });
    }, [router]);
    // The chat whose refusal just happened, until its row has taken focus.
    const [focusThreadId, setFocusThreadId] = useState<string | null>(null);
    const handleFocused = useCallback(() => setFocusThreadId(null), []);

    // The dock's search, applied here: it narrows the shared rows by title (or the fallback title) and owner, not the Mine list.
    const allRows = rows ?? [];
    const visibleRows =
        searchQuery.trim() === "" ? allRows : allRows.filter((row) => matchesWithinWords(`${row.title || t`Shared chat`}\n${row.owner.name}`, searchQuery));

    if (seenContext !== contextKey) {
        setSeenContext(contextKey);
        setGone(new Map());
        setOpening(null);
        setFocusThreadId(null);
    }

    if (isPending) {
        return (
            <div aria-busy="true" className="flex flex-col gap-2 px-3 py-2" role="status">
                <span className="sr-only">{t`Loading shared chats`}</span>
                {[0, 1, 2].map((index) => (
                    <Skeleton className="h-9 w-full" key={index} />
                ))}
            </div>
        );
    }

    // A failed refresh with rows in hand keeps the rows; the panel is for a list that was never read.
    if (isError && rows === undefined) {
        return (
            <div className="flex flex-col items-start gap-2 px-3 py-2 text-sm" role="alert">
                <p>{t`Could not load the shared chats.`}</p>
                <Button
                    onClick={() => {
                        void refetch();
                    }}
                    size="sm"
                    variant="outline"
                >
                    {t`Try again`}
                </Button>
            </div>
        );
    }

    // A list cut off before it found a row is not empty: it says what it is, not that nothing is shared.
    if (rows === undefined || rows.length === 0) {
        return (
            <p className="text-muted-foreground px-3 py-4 text-center text-sm">
                {read?.incomplete === true ? t`Not every shared chat is listed.` : t`Nothing has been shared with you yet.`}
            </p>
        );
    }

    const handleOpen = (row: SharedThreadRow, event: MouseEvent) => {
        // The chat lives on its owner's shard: every call about it goes there from here on.
        registerThreadShard(row.threadId, row.ownerId);
        recordSearch(useThreadListUIStore.getState().sharedQuery);

        // Ctrl, Cmd, Shift, Alt and the middle button are the browser's (a new tab or window), as on a Mine row's title link; the
        // chat opens there and reads its own access.
        if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
            return;
        }

        event.preventDefault();
        const name = row.title || t`Shared chat`;

        latest.current.attempt += 1;
        const { attempt } = latest.current;
        const { context } = latest.current;
        // Where the person was when they pressed: if they have gone elsewhere by the time the check answers (another row, a Mine row,
        // the back button), this chat does not pull them away from it.
        const startedAt = router.state.location.href;

        setOpening(row.threadId);
        void (async () => {
            const probe = await probeOpen(queryClient, crpc, row.threadId, session?.user?.id ?? "");

            // Only the newest attempt, in the context it began in, may navigate or change what the list shows.
            if (latest.current.attempt !== attempt || latest.current.context !== context) {
                return;
            }

            setOpening((open) => (open === row.threadId ? null : open));

            if (probe === "open") {
                if (router.state.location.href !== startedAt) {
                    return;
                }

                await navigate({ params: { threadId: row.threadId }, search: {}, to: "/chat/$threadId" });
            } else if (probe === "gone") {
                setGone((previous) => new Map(previous).set(row.threadId, { permission: row.permission, via: row.via }));
                // A row a search has hidden meanwhile has nothing to focus: the request is dropped at the next render (below).
                setFocusThreadId(row.threadId);
                // Said by the region that outlives this list (`shared-announcer.tsx`): the toast alone is not read in every browser.
                announceShared(t`${name}: no longer shared with you.`, context);
                toast.error(t`This chat is no longer shared with you.`);
                await invalidateSharedThreads(queryClient);
            } else {
                toast.error(t`Could not open the chat. Try again.`);
            }
        })();
    };

    // A focus request for a row the search has hidden is dropped, so it cannot land when the row comes back.
    if (focusThreadId !== null && visibleRows.every((row) => row.threadId !== focusThreadId)) {
        setFocusThreadId(null);
    }

    return (
        <>
            {read?.incomplete === true && <p className="text-muted-foreground px-3 py-1 text-xs">{t`Not every shared chat is listed.`}</p>}
            {visibleRows.length === 0 && <p className="text-muted-foreground px-3 py-4 text-center text-sm">{t`No shared chats match your search.`}</p>}
            <ul aria-label={t`Shared chats`} className={cn("flex flex-col gap-0.5 px-1")}>
                {visibleRows.map((row) => (
                    <SharedThreadItem
                        isGone={isSameShare(row, gone.get(row.threadId))}
                        isOpening={opening === row.threadId}
                        key={row.threadId}
                        onFocused={handleFocused}
                        onOpen={handleOpen}
                        row={row}
                        shouldFocus={focusThreadId === row.threadId}
                    />
                ))}
            </ul>
        </>
    );
};

export default SharedThreadList;
