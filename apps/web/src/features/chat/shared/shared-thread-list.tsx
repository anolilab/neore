"use client";

import { useLingui } from "@lingui/react/macro";
import { registerThreadShard } from "@neore/client-runtime";
import { Avatar, AvatarFallback, AvatarImage } from "@neore/ui/components/avatar";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { Skeleton } from "@neore/ui/components/skeleton";
import cn from "@neore/ui/utils/cn";
import formatTimeAgo from "@neore/ui/utils/relative-time";
import type { QueryClient } from "@tanstack/react-query";
import { useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Building2, Mail } from "lucide-react";
import type { FC, MouseEvent } from "react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { isOwnAvatarSource } from "@/features/chat/thread-list/thread-participants";
import { useCRPC } from "@/lib/lunora/crpc";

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
const probeOpen = async (queryClient: QueryClient, crpc: ReturnType<typeof useCRPC>, threadId: string): Promise<Probe> => {
    try {
        await queryClient.fetchQuery({
            ...crpc.chat.sharing.getThreadAccess.queryOptions({ threadId: threadId as never }, { live: false }),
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
    onOpen: (row: SharedThreadRow, event: MouseEvent) => void;
    row: SharedThreadRow;
}

const GoneRow: FC<{ row: SharedThreadRow }> = ({ row }) => {
    const { t } = useLingui();
    const reference = useRef<HTMLLIElement>(null);

    // The link the person pressed is gone: focus stays on its row, so a keyboard user is not sent back to the top of the page.
    useEffect(() => {
        reference.current?.focus();
    }, []);

    return (
        <li
            className="text-muted-foreground flex items-center gap-2 rounded-lg px-2 py-1.5 text-[13px] focus-visible:ring-2 focus-visible:outline-none"
            ref={reference}
            tabIndex={-1}
        >
            <span className="truncate">{row.title || t`Shared chat`}</span>
            <span className="shrink-0 text-xs">{t`No longer shared`}</span>
        </li>
    );
};

const LiveRow: FC<Omit<SharedThreadItemProps, "isGone">> = ({ isOpening, onOpen, row }) => {
    const { i18n, t } = useLingui();
    const title = row.title || t`Shared chat`;
    const canEdit = row.permission !== "read";
    const source = row.via === "organization" ? t`Shared with your organization` : t`Shared with you`;
    const SourceIcon = row.via === "organization" ? Building2 : Mail;

    return (
        <li>
            <Link
                aria-busy={isOpening}
                className="hover:bg-surface-row-hover focus-visible:ring-ring flex items-center gap-2 rounded-lg px-2 py-1.5 focus-visible:ring-2 focus-visible:outline-none"
                onAuxClick={() => registerThreadShard(row.threadId, row.ownerId)}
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
                        <SourceIcon aria-label={source} className="size-3 shrink-0" role="img" />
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

const SharedThreadItem: FC<SharedThreadItemProps> = ({ isGone, ...props }) => (isGone ? <GoneRow row={props.row} /> : <LiveRow {...props} />);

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
    const { data: rows, isError, isPending, refetch } = useSharedThreads({ isVisible: true });
    // A refused chat, with the share it was refused as. The mark stays through every read that still lists the chat as that share,
    // and goes once a read no longer lists it, or lists it as another (a re-share).
    const [gone, setGone] = useState<ReadonlyMap<string, GoneMark>>(() => new Map());
    // The words a screen reader hears when a row turns into "No longer shared": the toast alone is not read in every browser.
    const [announcement, setAnnouncement] = useState("");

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

    if (isError) {
        return (
            <div className="flex flex-col items-start gap-2 px-3 py-2 text-sm" role="alert">
                <p>{t`Could not load the shared chats.`}</p>
                <Button
                    onClick={() => {
                        refetch();
                    }}
                    size="sm"
                    variant="outline"
                >
                    {t`Try again`}
                </Button>
            </div>
        );
    }

    if (rows.length === 0) {
        return <p className="text-muted-foreground px-3 py-4 text-center text-sm">{t`Nothing has been shared with you yet.`}</p>;
    }

    const handleOpen = (row: SharedThreadRow, event: MouseEvent) => {
        // The chat lives on its owner's shard: every call about it goes there from here on.
        registerThreadShard(row.threadId, row.ownerId);

        // Ctrl, Cmd, Shift, Alt and the middle button are the browser's (a new tab or window), as on a Mine row's title link; the
        // chat opens there and reads its own access.
        if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
            return;
        }

        event.preventDefault();
        const name = row.title || t`Shared chat`;

        setOpening(row.threadId);
        (async () => {
            const probe = await probeOpen(queryClient, crpc, row.threadId);

            setOpening(null);

            if (probe === "open") {
                await navigate({ params: { threadId: row.threadId }, search: {}, to: "/chat/$threadId" });
            } else if (probe === "gone") {
                setGone((previous) => new Map(previous).set(row.threadId, { permission: row.permission, via: row.via }));
                setAnnouncement(t`${name}: no longer shared with you.`);
                toast.error(t`This chat is no longer shared with you.`);
                await invalidateSharedThreads(queryClient);
            } else {
                toast.error(t`Could not open the chat. Try again.`);
            }
        })();
    };

    return (
        <>
            <p aria-live="polite" className="sr-only" role="status">
                {announcement}
            </p>
            <ul aria-label={t`Shared chats`} className={cn("flex flex-col gap-0.5 px-1")}>
                {rows.map((row) => (
                    <SharedThreadItem
                        isGone={isSameShare(row, gone.get(row.threadId))}
                        isOpening={opening === row.threadId}
                        key={row.threadId}
                        onOpen={handleOpen}
                        row={row}
                    />
                ))}
            </ul>
        </>
    );
};

export default SharedThreadList;
