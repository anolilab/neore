"use client";

import { plural } from "@lingui/core/macro";
import { Plural, Trans, useLingui } from "@lingui/react/macro";
import type { HostCapabilityReportInput } from "@neore/backend/source-control/capabilities";
import { areViewedMarksKeptHere, isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import type { FileKind } from "@neore/backend/source-control/file-kinds";
import { FILE_KINDS, fileKindOf } from "@neore/backend/source-control/file-kinds";
import type { ReviewThread, ViewedState } from "@neore/backend/source-control/types";
import type { FileLine } from "@neore/client-runtime";
import { commentedPositions, countViewed, numberDiffLines, pairDiffLines, parseDiffLines, quietDiff, quietRuleOf } from "@neore/client-runtime";
import { Button } from "@neore/ui/components/button";
import { Checkbox } from "@neore/ui/components/checkbox";
import { Skeleton } from "@neore/ui/components/skeleton";
import cn from "@neore/ui/utils/cn";
import { CaretRightIcon } from "@phosphor-icons/react";
import type { ComponentProps, Dispatch, SetStateAction } from "react";
import { Fragment, memo, useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import DiffSearch from "@/components/diff/diff-search";
import FindFile from "@/components/diff/find-file";
import { drawnHunksOf, handleReviewKey, isReviewFileOpen } from "@/features/keyboard/lib/review-keys";

import { useDiffViewStore } from "../lib/diff-view-store";
import { viewedStatesOf } from "../lib/review";
import type { PullRequestAddress } from "../lib/use-develop";
import { useDevelopUser, usePullRequestFiles } from "../lib/use-develop";
import type { FileTextReader } from "../lib/use-file-text";
import { useFileText } from "../lib/use-file-text";
import { useIsSideBySide } from "../lib/use-is-side-by-side";
import { useReadToEnd } from "../lib/use-read-to-end";
import { useReviewActions, useReviewDraft, useReviewThreads, useViewedFiles } from "../lib/use-review";
import type { WriteResult } from "../lib/use-review-messages";
import { useReviewMessages } from "../lib/use-review-messages";
import DiffToolbar from "./diff-toolbar";
import DiffView from "./diff-view";
import type { DraftEditStore } from "./draft-edits";
import { createDraftEditStore, DraftEditsContext } from "./draft-edits";
import type { ReadFailureStatus } from "./failure-notice";
import FailureNotice from "./failure-notice";
import KeepInPlace from "./keep-in-place";
import NewCommentCard, { useNewComments } from "./new-comment-card";
import type { NewCommentStore } from "./new-comment-session";
import { createNewCommentStore, NewCommentsContext } from "./new-comment-session";
import type { DraftCommentEntry } from "./review-diff";
import ReviewDiff, { DraftComment } from "./review-diff";
import ReviewThreadCard from "./review-thread";

interface FileEntry {
    additions: number;
    deletions: number;
    patch: string | null;
    patchState: "full" | "host_omitted" | "over_budget" | "truncated";
    path: string;
    previousPath: string | null;
    status: string;
}

/** The comparison a row's patch was shown at: sent with a viewed mark, which the host refuses once the pull request has left it. */
interface SeenComparison {
    baseBranch: string;
    baseSha: string;
    headSha: string;
}

interface ReviewContext {
    address: PullRequestAddress;
    /** The pull request's current base branch, which a line link on the host's page is only right for while the patch was compared with it. */
    baseBranch: string;
    /** The base branch's current commit, when the pull request detail names it. */
    baseSha: string | undefined;
    capabilities: HostCapabilityReportInput;
    /** Counts the presses of "Collapse all files": a row closes when it changes, and keeps a comment box that is open in it. */
    collapsed: number;
    /** The commit a pending comment is edited against: the draft's own, which the host refuses to change once it holds comments. */
    draftCommitId: string;
    fileText: FileTextReader;
    /** Hands keyboard focus to the files list itself, which outlasts any one file's row. */
    focusList: () => void;
    /** The pull request's current head, which can be ahead of `patchSha` while a push loads. */
    headSha: string;
    hostLabel: string;
    isSideBySide: boolean;
    /** Told which lines of a file are shown around its changes. */
    onShownLines: (key: string, lines: ReadonlyArray<FileLine>) => void;
    /** A row says that the reviewer is in it (focus, or a comment box left open), and that they are not any more. */
    onUse: (path: string, inUse: boolean) => void;
    /** The base branch the listed patches were compared with. */
    patchBase: string;
    /** The base commit the listed patches were verified at, `undefined` when they were not verified. */
    patchBaseSha: string | undefined;
    /** The head commit the listed patches were requested for: a new comment is made against it, which can trail `headSha` while a push loads. */
    patchSha: string;
    pullUrl: string;
    /** The commit the review is fixed at once it holds comments, `undefined` before. */
    reviewCommitId: string | undefined;
    /** Every action on a patch waits: the header refresh was refused, or is running or paused, so the patch may not be the host's current one. */
    stale: boolean;
}

/** Everything the review adds to one file's row. Each is stable while its own data is, so a row is drawn again only when it changed. */
interface FileReview {
    draftComments: DraftCommentEntry[];
    locked: boolean;
    onToggleViewed: (path: string, viewed: boolean, seen: SeenComparison) => void;
    threads: ReviewThread[];
    viewed: ViewedState | undefined;
    viewedPending: boolean;
}

/** The comment, with the base branch its old-side line number belongs to when that is known. */
const withBase = (comment: DraftCommentEntry, saved: { base: string; baseSha: string | undefined } | undefined): DraftCommentEntry =>
    saved === undefined ? comment : { ...comment, base: saved.base, baseSha: saved.baseSha };

/** A row's identity in the list: a rename is its own row. */
const fileKeyOf = (file: FileEntry): string => `${file.previousPath ?? ""}→${file.path}`;

/** How many changes a closed file's diff will draw while those that are only whitespace are hidden: one with a comment on it is not. */
const quietHunksOf = (file: FileEntry | undefined, comments: Parameters<typeof commentedPositions>[1]): number => {
    const lines = numberDiffLines(file?.patch ?? "");
    const { pairs } = quietDiff(lines, pairDiffLines(lines), { kept: commentedPositions(lines, comments), rule: quietRuleOf(file?.path), shown: new Set() });

    return pairs.filter((pair) => "full" in pair && lines[pair.full]?.kind === "hunk").length;
};

/** How many changes a file's diff draws. */
const hunksOf = (file: FileEntry | undefined): number => parseDiffLines(file?.patch ?? "").filter((line) => line.kind === "hunk").length;

/** One empty list for every row without review items, so an empty row's props stay the same between renders. Never mutated. */
const NONE: never[] = [];

/**
 * Review items (threads, draft comments) grouped by the row that owns them, in their own order, in one pass. A row owns
 * what is recorded under its path now or under the one it had before a rename; what no row owns is `stray`.
 */
const groupByFile = <Item extends { path: string }>(
    files: ReadonlyArray<FileEntry>,
    items: ReadonlyArray<Item>,
): { byFile: ReadonlyMap<string, Item[]>; stray: Item[] } => {
    const owners = new Map<string, string[]>();

    for (const file of files) {
        const key = fileKeyOf(file);
        const paths = file.previousPath && file.previousPath !== file.path ? [file.path, file.previousPath] : [file.path];

        for (const path of paths) {
            const list = owners.get(path);

            if (list) {
                list.push(key);
            } else {
                owners.set(path, [key]);
            }
        }
    }

    const byFile = new Map<string, Item[]>();
    const stray: Item[] = [];

    for (const item of items) {
        const keys = owners.get(item.path);

        if (!keys) {
            stray.push(item);
            continue;
        }

        for (const key of keys) {
            const list = byFile.get(key);

            if (list) {
                list.push(item);
            } else {
                byFile.set(key, [item]);
            }
        }
    }

    return { byFile, stray };
};

/**
 * Marks a file viewed or not, keeping its checkbox disabled until the call ends. Module-level: a `finally`
 * inside the component would keep the React Compiler from compiling `FilesTab`.
 */
const markViewed = async ({
    messages,
    mutateAsync,
    next,
    path,
    seen,
    setError,
    setPending,
}: {
    messages: { write: (result: WriteResult) => string };
    mutateAsync: (input: { expected: SeenComparison; path: string; viewed: boolean }) => Promise<WriteResult>;
    next: boolean;
    path: string;
    seen: SeenComparison;
    setError: Dispatch<SetStateAction<string | null>>;
    setPending: Dispatch<SetStateAction<ReadonlySet<string>>>;
}): Promise<void> => {
    setError(null);
    setPending((current: ReadonlySet<string>) => new Set(current).add(path));

    try {
        const outcome = await mutateAsync({ expected: seen, path, viewed: next });

        if (outcome.status !== "ok") {
            setError(messages.write(outcome));
        }
    } catch {
        setError(messages.write({ status: "failed" }));
    } finally {
        setPending((current: ReadonlySet<string>) => {
            const rest = new Set(current);

            rest.delete(path);

            return rest;
        });
    }
};

/** The first failure among a query's pages, if any; a thrown page counts as the host failing. */
const failureOf = (pages: ReadonlyArray<{ status: string }>, isError: boolean): ReadFailureStatus | undefined =>
    (pages.find((page) => page.status !== "ok")?.status as ReadFailureStatus | undefined) ?? (isError ? "host_error" : undefined);

/** How long after focus left a row the row counts as left: longer than a press of the pointer. */
const LEFT_ROW_MS = 300;

/** A file to open and bring into view, e.g. one the guide pointed at. `token` changes with each request. */
export interface FileFocus {
    path: string;
    token: number;
}

/** A match a search went to. `patch` is the one it was found in: another one can have another line there. */
interface FoundLine {
    at: number | null;
    key: string;
    patch: string | null;
}

interface FileRowProps extends FileReview {
    context: ReviewContext;
    file: FileEntry;
    filesPage: number;
    focus: FileFocus | null;
    found: FoundLine | null;
    showDiff: boolean;
}

/** The same items in the same order: regrouping makes new lists, while the query keeps unchanged items as the same objects. */
const sameItems = (left: ReadonlyArray<unknown>, right: ReadonlyArray<unknown>): boolean =>
    left === right || (left.length === right.length && left.every((item: unknown, index: number) => item === right[index]));

const sameRowProps = (previous: FileRowProps, next: FileRowProps): boolean =>
    previous.context === next.context &&
    previous.file === next.file &&
    previous.filesPage === next.filesPage &&
    previous.focus === next.focus &&
    previous.found === next.found &&
    previous.showDiff === next.showDiff &&
    previous.locked === next.locked &&
    previous.onToggleViewed === next.onToggleViewed &&
    previous.viewed === next.viewed &&
    previous.viewedPending === next.viewedPending &&
    sameItems(previous.threads, next.threads) &&
    sameItems(previous.draftComments, next.draftComments);

const FileRowView = ({ context, file, filesPage, focus, found, showDiff, ...review }: FileRowProps) => {
    const { t } = useLingui();
    const wanted = focus !== null && (focus.path === file.path || focus.path === file.previousPath);
    const [open, setOpen] = useState(wanted);
    // A closed row draws nothing, unless a comment box is open in it: what was typed there would go with it.
    const [holdsText, setHoldsText] = useState(false);
    const mounted = open || holdsText;
    const panelId = useId();
    const row = useRef<HTMLLIElement>(null);
    const hasCommentBox = () => row.current?.querySelector("textarea") != null;
    const close = () => {
        setHoldsText(hasCommentBox());
        setOpen(false);
    };
    const closeForAll = useEffectEvent(close);
    const closedAt = useRef(context.collapsed);

    useLayoutEffect(() => {
        if (closedAt.current === context.collapsed) {
            return;
        }

        closedAt.current = context.collapsed;
        closeForAll();
    }, [context.collapsed]);

    const toggle = useRef<HTMLButtonElement>(null);
    // A line's copy control that held focus goes when the patch stops being the current revision's: focus goes to this row's own button,
    // and the browser scrolls it into view when it is off screen, so the reviewer can see where focus went.
    // When the whole row goes (a refresh removed the file) its button goes too: the list container is what survives.
    const going = useRef(false);

    const { focusList } = context;
    const latestFocusList = useRef(focusList);

    useLayoutEffect(() => {
        latestFocusList.current = focusList;
    });

    useLayoutEffect(() => {
        going.current = false;

        const element = row.current;

        return () => {
            going.current = true;

            // Focus is anywhere in the row as it goes (its button, the Viewed checkbox, a conversation control): the list is what is left.
            if (element !== null && element.contains(document.activeElement)) {
                latestFocusList.current();
            }
        };
    }, []);

    const focusToggle = useCallback(() => {
        if (going.current) {
            focusList();

            return;
        }

        toggle.current?.focus();
    }, [focusList]);

    useEffect(() => {
        if (!wanted) {
            return;
        }

        setOpen(true);
        row.current?.scrollIntoView({ block: "start" });
        // The button that asked (a guide stop) is gone with its tab: keyboard focus follows the file.
        toggle.current?.focus({ preventScroll: true });
    }, [wanted, focus?.token]);

    // The search keeps the focus, and brings the line into view itself.
    useEffect(() => {
        if (found !== null) {
            setOpen(true);
        }
    }, [found]);

    const foundAt = found !== null && found.at !== null && found.patch === file.patch ? found.at : undefined;
    const fileKey = fileKeyOf(file);
    const { onShownLines } = context;
    const showLines = useCallback((lines: ReadonlyArray<FileLine>) => onShownLines(fileKey, lines), [fileKey, onShownLines]);

    const statuses: Record<string, string> = {
        added: t`Added`,
        changed: t`Changed`,
        copied: t`Copied`,
        modified: t`Modified`,
        removed: t`Removed`,
        renamed: t`Renamed`,
        unchanged: t`Unchanged`,
    };
    const notes: Record<FileEntry["patchState"], string | undefined> = {
        full: undefined,
        host_omitted: t`The host sent no diff for this file (binary, or too large for it).`,
        over_budget: t`Not loaded: the diffs on this page were already large.`,
        truncated: t`This diff is cut short.`,
    };

    // A patch without a line is the whole answer (an empty file, a rename alone), and there is nothing in it to draw.
    const hasNoLines = file.patch === "";
    const patch = hasNoLines ? null : file.patch;
    const viewedEnabled = isHostCapabilityAvailable(context.capabilities, "review.viewedMarks");
    const checkboxId = useId();
    const reviewable = isHostCapabilityAvailable(context.capabilities, "review.lineComments");
    // The viewed mark is about the diff this row shows: while it is an earlier head's or another base branch's, a mark could name changes
    // the reviewer has not seen. The state already known stays readable.
    const comparisonCurrent =
        !context.stale &&
        context.patchSha === context.headSha &&
        context.patchBase === context.baseBranch &&
        context.patchBaseSha !== undefined &&
        context.patchBaseSha !== "" &&
        context.patchBaseSha === context.baseSha;

    return (
        <li
            className="border-border/50 border-b last:border-b-0"
            data-file-key={fileKey}
            data-review-file=""
            onBlur={() => {
                // Not at once: a row that goes while the press that left it is still down moves the next one from under the pointer.
                // Focus that is in the row by then (it moved within it, or another window took it) means the reviewer has not left.
                setTimeout(() => {
                    if (row.current !== null && !row.current.contains(document.activeElement)) {
                        context.onUse(file.path, hasCommentBox());
                    }
                }, LEFT_ROW_MS);
            }}
            onFocus={() => context.onUse(file.path, true)}
            ref={row}
        >
            <div className="flex items-center">
                <button
                    aria-controls={panelId}
                    aria-expanded={open}
                    className={cn(
                        "hover:bg-foreground/5 focus-visible:ring-ring/60 flex min-w-0 flex-1 scroll-mt-4 flex-wrap items-center gap-x-2 gap-y-1 px-4 py-2.5 text-left text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset",
                        open && "bg-surface-row-active",
                    )}
                    data-review-file-target=""
                    onClick={() => (open ? close() : setOpen(true))}
                    ref={toggle}
                    type="button"
                >
                    <CaretRightIcon aria-hidden className={cn("size-4 shrink-0 transition-transform", open && "rotate-90")} />
                    <span className="min-w-32 flex-1 truncate font-mono text-xs">{file.previousPath ? `${file.previousPath} → ${file.path}` : file.path}</span>
                    {review.threads.length > 0 && (
                        <span className="text-muted-foreground shrink-0 text-xs">
                            <Plural one="# thread" other="# threads" value={review.threads.length} />
                        </span>
                    )}
                    {review.draftComments.length > 0 && (
                        <span className="text-muted-foreground shrink-0 text-xs">
                            <Plural one="# pending comment" other="# pending comments" value={review.draftComments.length} />
                        </span>
                    )}
                    <span className="text-muted-foreground shrink-0 text-xs">{statuses[file.status] ?? t`Changed`}</span>
                    <span className="text-success-foreground shrink-0 font-mono text-xs">+{file.additions}</span>
                    <span className="text-destructive shrink-0 font-mono text-xs">−{file.deletions}</span>
                </button>
                {viewedEnabled && (
                    <div className="border-border/50 flex shrink-0 items-center gap-2 self-stretch border-l px-4">
                        <Checkbox
                            checked={review.viewed === "viewed"}
                            data-review-viewed=""
                            disabled={review.viewedPending || !comparisonCurrent}
                            id={checkboxId}
                            onCheckedChange={(checked) => {
                                if (comparisonCurrent) {
                                    review.onToggleViewed(file.path, checked, {
                                        baseBranch: context.patchBase,
                                        baseSha: context.patchBaseSha ?? "",
                                        headSha: context.patchSha,
                                    });
                                }
                            }}
                        />
                        <label className="text-xs" htmlFor={checkboxId}>
                            {review.viewed === "changed" ? t`Viewed (changed since)` : t`Viewed`}
                        </label>
                    </div>
                )}
            </div>
            {/* Takes the focus of a click on a line, so the review keys go on from there. */}
            <div
                className={cn("outline-none", open && "border-border/50 border-t bg-[var(--surface-code)]")}
                data-review-panel=""
                hidden={!open}
                id={panelId}
                tabIndex={-1}
            >
                {mounted && showDiff && patch !== null && reviewable && (
                    <ReviewDiff
                        address={context.address}
                        baseBranch={context.baseBranch}
                        baseSha={context.baseSha}
                        capabilities={context.capabilities}
                        draftComments={review.draftComments}
                        draftCommitId={context.draftCommitId}
                        filesPage={filesPage}
                        fileText={context.fileText}
                        foundAt={foundAt}
                        headSha={context.headSha}
                        hostLabel={context.hostLabel}
                        isSideBySide={context.isSideBySide}
                        locked={review.locked}
                        onLinkFocusLost={focusToggle}
                        onShownLines={showLines}
                        patch={patch}
                        patchBase={context.patchBase}
                        patchBaseSha={context.patchBaseSha}
                        patchSha={context.patchSha}
                        path={file.path}
                        pullUrl={context.pullUrl}
                        reviewCommitId={context.reviewCommitId}
                        stale={context.stale}
                        threads={review.threads}
                    />
                )}
                {mounted && showDiff && patch !== null && !reviewable && (
                    <DiffView
                        baseBranch={context.baseBranch}
                        baseSha={context.baseSha}
                        foundAt={foundAt}
                        headSha={context.headSha}
                        isSideBySide={context.isSideBySide}
                        onLinkFocusLost={focusToggle}
                        patch={patch}
                        patchBase={context.patchBase}
                        patchBaseSha={context.patchBaseSha}
                        patchSha={context.patchSha}
                        path={file.path}
                        pullUrl={context.pullUrl}
                        stale={context.stale}
                    />
                )}
                {mounted &&
                    !(showDiff && patch !== null && reviewable) &&
                    review.threads.map((thread) => (
                        <ReviewThreadCard
                            address={context.address}
                            capabilities={context.capabilities}
                            hostLabel={context.hostLabel}
                            key={thread.id}
                            thread={thread}
                        />
                    ))}
                {mounted &&
                    !(showDiff && patch !== null && reviewable) &&
                    review.draftComments.map((comment) => (
                        <DraftComment
                            address={context.address}
                            comment={comment}
                            commitId={context.draftCommitId}
                            hostLabel={context.hostLabel}
                            key={comment.id}
                            locked={review.locked}
                        />
                    ))}
                {mounted && notes[file.patchState] && <p className="text-muted-foreground px-4 py-3 text-xs">{notes[file.patchState]}</p>}
                {mounted && showDiff && hasNoLines && (
                    <p className="text-muted-foreground px-4 py-3 text-xs">{t`No lines changed: the file is empty, or it was only renamed.`}</p>
                )}
                {mounted && !showDiff && <p className="text-muted-foreground px-4 py-3 text-xs">{t`Diffs are not available from this host.`}</p>}
            </div>
        </li>
    );
};

/** Memoized: a review change on one file (a comment, a viewed mark) draws that row again, not every open diff in the list. */
const FileRow = memo(FileRowView, sameRowProps);

/** Every file the host will list, page by page, and how many it will not. */
const FilesTabContent = ({
    address,
    baseBranch,
    baseSha,
    capabilities,
    fileCount,
    fileLimit,
    focus,
    headSha,
    hostLabel,
    leftOut,
    newCommentStore,
    pullUrl,
    showDiff,
    refreshing = false,
    stale = false,
}: {
    address: PullRequestAddress;
    /** The branch the pull request merges into: the patches are read, and a line link is valid, per head and base. */
    baseBranch: string;
    /** The base branch's current commit, when the pull request detail names it. */
    // eslint-disable-next-line sonarjs/no-redundant-optional -- callers hand over a value that may be undefined
    baseSha?: string | undefined;
    capabilities: HostCapabilityReportInput;
    fileCount: number;
    fileLimit: number;
    focus?: FileFocus | null;
    headSha: string;
    hostLabel: string;
    leftOut: number;
    /** The new comments being written, which outlive the diffs that show them. */
    newCommentStore: ReturnType<typeof createNewCommentStore>;
    /** The pull request's own page on the host, which a diff line's link is built from. */
    pullUrl: string;
    /** A refresh of the pull request header is running or paused. */
    refreshing?: boolean;
    showDiff: boolean;
    /** The pull request on screen is the last one the host confirmed, and a refresh was refused: no line action is offered. */
    stale?: boolean;
}) => {
    const { t } = useLingui();
    const messages = useReviewMessages(hostLabel);
    const fileText = useFileText(address);
    const files = usePullRequestFiles(address, headSha, baseBranch, true, baseSha ?? "");
    const reviewable = isHostCapabilityAvailable(capabilities, "review.lineComments");
    const viewedEnabled = isHostCapabilityAvailable(capabilities, "review.viewedMarks");
    const draft = useReviewDraft(reviewable ? address : undefined);
    const threads = useReviewThreads(address, reviewable);
    const viewed = useViewedFiles(address, viewedEnabled);
    const groupByKind = useDiffViewStore((state) => state.groupByKind);
    const hideViewed = useDiffViewStore((state) => state.hideViewed);
    const hideWhitespace = useDiffViewStore((state) => state.hideWhitespace);
    const actions = useReviewActions(address);
    const [viewedError, setViewedError] = useState<string | null>(null);
    // Several files can be toggled at once: each keeps its checkbox disabled until its own call ends.
    const [viewedPending, setViewedPending] = useState<ReadonlySet<string>>(new Set());
    const viewedStates = useMemo(() => viewedStatesOf(viewed.data?.pages ?? []), [viewed.data]);
    const loadedThreads = useMemo(() => (threads.data?.pages ?? []).flatMap((page) => (page.status === "ok" ? page.threads : [])), [threads.data]);
    const loadedDraftComments = draft.data?.comments ?? NONE;
    const listRoot = useRef<HTMLDivElement>(null);
    const keysId = useId();
    const [filesElement, setFilesElement] = useState<HTMLDivElement | null>(null);
    const isSideBySide = useIsSideBySide(filesElement) === true;
    const pressed = useRef<Element | null>(null);
    const focusList = useCallback(() => {
        listRoot.current?.focus();
    }, []);

    useReadToEnd(threads);
    useReadToEnd(viewed);

    const { fetchNextPage, hasNextPage, isFetchingNextPage } = files;
    // Pages are read one after another, so a push in between can move a file onto a second page: keep its first place.
    const listed = useMemo(
        () => [
            ...new Map((files.data?.pages ?? NONE).flatMap((page) => (page.status === "ok" ? page.files : [])).map((file) => [fileKeyOf(file), file])).values(),
        ],
        [files.data],
    );
    // Within a kind the host's order stays. The keys and "viewed" go by this order too, as it is the order of the rows.
    const ordered = useMemo(
        () => (groupByKind ? listed.toSorted((a, b) => FILE_KINDS.indexOf(fileKindOf(a.path)) - FILE_KINDS.indexOf(fileKindOf(b.path))) : listed),
        [groupByKind, listed],
    );
    // A file is asked for again by the page it was listed on.
    const pageOf = useMemo(
        () =>
            new Map(
                (files.data?.pages ?? NONE).flatMap((page) => (page.status === "ok" ? page.files.map((file) => [fileKeyOf(file), page.page] as const) : [])),
            ),
        [files.data],
    );
    const threadGroups = useMemo(() => groupByFile(listed, loadedThreads), [listed, loadedThreads]);
    const patchSha = files.loadedHeadSha;
    const patchBase = files.loadedBaseBranch;
    const patchBaseSha = files.loadedBaseSha;
    // Another revision only when both sides name a base commit and they differ: a host that omits it from either read says nothing
    // about a change, and the head and the base branch decide (line actions still wait for a verified base commit).
    const baseCommitDiffers = patchBaseSha !== undefined && patchBaseSha !== "" && baseSha !== undefined && baseSha !== "" && patchBaseSha !== baseSha;
    // The draft keeps the commit its comments were written at (not the page's head), and an edit on any other is refused.
    const draftCommitId = draft.data?.commitId ?? patchSha;
    // The commit a review is fixed at, only once it holds comments: a draft row with none does not hold a new comment to its commit.
    const reviewCommitId = draft.data && draft.data.comments.length > 0 ? draft.data.commitId : undefined;
    // The base branch an old-side comment's line number belongs to is known only for a comment saved from this view, by the id the host
    // gave it (it can arrive after the draft shows the comment). The host keeps no base for a draft, so any other old-side comment has
    // none known and is listed apart, never placed by guessing from the diff on screen.
    const savedBases = useSyncExternalStore(newCommentStore.subscribe, newCommentStore.getSavedBases, newCommentStore.getSavedBases);
    const draftComments = useMemo(
        // Only an old-side line number depends on the base branch: the other comments stay the very objects the draft holds, so a new
        // comment on one file does not draw the others again.
        () => loadedDraftComments.map((comment) => (comment.side === "old" ? withBase(comment, savedBases.get(comment.id)) : comment)),
        [loadedDraftComments, savedBases],
    );
    const draftGroups = useMemo(() => groupByFile(listed, draftComments), [listed, draftComments]);

    const [shownLines, setShownLines] = useState<ReadonlyMap<string, ReadonlyArray<FileLine>>>(new Map());
    const onShownLines = useCallback((key: string, lines: ReadonlyArray<FileLine>) => setShownLines((current) => new Map(current).set(key, lines)), []);
    // Every file, in the order of the list, whether it is open, closed or hidden.
    const searched = useMemo(
        () =>
            ordered.map((file) => {
                const key = fileKeyOf(file);

                return { key, patch: file.patch, path: file.path, shownLines: shownLines.get(key) ?? NONE };
            }),
        [ordered, shownLines],
    );
    const [isSearching, setIsSearching] = useState(false);
    const searchButton = useRef<HTMLButtonElement>(null);
    const [found, setFound] = useState<FoundLine | null>(null);
    const [chosen, setChosen] = useState<FileFocus | null>(null);
    // The guide can point at a file as well: the later of the two counts.
    const wantedFile = chosen !== null && chosen.token >= (focus?.token ?? 0) ? chosen : (focus ?? null);

    const actionsHeld = stale || refreshing;
    const [collapsed, setCollapsed] = useState(0);
    const [inUse, setInUse] = useState<ReadonlySet<string>>(new Set());
    const onUse = useCallback((path: string, used: boolean) => {
        setInUse((current) => {
            if (current.has(path) === used) {
                return current;
            }

            return used ? new Set([...current, path]) : new Set([...current].filter((other) => other !== path));
        });
    }, []);
    const context = useMemo(() => {
        return {
            address,
            baseBranch,
            baseSha,
            capabilities,
            collapsed,
            draftCommitId,
            fileText,
            focusList,
            headSha,
            hostLabel,
            isSideBySide,
            onShownLines,
            onUse,
            patchBase,
            patchBaseSha,
            patchSha,
            pullUrl,
            reviewCommitId,
            // One guard for every action on the patch: a refused header refresh, and one that is running or paused, both leave the patch
            // possibly on an earlier comparison than the host's now. It stays mounted, with the text typed in it; only its actions wait.
            stale: actionsHeld,
        };
    }, [
        address,
        baseBranch,
        baseSha,
        capabilities,
        collapsed,
        draftCommitId,
        fileText,
        focusList,
        headSha,
        hostLabel,
        isSideBySide,
        onShownLines,
        onUse,
        patchBase,
        patchBaseSha,
        patchSha,
        pullUrl,
        reviewCommitId,
        actionsHeld,
    ]);
    const { mutateAsync: setViewedMark } = actions.setViewed;
    const onToggleViewed = useCallback(
        (path: string, next: boolean, seen: SeenComparison) => {
            void markViewed({ messages, mutateAsync: setViewedMark, next, path, seen, setError: setViewedError, setPending: setViewedPending });
        },
        [messages, setViewedMark],
    );
    const { failure } = files;
    // A read refused for access is no page to save a comment from either: a kept-apart composer saves nothing while it lasts.
    const deniedRead = files.denied;
    const newComments = useNewComments(newCommentStore);
    const reviewFailure = failureOf(threads.data?.pages ?? [], threads.isError) ?? failureOf(viewed.data?.pages ?? [], viewed.isError);

    // Keep loading until the host has nothing more to list: the pages are bounded by the host's own ceiling.
    useEffect(() => {
        if (hasNextPage && !isFetchingNextPage && !failure) {
            void fetchNextPage();
        }
    }, [failure, fetchNextPage, hasNextPage, isFetchingNextPage]);

    const loading = !failure && (hasNextPage || isFetchingNextPage);
    // A new comment whose file this list shows no diff for (it left the changed files, or came back without a patch) is not lost: it is
    // kept apart, with the revision it was written on, until it is saved or discarded. Not judged while the pages are still arriving.
    const hostsDiff = new Set(listed.flatMap((file) => (showDiff && reviewable && file.patch !== null ? [file.path] : [])));
    // A listing that stopped on a failed page is no proof that a file has no diff: it is judged only when every page is in.
    const incomplete = files.data === undefined || failure !== undefined || hasNextPage || isFetchingNextPage;
    const unhosted = incomplete ? NONE : newComments.filter((comment) => !hostsDiff.has(comment.path));
    // Only while pages are still arriving is the judgement held back: once the listing has stopped (even on a failed page) a comment
    // whose file it does not show is offered apart, though it is not detached for good until the listing is complete.
    const shownApart = loading ? NONE : newComments.filter((comment) => !hostsDiff.has(comment.path));
    const unhostedPaths = unhosted.map((comment) => comment.path).join("\u{0}");

    // Shown apart once, apart for good: the file may come back with unrelated code at the same line.
    useEffect(() => {
        const paths = unhostedPaths === "" ? [] : unhostedPaths.split("\u{0}");

        for (const path of paths) {
            newCommentStore.detach(path);
        }
    }, [newCommentStore, unhostedPaths]);

    // A comment shown apart is edited, saved or cancelled from here whatever the listing is doing, even when it stopped on a failed page.
    const apartSection =
        shownApart.length > 0 ? (
            <section aria-label={t`Unsaved comments on files this list shows no diff for`} className="space-y-2">
                {shownApart.map(({ base, baseSha: openedBaseSha, line, path, sha, startLine }) => {
                    const commit = sha.slice(0, 7);

                    return (
                        <div key={path}>
                            <p className="text-muted-foreground font-mono text-xs">
                                {startLine === null
                                    ? t`Your unsaved comment on line ${line} of ${path} was written on an earlier revision (${commit}); this change shows no diff for that file now`
                                    : t`Your unsaved comment on lines ${startLine} to ${line} of ${path} was written on an earlier revision (${commit}); this change shows no diff for that file now`}
                            </p>
                            <div className="surface-raised text-foreground mt-1 max-w-3xl rounded-xl p-3 text-sm">
                                <NewCommentCard
                                    address={address}
                                    base={base}
                                    baseSha={openedBaseSha}
                                    commitId={sha}
                                    currentBase={baseBranch}
                                    currentBaseSha={baseSha}
                                    currentHead={headSha}
                                    draftCommitId={reviewCommitId}
                                    hostLabel={hostLabel}
                                    label={startLine === null ? t`Comment on line ${line} of ${path}` : t`Comment on lines ${startLine} to ${line} of ${path}`}
                                    onDismiss={() => listRoot.current?.focus()}
                                    path={path}
                                    stale={actionsHeld || deniedRead}
                                    store={newCommentStore}
                                    submitLabel={t`Add to review`}
                                />
                            </div>
                        </div>
                    );
                })}
            </section>
        ) : null;

    // A read started again (Try again) leaves the list on screen: only a tab with nothing to show waits behind a placeholder.
    // The placeholder sits in the panel's own element: a Try again that was pressed on the panel's notice moved focus to that element, and it
    // stays where it is while the read runs (a placeholder of its own would remove it, and focus would fall to the document).
    if (files.isPending && files.data === undefined) {
        return (
            <div className="space-y-3" ref={listRoot} tabIndex={-1}>
                <Skeleton aria-label={t`Loading files`} className="h-24 w-full rounded-xl" role="status" />
            </div>
        );
    }

    const retryButton = (
        <Button
            disabled={files.isFetching}
            onClick={() => {
                // Every retry takes this button off the screen with the notice it belongs to: one that starts the list over replaces the panel's
                // contents with the placeholder, and one that asks for a refused later page removes that page's response before it reads again
                // (the list stays, the notice and its button go). Either way the panel keeps focus, not the document.
                focusList();

                return files.retry();
            }}
            variant="outline"
        >
            {t`Try again`}
        </Button>
    );

    // A later page that fails leaves the earlier ones on screen, with the failure below them.
    if (failure && listed.length === 0) {
        return (
            <div className="ph-no-capture space-y-3" ref={listRoot} tabIndex={-1}>
                {apartSection}
                <FailureNotice label={hostLabel} status={failure} />
                {retryButton}
            </div>
        );
    }

    // The mismatch button goes as the read starts (a removed control drops focus to the document): the panel keeps it. The failure
    // buttons stay on screen, disabled, and are left as they are.
    const mismatchRetryButton = (
        <Button
            disabled={files.isFetching}
            onClick={() => {
                focusList();

                return files.retry();
            }}
            variant="outline"
        >
            {t`Try again`}
        </Button>
    );

    const strayThreads = threadGroups.stray;
    const strayDrafts = draftGroups.stray;
    const viewedCount = countViewed(
        listed.map((file) => file.path),
        viewedStates,
    );
    // A viewed file stays while there is something to do in it: a comment being written, the row the reviewer is in (so ticking Viewed takes
    // it away only once they move on), one the guide points at, a pending comment, an unresolved thread.
    const kept = new Set([...newComments.map((comment) => comment.path), ...inUse, wantedFile?.path]);
    const isDone = (file: FileEntry): boolean => {
        const key = fileKeyOf(file);

        return (
            viewedStates.get(file.path) === "viewed" &&
            !kept.has(file.path) &&
            found?.key !== key &&
            !draftGroups.byFile.has(key) &&
            threadGroups.byFile.get(key)?.some((thread) => !thread.isResolved) !== true
        );
    };
    // Which files have a comment or a thread is known once both were read to the end: until then none is hidden.
    const conversationsRead = !reviewable || (draft.data !== undefined && threads.data !== undefined && !threads.hasNextPage && reviewFailure === undefined);
    const shown = hideViewed && viewedEnabled && conversationsRead ? ordered.filter((file) => !isDone(file)) : ordered;
    const kindLabels: Record<FileKind, string> = {
        code: t`Code`,
        configuration: t`Configuration`,
        dependencies: t`Dependencies`,
        docs: t`Docs`,
        generated: t`Generated`,
        tests: t`Tests`,
    };
    const progressOf = (kind: FileKind): string => {
        const paths = listed.flatMap(({ path }) => (fileKindOf(path) === kind ? [path] : []));
        const total = paths.length;
        const done = countViewed(paths, viewedStates);

        return viewedEnabled ? t`Viewed ${done} of ${total}` : String(total);
    };
    const hiddenCount = listed.length - shown.length;

    return (
        <div className="ph-no-capture space-y-3" ref={listRoot} tabIndex={-1}>
            {/* Screen readers hear the start and the final count only; the running count below is for the eye. */}
            <p className="sr-only" role="status">
                {loading ? t`Loading files…` : <Plural one="# file" other="# files" value={listed.length} />}
            </p>
            {/* Each press is a new line, so a second one is said as well. */}
            <p className="sr-only" role="status">
                {collapsed > 0 && <span key={collapsed}>{t`All files are collapsed`}</span>}
            </p>
            <div className="flex flex-wrap items-center justify-between gap-2">
                <p aria-hidden className="text-muted-foreground font-mono text-xs">
                    {loading || failure ? (
                        <Trans>
                            Loaded {listed.length} of <Plural one="# file" other="# files" value={Math.min(fileCount, fileLimit)} />…
                        </Trans>
                    ) : (
                        <Plural one="# file" other="# files" value={listed.length} />
                    )}
                </p>
                <DiffToolbar
                    canHideViewed={viewedEnabled}
                    isSearching={isSearching}
                    isSideBySide={isSideBySide}
                    onCollapseAll={() => setCollapsed((count) => count + 1)}
                    onSearch={showDiff ? () => setIsSearching(!isSearching) : undefined}
                    searchButton={searchButton}
                />
            </div>
            {listed.length > 1 && (
                <FindFile
                    files={ordered}
                    isHidden={(path) => shown.every((file) => file.path !== path)}
                    onFind={(path) => setChosen({ path, token: Math.max(Date.now(), (wantedFile?.token ?? 0) + 1) })}
                />
            )}
            {isSearching && (
                <DiffSearch
                    container={filesElement}
                    files={searched}
                    hint={t`Searches the lines of the diffs, in closed and hidden files too, and those you have shown around them.`}
                    limits={{
                        cut: listed.filter((file) => file.patchState === "truncated").length,
                        hasFailed: failure !== undefined,
                        isLoading: loading,
                        missing: listed.filter((file) => file.patch === null).length,
                    }}
                    onClose={(hasFocus) => {
                        setIsSearching(false);

                        if (!hasFocus) {
                            searchButton.current?.focus();
                        }
                    }}
                    onVisit={({ at, key }) => setFound({ at, key, patch: listed.find((file) => fileKeyOf(file) === key)?.patch ?? null })}
                />
            )}
            {/* A push moved the head: the list kept on screen is the earlier revision's, until the new one has loaded. */}
            {(patchSha !== headSha || patchBase !== baseBranch || baseCommitDiffers) && (
                <p className="text-muted-foreground font-mono text-xs" role="note">
                    {files.isFetching || (hasNextPage && !failure)
                        ? t`An earlier revision is shown while the latest loads…`
                        : t`An earlier revision is shown; the latest could not be loaded.`}
                </p>
            )}
            {/* The list stayed at another comparison than the pull request's after it was asked for again: it is read once more on request. */}
            {files.stuckOnOther && !failure && !files.isFetching && mismatchRetryButton}
            {leftOut > 0 && (
                <p className="border-warning/30 bg-warning/10 rounded-lg border px-3 py-2 text-sm" role="note">
                    {t`The host lists at most ${plural(fileLimit, { one: "# file", other: "# files" })} for one change. ${plural(leftOut, { one: "# more is not shown here.", other: "# more are not shown here." })}`}
                </p>
            )}
            {viewedEnabled && !loading && (
                <p className="text-muted-foreground font-mono text-xs">
                    {areViewedMarksKeptHere(capabilities)
                        ? t`Viewed ${viewedCount} of ${listed.length} files, kept in Neore`
                        : t`Viewed ${viewedCount} of ${listed.length} files`}
                    {hiddenCount > 0 && (
                        <>
                            {" · "}
                            <Plural one="# viewed file is hidden" other="# viewed files are hidden" value={hiddenCount} />
                        </>
                    )}
                </p>
            )}
            {viewedError !== null && (
                <p className="text-destructive text-sm" role="alert">
                    {viewedError}
                </p>
            )}
            <div
                onKeyDown={(event) => {
                    const list = event.currentTarget;

                    handleReviewKey(event, {
                        count: shown.length,
                        hidesViewed: hideViewed,
                        hunksOf: (index) => {
                            const file = shown[index];

                            if (!showDiff || file === undefined) {
                                return 0;
                            }

                            if (!hideWhitespace) {
                                return hunksOf(file);
                            }

                            const key = fileKeyOf(file);

                            return isReviewFileOpen(list, index)
                                ? drawnHunksOf(list)(index)
                                : quietHunksOf(file, [...(threadGroups.byFile.get(key) ?? NONE), ...(draftGroups.byFile.get(key) ?? NONE)]);
                        },
                        pressed: pressed.current,
                        ...(viewedEnabled && { isViewed: (index) => viewedStates.get(shown[index]?.path ?? "") === "viewed" }),
                    });
                }}
                onMouseDown={(event) => {
                    pressed.current = event.target as Element;
                }}
                role="presentation"
            >
                <div aria-describedby={keysId} aria-label={t`Changed files`} ref={setFilesElement} role="group">
                    <p className="sr-only" id={keysId}>
                        {viewedEnabled
                            ? t`Press J or K for the next or previous change, N or P for the next or previous file, V to mark a file as viewed, U for the next file not viewed.`
                            : t`Press J or K for the next or previous change, N or P for the next or previous file.`}
                    </p>
                    <KeepInPlace
                        className="surface-raised overflow-hidden rounded-xl empty:hidden"
                        order={shown.map((file) => fileKeyOf(file)).join("\u{0}")}
                        rowInUse={(list) =>
                            [...list.children].find((row) => row.contains(document.activeElement)) ?? pressed.current?.closest("[data-review-file]")
                        }
                    >
                        {shown.map((file, index) => {
                            const key = fileKeyOf(file);
                            const kind = fileKindOf(file.path);
                            const previous = shown[index - 1];
                            const startsKind = groupByKind && (previous === undefined || fileKindOf(previous.path) !== kind);

                            return (
                                <Fragment key={key}>
                                    {startsKind && (
                                        <li className="border-border/50 bg-muted/40 flex items-baseline justify-between gap-2 border-b px-4 py-1.5 text-xs">
                                            <h3 className="font-medium">{kindLabels[kind]}</h3>
                                            <span className="text-muted-foreground font-mono">{progressOf(kind)}</span>
                                        </li>
                                    )}
                                    <FileRow
                                        context={context}
                                        draftComments={draftGroups.byFile.get(key) ?? NONE}
                                        file={file}
                                        filesPage={pageOf.get(key) ?? 1}
                                        focus={wantedFile}
                                        found={found?.key === key ? found : null}
                                        locked={draft.data?.submitting === true}
                                        onToggleViewed={onToggleViewed}
                                        showDiff={showDiff}
                                        threads={threadGroups.byFile.get(key) ?? NONE}
                                        viewed={viewedStates.get(file.path)}
                                        viewedPending={viewedPending.has(file.path)}
                                    />
                                </Fragment>
                            );
                        })}
                    </KeepInPlace>
                </div>
            </div>
            {!loading && (strayThreads.length > 0 || strayDrafts.length > 0) && (
                <section aria-label={t`Other conversations`} className="space-y-2">
                    <p className="text-muted-foreground font-mono text-xs">{t`Conversations and pending comments on files this list does not show`}</p>
                    {strayThreads.map((thread) => (
                        <ReviewThreadCard address={address} capabilities={capabilities} hostLabel={hostLabel} key={thread.id} thread={thread} />
                    ))}
                    {strayDrafts.map((comment) => (
                        <DraftComment
                            address={address}
                            comment={comment}
                            commitId={draftCommitId}
                            hostLabel={hostLabel}
                            key={comment.id}
                            locked={draft.data?.submitting === true}
                        />
                    ))}
                </section>
            )}
            {apartSection}
            {failure && (
                <>
                    <FailureNotice label={hostLabel} status={failure} />
                    {retryButton}
                </>
            )}
            {reviewFailure && reviewFailure !== failure && <FailureNotice label={hostLabel} status={reviewFailure} />}
            {hasNextPage && !isFetchingNextPage && !failure && (
                <Button onClick={() => fetchNextPage()} variant="outline">
                    {t`Load more files`}
                </Button>
            )}
        </div>
    );
};

/** The stores a files list keeps its text in progress in: the pending comments being edited and the new comments being written. */
export interface FilesTabStores {
    draftEdits: DraftEditStore;
    newComments: NewCommentStore;
}

const createFilesTabStores = (): FilesTabStores => {
    return { draftEdits: createDraftEditStore(), newComments: createNewCommentStore() };
};

type FilesTabProps = Omit<ComponentProps<typeof FilesTabContent>, "newCommentStore"> & {
    /**
     * Kept by the owner of the tabs, so that leaving the Files tab and coming back finds the text in progress: without them the tab
     * keeps its own, which go with it.
     */
    stores?: FilesTabStores;
};

/**
 * The pending comments being edited and the new comments being written are kept above the list: a push can move a card to another
 * place in it (under its line, or apart as an earlier revision's), or drop the file's diff, which mounts the card again or removes it: the
 * text in progress (and a save under way and its result) is read from here. They belong to one account and pull request, so another
 * one starts with none.
 */
const FilesTabScope = ({ stores, ...props }: FilesTabProps) => {
    const [own] = useState(createFilesTabStores);
    const { draftEdits, newComments } = stores ?? own;

    return (
        <DraftEditsContext value={draftEdits}>
            <NewCommentsContext value={newComments}>
                <FilesTabContent {...props} newCommentStore={newComments} />
            </NewCommentsContext>
        </DraftEditsContext>
    );
};

const FilesTab = ({ address, ...props }: FilesTabProps) => {
    const userId = useDevelopUser();

    return <FilesTabScope address={address} key={JSON.stringify([userId, address])} {...props} />;
};

export default FilesTab;
