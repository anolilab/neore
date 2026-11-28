"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDownIcon, RotateCcwIcon } from "lucide-react";
import type { FC } from "react";
import { useId, useLayoutEffect, useRef, useState } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

/** A 44 px hit area on a touch screen (`docs/agents/review-checklist.md`), the desktop size unchanged. */
const TOUCH_TARGET = "any-pointer-coarse:min-h-11 any-pointer-coarse:min-w-11";

export type RetiredReason = "brought_back_over" | "compressed" | "contradicted" | "decayed" | "duplicate" | "expired" | "merged" | "revised";

export interface RetiredMemoryData {
    _id: string;
    botName?: string;
    /** False for a memory that is only a secret: its text is not sent, and it can't come back. */
    canBringBack: boolean;
    fromBot: boolean;
    memory: string;
    /** Bringing it back retires the current version it lost to. */
    replacesCurrent: boolean;
    retiredAt: number;
    /** Absent for a memory retired before reasons were kept. */
    retiredReason?: RetiredReason;
    /** The text of the memory that replaced it, when there is one. */
    successor?: string;
}

const useReasonLabel = (): ((reason: RetiredReason | undefined) => string) => {
    const { t } = useLingui();
    const labels: Record<RetiredReason, string> = {
        brought_back_over: t`Replaced when you brought back an earlier version`,
        compressed: t`Combined into a shorter summary`,
        contradicted: t`Replaced by a newer, conflicting memory`,
        decayed: t`Faded after a long time without coming up`,
        duplicate: t`Same as an existing memory`,
        expired: t`Past its end date`,
        merged: t`Merged into a similar memory`,
        revised: t`Replaced by a newer version`,
    };

    return (reason) => (reason === undefined ? t`Retired (reason not recorded)` : labels[reason]);
};

interface RetiredRowProps {
    /**
     * The row of a page that "Show more" read that takes keyboard focus once that button is gone: its Bring back button,
     * or the row itself when it has none (a secret-only row).
     */
    focusOnMount?: boolean;
    memory: RetiredMemoryData;
    onBroughtBack: () => void;
}

const RetiredRow: FC<RetiredRowProps> = ({ focusOnMount, memory, onBroughtBack }) => {
    const { i18n, t } = useLingui();
    const crpc = useCRPC();
    const errorId = useId();
    const textId = useId();
    const buttonRef = useRef<HTMLButtonElement>(null);
    const rowRef = useRef<HTMLLIElement>(null);

    // In the commit that removes "Show more", not after the next paint: focus never rests on the page body in between.
    useLayoutEffect(() => {
        if (focusOnMount) {
            (buttonRef.current ?? rowRef.current)?.focus();
        }
    }, [focusOnMount]);
    const reasonLabel = useReasonLabel();
    const { error, isPending, mutate } = useMutation({
        ...crpc.memory.retired.bringBackMemory.mutationOptions(),
        onSuccess: onBroughtBack,
    });

    const bringBackLabel = memory.replacesCurrent ? t`Bring back (replaces the current version)` : t`Bring back`;

    return (
        <li
            className="not-first:border-border/50 space-y-1 rounded-md py-3 text-sm not-first:border-t"
            ref={rowRef}
            tabIndex={focusOnMount && !memory.canBringBack ? -1 : undefined}
        >
            <p className="text-muted-foreground" id={textId}>
                {memory.canBringBack ? memory.memory : t`Contains only a secret, can't be restored`}
            </p>
            <p className="text-muted-foreground text-xs">
                {reasonLabel(memory.retiredReason)} · {i18n.date(new Date(memory.retiredAt), { dateStyle: "medium" })}
                {memory.botName !== undefined && <> · {t`Learned by ${memory.botName}`}</>}
            </p>
            {memory.successor !== undefined && <p className="text-xs">{t`Now remembered as: ${memory.successor}`}</p>}
            {memory.canBringBack && (
                <Button
                    aria-busy={isPending}
                    // The row's own text tells one Bring back button from the next to a screen reader.
                    aria-describedby={error ? `${textId} ${errorId}` : textId}
                    className={TOUCH_TARGET}
                    disabled={isPending}
                    focusableWhenDisabled
                    onClick={() => {
                        mutate({ memoryId: memory._id });
                    }}
                    ref={buttonRef}
                    size="sm"
                    variant="outline"
                >
                    <RotateCcwIcon aria-hidden="true" className="mr-2 h-3 w-3" />
                    {isPending ? t`Bringing back…` : bringBackLabel}
                </Button>
            )}
            {error && (
                <p className="text-destructive text-xs" id={errorId} role="alert">
                    {t`This memory could not be brought back. Please try again in a moment.`}
                </p>
            )}
        </li>
    );
};

const PAGE_SIZE = 25;

interface RetiredPageProps {
    cursor: string | null;
    /** Move focus to this page's first row with a button: the "Show more" that read it is gone. */
    focusFirst: boolean;
    onBroughtBack: () => void;

    /**
     * Read again as the page mounts: only the first, which mounts again after each change. A later page was just read
     * by "Show more", so it mounts on that answer instead of asking twice.
     */
    readOnMount: boolean;
}

/** One page of the list. */
const RetiredPage: FC<RetiredPageProps> = ({ cursor, focusFirst, onBroughtBack, readOnMount }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const { data, isError, isPending, refetch } = useQuery({
        ...crpc.memory.retired.listRetiredMemories.queryOptions({ paginationOpts: { cursor, numItems: PAGE_SIZE } }, { live: false }),
        // Mounted again after each change on the page (see `readCount`): a delete may have taken retired rows with it.
        refetchOnMount: readOnMount ? "always" : false,
    });

    if (isPending) {
        return (
            <p className="text-muted-foreground text-xs" role="status">
                {t`Loading retired memories…`}
            </p>
        );
    }

    if (isError) {
        return (
            <div className="space-y-1" role="alert">
                <p className="text-destructive text-xs">{t`Retired memories could not be loaded.`}</p>
                <Button className={TOUCH_TARGET} onClick={async () => await refetch()} size="sm" variant="outline">
                    {t`Try again`}
                </Button>
            </div>
        );
    }

    // Its first row with a button, else its last row: focus never falls back to the page's start.
    const focusId = focusFirst ? (data.page.find((row: RetiredMemoryData) => row.canBringBack) ?? data.page.at(-1))?._id : undefined;

    return (
        <>
            {data.page.length > 0 && (
                <ul>
                    {data.page.map((row: RetiredMemoryData) => (
                        <RetiredRow focusOnMount={row._id === focusId} key={row._id} memory={row} onBroughtBack={onBroughtBack} />
                    ))}
                </ul>
            )}
            {/* Rows the server keeps back can leave a page empty with more after it: only an empty last page means none. */}
            {cursor === null && data.page.length === 0 && data.isDone && <p className="text-muted-foreground text-xs">{t`No retired memories.`}</p>}
        </>
    );
};

interface RetiredPagesProps {
    onBroughtBack: () => void;
}

/**
 * The pages read so far, from the first. Mounted afresh (by its key) after every change, so paging starts over: a row
 * that came back, or one retired since, never leaves a later page skipping or repeating rows. "Show more" stays below
 * the pages while the next one loads, so keyboard focus stays on it; when the last page arrives and the button goes,
 * focus moves to that page's first row.
 */
const RetiredPages: FC<RetiredPagesProps> = ({ onBroughtBack }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const [cursors, setCursors] = useState<(string | null)[]>([null]);
    const [loadingMore, setLoadingMore] = useState(false);
    const [loadMoreFailed, setLoadMoreFailed] = useState(false);
    // Whether "Show more" still held focus when the page it read arrived: only then does focus follow into that page.
    const [focusNewPage, setFocusNewPage] = useState(false);
    const moreRef = useRef<HTMLButtonElement>(null);
    const optionsFor = (cursor: string | null) =>
        crpc.memory.retired.listRetiredMemories.queryOptions({ paginationOpts: { cursor, numItems: PAGE_SIZE } }, { live: false });
    // The last page as its own component read it: only a reader of the cache here, never a second request.
    const { data: last, isFetching: lastReading, status: lastStatus } = useQuery({ ...optionsFor(cursors.at(-1) ?? null), enabled: false });
    const next = last && !last.isDone ? last.continueCursor : null;
    // A cached last page still being read again (the list started over) may have a cursor past rows that moved since:
    // "Show more" waits for the answer instead of paging from it.
    const settled = !lastReading && lastStatus === "success";
    const busy = loadingMore || !settled;

    const handleBroughtBack = (): void => {
        // The pages read before the change are dropped, so the remount reads the list as it is now, not as it was.
        for (const cursor of cursors) {
            queryClient.removeQueries({
                exact: true,
                queryKey: crpc.memory.retired.listRetiredMemories.queryKey({ paginationOpts: { cursor, numItems: PAGE_SIZE } }),
            });
        }

        onBroughtBack();
    };

    const loadMore = async (cursor: string): Promise<void> => {
        setLoadingMore(true);
        setLoadMoreFailed(false);
        // A copy read before the list started over (a delete, a bring-back) may still be in the cache and fresh by its
        // stale time: it goes, so this one read is of the list as it is now.
        queryClient.removeQueries({
            exact: true,
            queryKey: crpc.memory.retired.listRetiredMemories.queryKey({ paginationOpts: { cursor, numItems: PAGE_SIZE } }),
        });

        const read = await queryClient
            .fetchQuery(optionsFor(cursor))
            .then(() => true)
            .catch(() => false);

        setLoadingMore(false);
        setLoadMoreFailed(!read);

        if (read) {
            // A person who moved on while it loaded keeps their place.
            setFocusNewPage(document.activeElement === moreRef.current);
            setCursors((previous) => [...previous, cursor]);
        }
    };

    const lastIndex = cursors.length - 1;

    return (
        <>
            {cursors.map((cursor, index) => (
                <RetiredPage
                    cursor={cursor}
                    // The page "Show more" read last, once no further page is left to offer.
                    focusFirst={focusNewPage && index > 0 && index === lastIndex && next === null}
                    key={cursor ?? "first"}
                    onBroughtBack={handleBroughtBack}
                    readOnMount={index === 0}
                />
            ))}
            {next !== null && (
                <Button
                    aria-busy={busy}
                    className={`w-full ${TOUCH_TARGET}`}
                    disabled={busy}
                    focusableWhenDisabled
                    onClick={async () => {
                        if (!busy) {
                            await loadMore(next);
                        }
                    }}
                    ref={moreRef}
                    size="sm"
                    variant="ghost"
                >
                    {busy ? t`Loading retired memories…` : t`Show more`}
                </Button>
            )}
            {loadMoreFailed && (
                <p className="text-destructive text-xs" role="alert">
                    {t`Retired memories could not be loaded.`}
                </p>
            )}
        </>
    );
};

interface RetiredMemoriesProps {
    /** Called after a memory came back, so the list of current memories is read again. */
    onBroughtBack: () => void;
    /** Moves on each change the page made (a delete, a clear, an import): the open list is read again from its first page. */
    readCount: number;
}

/**
 * Memories that stopped being current (replaced, merged, combined, expired or faded) but were kept, with why and when,
 * and a way to bring one back. Deleted memories are gone and never listed. Read only once opened.
 */
const RetiredMemories: FC<RetiredMemoriesProps> = ({ onBroughtBack, readCount }) => {
    const { t } = useLingui();
    const regionId = useId();
    const toggleRef = useRef<HTMLButtonElement>(null);
    const regionRef = useRef<HTMLDivElement>(null);
    const [open, setOpen] = useState(false);
    // Moved by each bring-back made here: the pages start over from the first.
    const [broughtBack, setBroughtBack] = useState(0);
    const [announcement, setAnnouncement] = useState("");

    const handleBroughtBack = (): void => {
        setBroughtBack((count) => count + 1);
        // Emptied first, then set on the next tick: the same words again would not change the live region, and a screen
        // reader would stay silent from the second bring-back on.
        const message = t`Memory brought back.`;

        setAnnouncement("");
        globalThis.setTimeout(() => {
            setAnnouncement(message);
        }, 0);

        // The row and its button are about to go: focus that was on them moves to the section's own visible control, not to
        // the page's start. A person who moved on while the bring-back ran keeps their place.
        if (regionRef.current?.contains(document.activeElement)) {
            toggleRef.current?.focus();
        }

        onBroughtBack();
    };

    return (
        // The list below is the named region; the section only groups it with its toggle.
        <section className="space-y-2">
            <Button
                aria-controls={regionId}
                aria-expanded={open}
                className={`w-full justify-between ${TOUCH_TARGET}`}
                id={`${regionId}-toggle`}
                onClick={() => setOpen((previous) => !previous)}
                ref={toggleRef}
                size="sm"
                variant="ghost"
            >
                {t`Retired memories`}
                <ChevronDownIcon aria-hidden="true" className={open ? "h-4 w-4 rotate-180" : "h-4 w-4"} />
            </Button>
            <span className="sr-only" role="status">
                {announcement}
            </span>
            {open && (
                <div
                    aria-labelledby={`${regionId}-toggle`}
                    className="focus-visible:ring-ring/30 -mx-2 max-h-96 space-y-2 overflow-y-auto rounded-md px-2 outline-none focus-visible:ring-[2px]"
                    id={regionId}
                    ref={regionRef}
                    role="region"
                    // A height-limited list a keyboard must be able to scroll, also when no row holds a button.
                    // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrollable region takes focus to be scrolled by keyboard
                    tabIndex={0}
                >
                    <p className="text-muted-foreground text-xs">{t`Memories the AI stopped using, and why. Bring one back to use it again.`}</p>
                    <RetiredPages key={`${String(readCount)}:${String(broughtBack)}`} onBroughtBack={handleBroughtBack} />
                </div>
            )}
        </section>
    );
};

export default RetiredMemories;
