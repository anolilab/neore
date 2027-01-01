"use client";

import { useLingui } from "@lingui/react/macro";
import type { HostCapabilityReportInput } from "@neore/backend/source-control/capabilities";
import { isHostCapabilityAvailable } from "@neore/backend/source-control/capabilities";
import type { DiffSide, ReviewThread as Thread } from "@neore/backend/source-control/types";
import type { CommentRange, DiffLineKind, DiffRow, FileLine, NumberedDiffLine, TextRange } from "@neore/client-runtime";
import {
    commentedPositions,
    commentRange,
    commentRangeText,
    diffLineTarget,
    groupByLine,
    isInCommentRange,
    lineKey,
    linesOfRow,
    numberDiffLines,
    pairDiffLines,
    rangePositions,
    threadLineKey,
    unplacedThreads,
} from "@neore/client-runtime";
import { Button } from "@neore/ui/components/button";
import DiffBlocks from "@neore/ui/components/diff-blocks";
import DiffLineContent from "@neore/ui/components/diff-line-content";
import { StatusMessage } from "@neore/ui/components/status-message";
import useDiffHighlight from "@neore/ui/hooks/use-diff-highlight";
import cn from "@neore/ui/utils/cn";
import type { DiffLineTokens } from "@neore/ui/utils/diff-highlight";
import { ChatCircleDotsIcon } from "@phosphor-icons/react";
import type { RefObject } from "react";
import { memo, use, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { diffLineUrl } from "../lib/deep-links";
import { useDiffViewStore } from "../lib/diff-view-store";
import { shortSha } from "../lib/format";
import type { ReviewPart } from "../lib/part-fold";
import { partFoldOf } from "../lib/part-fold";
import { createPartOpens, PartOpensContext } from "../lib/part-opens";
import type { PullRequestAddress } from "../lib/use-develop";
import type { FileTextReader } from "../lib/use-file-text";
import { useHunkRow } from "../lib/use-hunk-row";
import { useDiffFileLink } from "../lib/use-path-anchor";
import { useQuietDiff } from "../lib/use-quiet-diff";
import { useDraftMutations } from "../lib/use-review";
import { useReviewMessages } from "../lib/use-review-messages";
import { CommentLines, useCommentLabel, useCommentRange } from "./comment-range";
import { CopyLinkStatus, DiffLineLink, useCoarsePointer, useCopyLink, useLineCopyLabel, useRowReveal, useRowStop } from "./copy-link-button";
import DraftCommentCard from "./draft-comment-card";
import { draftEditKey } from "./draft-edits";
import { FileLineRow, GapRow, ShownStatus, useMoreContext } from "./more-context";
import NewCommentCard, { useNewCommentPlace } from "./new-comment-card";
import type { NewCommentPlace, NewCommentStore } from "./new-comment-session";
import { createNewCommentStore, NewCommentsContext } from "./new-comment-session";
import ReviewThread from "./review-thread";
import type { SplitSide } from "./split-rows";
import { drawRows, SplitCopy, takeCopySide } from "./split-rows";
import { FoldedHunkRow, PartFoldedRow, WhitespaceNote } from "./whitespace-notes";

const LINE_STYLE: Record<DiffLineKind, string> = {
    add: "bg-success/10",
    context: "",
    hunk: "bg-muted text-muted-foreground focus-visible:ring-ring scroll-mt-4 outline-none focus-visible:ring-2 focus-visible:ring-inset",
    meta: "text-muted-foreground italic",
    remove: "bg-destructive/10",
};

/** A bar before the lines of a comment, drawn as a border so that high contrast keeps it. */
const BAR = "relative before:pointer-events-none before:absolute before:inset-y-0 before:start-0 before:border-s-4";
const CHOSEN = cn(BAR, "before:border-primary from-primary/10 to-primary/10 bg-linear-to-r");
const DISCUSSED = cn(BAR, "before:border-primary/50");

const markOf = ({ chosen, discussed }: { chosen: boolean; discussed: boolean }): string => cn(discussed && DISCUSSED, chosen && CHOSEN);

export interface DraftCommentEntry {
    /**
     * The base branch this comment's old-side line number belongs to, `undefined` when it is not known. An old-side comment goes under its
     * line only while the displayed patch was compared with it.
     */
    base?: string;
    /** The base commit that comparison was verified at, `undefined` when it is not known. */
    // eslint-disable-next-line sonarjs/no-redundant-optional -- callers hand over a value that may be undefined
    baseSha?: string | undefined;
    body: string;
    id: string;
    line: number;
    path: string;
    side: DiffSide;
    /** The first line of a range comment, kept through an edit. */
    startLine: number | null;
}

/** One pending comment, editable until the review is submitted; used on its line and wherever its file shows no diff. */
export const DraftComment = ({
    address,
    comment,
    commitId,
    hostLabel,
    locked,
}: {
    address: PullRequestAddress;
    comment: DraftCommentEntry;
    /** The commit the draft holds its comments at: an edit on any other is refused by the host. */
    commitId: string;
    hostLabel: string;
    locked: boolean;
}) => {
    const messages = useReviewMessages(hostLabel);
    const mutations = useDraftMutations();

    return (
        <DraftCommentCard
            body={comment.body}
            editKey={draftEditKey(commitId, comment.path, comment.id)}
            locked={locked}
            onDelete={async () => {
                try {
                    const outcome = await mutations.deleteComment.mutateAsync({ ...address, commentId: comment.id });

                    return outcome.status === "ok" ? null : messages.edit(outcome.status);
                } catch {
                    return messages.edit("failed");
                }
            }}
            onEdit={async (body) => {
                const outcome = await mutations.saveComment.mutateAsync({
                    ...address,
                    body,
                    commentId: comment.id,
                    commitId,
                    line: comment.line,
                    path: comment.path,
                    side: comment.side,
                    startLine: comment.startLine,
                });

                return outcome.status === "ok" ? null : messages.edit(outcome.status);
            }}
            place={<CommentLines line={comment.line} side={comment.side} startLine={comment.startLine} />}
        />
    );
};

/**
 * The button that opens a comment on a line. When it goes (a refresh made the action unavailable) while it holds keyboard focus,
 * `onFocusLost` runs before the browser drops focus to the page: the cleanup of a component being removed runs before its DOM node goes.
 */
const LineCommentButton = ({
    buttonRef,
    canRange,
    index,
    label,
    onFocusLost,
}: {
    buttonRef: RefObject<HTMLButtonElement | null>;
    canRange: boolean;
    /** The line's position in the patch: the diff takes the press, and reads from here which line it was on. */
    index: number;
    label: string;
    onFocusLost: (() => void) | undefined;
}) => {
    const latest = useRef(onFocusLost);

    useLayoutEffect(() => {
        latest.current = onFocusLost;
    });

    useLayoutEffect(
        () => () => {
            if (buttonRef.current !== null && document.activeElement === buttonRef.current) {
                latest.current?.();
            }
        },
        [buttonRef],
    );

    return (
        <button
            aria-keyshortcuts={canRange ? "Shift+ArrowUp Shift+ArrowDown" : undefined}
            aria-label={label}
            className="focus-visible:ring-ring flex w-6 shrink-0 items-center justify-center opacity-0 outline-none group-hover:opacity-100 group-data-picking/diff:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 any-pointer-coarse:min-h-11 any-pointer-coarse:w-11 any-pointer-coarse:opacity-100"
            data-comment-line={index}
            ref={buttonRef}
            type="button"
        >
            <ChatCircleDotsIcon aria-hidden className="size-3.5" />
        </button>
    );
};

/** A row's identity: its comparison and, for a line of a file, its side, number and text, so a row that now means another line is a new row. */
const rowKey = (line: NumberedDiffLine, index: number, sha: string, base: string, baseSha: string | undefined): string => {
    const target = diffLineTarget(line);
    const comparison = `${sha}\u{0}${base}\u{0}${baseSha ?? ""}\u{0}`;

    return target === null ? `${comparison}#${String(index)}` : `${comparison}${target.side}:${String(target.line)}:${line.text}`;
};

const NONE_HUNKS: ReadonlySet<number> = new Set();
const NONE_DRAFTS: DraftCommentEntry[] = [];
const NONE_MARKS: NonNullable<ReviewPart["marked"]> = [];
const NONE_ROWS: DiffRow[] = [];

interface DiffLineRowProps {
    address: PullRequestAddress;
    /** Every line shows its copy control (a touch screen has no hover to reveal it). */
    alwaysRevealed: boolean;
    canComment: boolean;
    /** The host takes a comment on several lines. */
    canRange: boolean;
    capabilities: HostCapabilityReportInput;
    /** The words that changed in the line. */
    changed: ReadonlyArray<TextRange> | undefined;
    /** The lines chosen with the keys, on the row they end at: its button opens the comment on them. */
    choosing: CommentRange | undefined;
    /** Whether the line is one of those being chosen, or of the comment being written. */
    chosen: boolean;
    /** The head commit the patch was requested for: a new comment on this line is saved against it. */
    commitId: string;
    /** The new comment being written, when it stands under this line. */
    composing: NewCommentPlace | undefined;
    /** The copied address, only for the line it belongs to: any other line gets `undefined`, so a copy leaves them as they are. */
    copiedUrl: string | undefined;
    /** The pull request's current base branch. */
    currentBase: string;
    /** The pull request's current base commit, when the detail names it. */
    currentBaseSha: string | undefined;
    /** The pull request's current head. */
    currentHead: string;
    /** Whether a pending comment or a conversation on several lines covers the line. */
    discussed: boolean;
    draftCommitId: string;
    drafts: DraftCommentEntry[] | undefined;
    fileLink: string | undefined;
    hostLabel: string;
    /** The row's position in the patch: its identity as the diff's tab stop. */
    index: number;
    /** The next press of a comment button sets the other end of the open comment. */
    isPicking: boolean;
    line: NumberedDiffLine;
    locked: boolean;
    onCopy: (url: string) => Promise<void>;
    onLinkFocusLost: (() => void) | undefined;
    onPick: () => void;
    /** Called with the row's index when it takes focus, so the diff knows its one tab stop. */
    onStop: (index: number) => void;
    /** The base branch the patch was compared with. */
    patchBase: string;
    /** The base commit the patch was verified at. */
    patchBaseSha: string | undefined;
    path: string;
    /** Why the lines being chosen end here. */
    refusal: string | null;
    reviewCommitId: string | undefined;
    /** The side it stands on, while the diff is read side by side. */
    side: SplitSide | undefined;
    /** The pull request on screen is stale: nothing is saved from this page. */
    stale: boolean;
    store: NewCommentStore;
    /** This row is the one tab stop of the diff's copy rows. */
    tabStop: boolean;
    threads: Thread[] | undefined;
    tokens: DiffLineTokens;
}

/** One line of the patch with what hangs off it. Memoized on its own props, so a copy or a composer opening draws only the lines it concerns. */
const DiffLineRow = memo(
    ({
        address,
        alwaysRevealed,
        canComment,
        canRange,
        capabilities,
        choosing,
        chosen,
        commitId,
        composing,
        discussed,
        copiedUrl,
        draftCommitId,
        drafts,
        reviewCommitId,
        stale,
        fileLink,
        hostLabel,
        index,
        isPicking,
        line,
        locked,
        currentBase,
        currentBaseSha,
        currentHead,
        onCopy,
        onLinkFocusLost,
        onPick,
        onStop,
        patchBase,
        patchBaseSha,
        path,
        refusal,
        side,
        store,
        tabStop,
        threads,
        changed,
        tokens,
    }: DiffLineRowProps) => {
        const { t } = useLingui();
        const commentButton = useRef<HTMLButtonElement>(null);
        const placeId = useId();
        const placeOf = ({ line: number, side: on }: { line: number; side: DiffSide }): string =>
            on === "old" ? t`Old file, line ${number}` : t`New file, line ${number}`;
        const labelOf = useCommentLabel();
        const target = diffLineTarget(line);
        const key = target === null ? null : lineKey(target.side, target.line);
        const copyLabel = useLineCopyLabel(target);
        const hunkRow = useHunkRow(line);
        // Side by side the cards stand across both sides, so the line's own side is said; a card on several lines says its place itself.
        const isPlaceSaid =
            side !== undefined && [...(threads ?? []), ...(drafts ?? []), ...(composing ? [composing] : [])].some((card) => card.startLine === null);
        // Without a comment button the row has no tab stop of its own: it is the button that copies the line's link (named for it and the line it
        // holds, since a button's content is not read apart from its name), and one row of the diff is the stop.
        const rowActs = !canComment && fileLink !== undefined && target !== null && copyLabel !== undefined;
        const { handlers, revealed } = useRowReveal(
            alwaysRevealed || copiedUrl !== undefined,
            rowActs
                ? {
                      label: `${copyLabel}: ${line.text}`,
                      onActivate: () => {
                          void onCopy(diffLineUrl(fileLink, target));
                      },
                      onFocusLost: onLinkFocusLost,
                      onStop: () => onStop(index),
                      tabStop,
                  }
                : undefined,
            hunkRow && onLinkFocusLost,
        );

        return (
            <>
                <div
                    className={cn("group flex min-w-full", LINE_STYLE[line.kind], markOf({ chosen, discussed }))}
                    data-line-row={index}
                    data-side={side}
                    {...handlers}
                    {...hunkRow}
                >
                    {canComment && target !== null && key !== null ? (
                        <LineCommentButton
                            buttonRef={commentButton}
                            canRange={canRange}
                            index={index}
                            label={labelOf(choosing ?? { line: target.line, startLine: null })}
                            onFocusLost={onLinkFocusLost}
                        />
                    ) : (
                        <span aria-hidden className="w-6 shrink-0" />
                    )}
                    <DiffLineLink
                        copiedUrl={copiedUrl}
                        fileLink={fileLink}
                        onCopy={onCopy}
                        onFocusLost={onLinkFocusLost}
                        revealed={revealed}
                        rowActs={rowActs}
                        target={target}
                    />
                    <span
                        className="block min-w-0 flex-1 px-1 whitespace-pre group-data-wrap/diff:wrap-anywhere group-data-wrap/diff:whitespace-pre-wrap"
                        data-line-text=""
                    >
                        {line.text === "" ? " " : <DiffLineContent changed={changed} text={line.text} tokens={tokens} />}
                    </span>
                </div>
                {refusal !== null && (
                    <p className="text-muted-foreground sticky left-0 w-[100cqw] px-4 py-1 font-sans whitespace-normal" data-diff-cards="">
                        {refusal}
                    </p>
                )}
                {key !== null && target !== null && (threads !== undefined || drafts !== undefined || composing !== undefined) && (
                    // As wide as the panel, not as the longest line, and in view when the lines are scrolled.
                    <div
                        className="sticky left-0 w-[100cqw]"
                        data-diff-cards=""
                        {...(side !== undefined && { ...(isPlaceSaid ? { "aria-labelledby": placeId } : { "aria-label": placeOf(target) }), role: "group" })}
                    >
                        {isPlaceSaid && (
                            <p className="text-muted-foreground px-4 pt-2 font-sans" id={placeId}>
                                {placeOf(target)}
                            </p>
                        )}
                        {threads?.map((thread) => (
                            <ReviewThread address={address} capabilities={capabilities} hostLabel={hostLabel} key={thread.id} thread={thread} />
                        ))}
                        {drafts?.map((comment) => (
                            <DraftComment address={address} comment={comment} commitId={draftCommitId} hostLabel={hostLabel} key={comment.id} locked={locked} />
                        ))}
                        {composing !== undefined && (
                            <div className="surface-raised text-foreground sticky left-0 mx-3 my-2 max-w-3xl rounded-xl p-3 font-sans text-sm whitespace-normal">
                                <CommentLines line={composing.line} side={composing.side} startLine={composing.startLine} />
                                {canRange && (
                                    <div className="mb-2 space-y-1 not-first:mt-1">
                                        <Button aria-pressed={isPicking} onClick={onPick} size="sm" variant="outline">
                                            {composing.startLine === null ? t`Comment on several lines` : t`Change the lines`}
                                        </Button>
                                        <p className="text-muted-foreground text-xs" role="status">
                                            {isPicking && t`Now press the comment button of the line at the other end.`}
                                        </p>
                                    </div>
                                )}
                                <NewCommentCard
                                    address={address}
                                    base={patchBase}
                                    baseSha={patchBaseSha}
                                    commitId={commitId}
                                    currentBase={currentBase}
                                    currentBaseSha={currentBaseSha}
                                    currentHead={currentHead}
                                    draftCommitId={reviewCommitId}
                                    hostLabel={hostLabel}
                                    // Other lines make another box, which takes the text and the focus over.
                                    key={composing.token}
                                    label={labelOf(composing)}
                                    onDismiss={() => (commentButton.current ? commentButton.current.focus() : onLinkFocusLost?.())}
                                    path={path}
                                    stale={stale}
                                    store={store}
                                    submitLabel={t`Add to review`}
                                />
                            </div>
                        )}
                    </div>
                )}
            </>
        );
    },
);

/**
 * A unified patch, line by line, with the review on it: the conversations already there, the
 * comments in the draft, and a button on each line to add one. The patch and every comment are text
 * from the host or the user and go in as text. What can be done is decided by the capability report.
 */
const ReviewDiff = ({
    address,
    baseBranch,
    baseSha,
    capabilities,
    draftCommitId,
    draftComments,
    filesPage = 1,
    fileText,
    foundAt,
    headSha,
    hostLabel,
    isSideBySide = false,
    locked,
    onLinkFocusLost,
    onShownLines,
    part,
    patch,
    patchBase,
    patchBaseSha,
    patchSha,
    path,
    pullUrl,
    reviewCommitId,
    stale = false,
    threads,
}: {
    address: PullRequestAddress;
    /** The pull request's current base branch: a line links to the host's page only while this patch was compared with it. */
    baseBranch: string;
    /** The base branch's current commit, when the pull request detail names it. */
    // eslint-disable-next-line sonarjs/no-redundant-optional -- callers hand over a value that may be undefined
    baseSha?: string | undefined;
    capabilities: HostCapabilityReportInput;

    draftComments: DraftCommentEntry[];
    /** The commit the draft holds its comments at: a pending comment is edited against it. */
    draftCommitId: string;
    /** The page of the file list the file is on. */
    filesPage?: number;
    /** Reads the file, for the lines around its changes. */
    fileText?: FileTextReader;
    /** A line a search went to, by position in the patch: shown whatever is hidden around it. */
    // eslint-disable-next-line sonarjs/no-redundant-optional -- callers hand over a value that may be undefined
    foundAt?: number | undefined;
    /** The pull request's current head: a line links to the host's page only while this patch is that head's. */
    headSha: string;
    hostLabel: string;
    isSideBySide?: boolean;
    /** A submit holds the draft, so it cannot be edited now. */
    locked: boolean;
    /** Called when a line's copy control that held keyboard focus goes because the patch is no longer the current revision's. */
    onLinkFocusLost?: () => void;
    /** Told which lines of the file are shown around its changes, and that none are once the diff goes. */
    onShownLines?: (lines: ReadonlyArray<FileLine>) => void;
    /** Shows only some hunks of the patch (a step of a guide): the others fold. Without it the whole patch is drawn. */
    part?: ReviewPart;
    patch: string;
    /** The base branch this patch was compared with. */
    patchBase: string;
    /** The base commit the host verified this patch at, `undefined` for a patch that was not verified. */
    // eslint-disable-next-line sonarjs/no-redundant-optional -- callers hand over a value that may be undefined
    patchBaseSha?: string | undefined;
    /** The head commit this patch was requested for: a new comment is made against it, and a draft written at another commit is listed apart. */
    patchSha: string;
    path: string;
    /** The pull request's own page on the host: a line's link is built from it. */
    pullUrl: string;
    /** The commit the review is fixed at once it holds comments, `undefined` before: a comment on another commit would be refused then. */
    reviewCommitId?: string;
    /** The pull request on screen is the last one the host confirmed, and a refresh was refused: no line action is offered from it. */
    stale?: boolean;
    threads: Thread[];
}) => {
    const { t } = useLingui();
    const labelOf = useCommentLabel();
    // A new comment's text, pending save and result are kept outside this diff's rows (rows are keyed by position, so a refreshed
    // patch remounts them): the form under its line, or apart when the line is gone, reads them from the session.
    const shared = use(NewCommentsContext);
    const [own] = useState(createNewCommentStore);
    const store = shared ?? own;
    const session = useNewCommentPlace(store, path);
    // A click that opened nothing (a comment kept apart still holds text) says so, until the next click that does open one.
    const [openRefused, setOpenRefused] = useState(false);
    const lines = useMemo(() => numberDiffLines(patch), [patch]);
    const pairs = useMemo(() => pairDiffLines(lines), [lines]);
    const tokens = useDiffHighlight(patch, path);
    const fileLink = useDiffFileLink(
        path,
        pullUrl,
        { base: patchBase, baseSha: patchBaseSha, sha: patchSha },
        { base: baseBranch, baseSha, sha: headSha },
        stale,
    );
    // The copy result belongs to the comparison it was made in: the same line of a replacement patch is not shown as copied.
    const { copiedUrl, copy, outcome } = useCopyLink(`${patchSha}\u{0}${patchBase}\u{0}${patchBaseSha ?? ""}`, fileLink !== undefined);
    const coarse = useCoarsePointer();
    const wrapLines = useDiffViewStore((state) => state.wrapLines);

    // A diff that is an earlier head's or another base branch's offers no new comment: its line numbers are not the current comparison's.
    const canComment =
        isHostCapabilityAvailable(capabilities, "review.lineComments") &&
        !locked &&
        !stale &&
        patchSha === headSha &&
        patchBase === baseBranch &&
        patchBaseSha !== undefined &&
        patchBaseSha !== "" &&
        patchBaseSha === baseSha;
    const threadsByLine = useMemo(() => groupByLine(threads, threadLineKey), [threads]);
    // A draft's line numbers mean something only at the commit it was written at: after a push another line can sit at the same
    // number. So a draft goes under a line only when this patch is that commit's; any other draft is listed apart, not on a line.
    const draftsFitPatch = draftCommitId === patchSha;
    const placedDrafts = useMemo(
        () =>
            draftsFitPatch
                ? draftComments.filter(
                      (comment) =>
                          comment.side === "new" ||
                          (comment.base === patchBase && comment.baseSha !== undefined && comment.baseSha !== "" && comment.baseSha === patchBaseSha),
                  )
                : [],
        [draftComments, draftsFitPatch, patchBase, patchBaseSha],
    );
    const apartDrafts = useMemo(() => draftComments.filter((comment) => !placedDrafts.includes(comment)), [draftComments, placedDrafts]);
    // On this patch's own commit an old-side comment is apart for its base: another one, or none known (the host stores no base for a draft).
    const unverifiedDrafts = draftsFitPatch ? apartDrafts.filter((comment) => comment.base === undefined) : NONE_DRAFTS;
    const otherBaseDrafts = draftsFitPatch ? apartDrafts.filter((comment) => comment.base !== undefined) : NONE_DRAFTS;
    const draftsByLine = useMemo(() => groupByLine(placedDrafts, (comment) => lineKey(comment.side, comment.line)), [placedDrafts]);
    const placed = useMemo(
        () =>
            new Set(
                lines.flatMap((line) => {
                    const target = diffLineTarget(line);

                    return target === null ? [] : [lineKey(target.side, target.line)];
                }),
            ),
        [lines],
    );
    const sessionText = useMemo(() => (session === undefined ? undefined : commentRangeText(lines, session)), [lines, session]);
    const loose = useMemo(() => unplacedThreads(threads, placed), [placed, threads]);
    // A draft comment on a line this patch does not show (it was cut short) must not vanish from sight.
    const looseDrafts = useMemo(() => placedDrafts.filter((comment) => !placed.has(lineKey(comment.side, comment.line))), [placed, placedDrafts]);
    const composingKey = session === undefined ? null : lineKey(session.side, session.line);
    // A new comment whose line this patch does not show is not dropped, nor moved to another line: it is kept apart, for the revision it was written on.
    // It stays on the diff only while the diff is the very comparison it was opened on (head and base) and the line is the same line: a
    // later comparison can hold identical text from another block at the same side and number, and the comment is not carried there.
    const strandedComposer =
        session !== undefined &&
        composingKey !== null &&
        (session.detached || session.sha !== patchSha || session.base !== patchBase || session.baseSha !== patchBaseSha || sessionText !== session.lineText)
            ? session
            : undefined;
    const strandedPath = strandedComposer === undefined ? undefined : path;

    // Once apart, always apart: a later patch can hold unrelated code at the same side and number, and the comment is saved for its own revision.
    useEffect(() => {
        // eslint-disable-next-line react-you-might-not-need-an-effect/no-event-handler -- syncs the external comment store with what this diff shows
        if (strandedPath !== undefined) {
            store.detach(strandedPath);
        }
    }, [store, strandedPath]);
    const earlierCommit = shortSha(draftCommitId);
    const strandedCommit = strandedComposer === undefined ? undefined : shortSha(strandedComposer.sha);
    const strandedLine = strandedComposer?.line;
    const strandedStart = strandedComposer?.startLine ?? null;
    const composed = strandedComposer === undefined ? session : undefined;
    const anchorKey = composed?.anchor;
    // Found again in each patch: the same comparison can come back with its rows moved.
    const openAnchor = useMemo(() => {
        const position =
            anchorKey === undefined
                ? -1
                : lines.findIndex((line) => {
                      const target = diffLineTarget(line);

                      return target !== null && lineKey(target.side, target.line) === anchorKey;
                  });

        return position === -1 ? undefined : position;
    }, [anchorKey, lines]);
    const canRange = canComment && isHostCapabilityAvailable(capabilities, "review.rangeComments");
    const {
        choosing,
        end: choiceEnd,
        handlers,
        isDragging,
        isPicking,
        refusal,
        refusedAt,
        togglePicking,
    } = useCommentRange({
        canRange,
        lines,
        onOpen: (anchor, head) => {
            const range = commentRange(lines, anchor, head);
            const from = lines[anchor] === undefined ? null : diffLineTarget(lines[anchor]);

            if (typeof range !== "string" && from !== null) {
                const { line, side, startLine } = range;

                setOpenRefused(
                    !store.open(path, patchSha, patchBase, side, line, commentRangeText(lines, range), patchBaseSha, {
                        anchor: lineKey(from.side, from.line),
                        startLine,
                    }),
                );
            }
        },
        openAnchor,
        openToken: composed?.token,
    });
    const latestPick = useRef(togglePicking);

    useLayoutEffect(() => {
        latestPick.current = togglePicking;
    });

    // The same function on every draw, so that a row is not drawn again for it.
    const onPick = useCallback(() => latestPick.current(), []);
    const marked = choosing ?? composed;
    // Lines under a drag stay as they are until it ends, or the rows would move from under the pointer.
    const { line: chosenLine, side: chosenSide, startLine: chosenStart = null } = (isDragging ? null : choosing) ?? {};
    const commented = useMemo(
        () =>
            commentedPositions(lines, [
                ...threads,
                ...placedDrafts,
                ...(composed === undefined ? [] : [composed]),
                ...(chosenLine === undefined || chosenSide === undefined ? [] : [{ line: chosenLine, side: chosenSide, startLine: chosenStart }]),
            ]),
        [chosenLine, chosenSide, chosenStart, composed, lines, placedDrafts, threads],
    );
    const kept = useMemo(() => (foundAt === undefined ? commented : new Set([...commented, foundAt])), [commented, foundAt]);
    const quiet = useQuietDiff({ isSideBySide, kept, lines, pairs, path });
    // Hunks opened by hand: in the file's shared record when this part has a name, in this diff alone when it has none.
    const partOpens = use(PartOpensContext);
    const [ownOpens] = useState(createPartOpens);
    const opens = partOpens ?? ownOpens;
    const opensKey = `${path}\u{0}${patchSha}`;
    const openedByHand = useSyncExternalStore(
        opens.subscribe,
        () => opens.of(opensKey),
        () => opens.of(opensKey),
    );
    const [partShown, setPartShown] = useState<{ hunks: ReadonlySet<number>; lines: typeof lines } | null>(null);
    const shownHunks = partShown?.lines === lines ? partShown.hunks : NONE_HUNKS;
    const partFold = useMemo(() => {
        if (part === undefined) {
            return undefined;
        }

        if (part.id === undefined) {
            return partFoldOf({ commented, lines, opened: new Map([...shownHunks].map((hunk) => [hunk, 0] as const)), part: { ...part, id: 0 } });
        }

        return partFoldOf({ commented, lines, opened: openedByHand, part });
    }, [commented, lines, openedByHand, part, shownHunks]);
    const shapedRows = useMemo(() => {
        if (partFold === undefined || partFold.folded.size === 0) {
            return quiet.rows;
        }

        const { folded, hunkOf } = partFold;
        const shaped: DiffRow[] = [];

        for (const row of quiet.rows) {
            const at = row.kind === "hunk" || row.kind === "folded" ? row.at : linesOfRow(row)[0];
            const hunk = at === undefined ? -1 : (hunkOf[at] ?? -1);

            if (!folded.has(hunk)) {
                shaped.push(row);
            } else if (row.kind === "hunk" || row.kind === "folded") {
                shaped.push({ at: row.at, kind: "folded" });
            }
        }

        return shaped;
    }, [partFold, quiet.rows]);
    const { setStop, stop } = useRowStop(
        lines.length,
        (index) =>
            fileLink !== undefined &&
            quiet.isDrawn(index) &&
            partFold?.folded.has(partFold.hunkOf[index] ?? -1) !== true &&
            lines[index] !== undefined &&
            diffLineTarget(lines[index]) !== null,
    );
    const marks = part?.marked ?? NONE_MARKS;
    const discussedRows = useMemo(
        () =>
            rangePositions(lines, [
                ...threads,
                ...placedDrafts,
                ...marks.map(({ line, side, startLine }) => {
                    return { line, side, startLine: startLine ?? line };
                }),
            ]),
        [lines, marks, placedDrafts, threads],
    );
    // Side by side, an unchanged line stands on both sides, and is marked on the one the comment is on.
    const isMarked = (index: number, on: DiffSide | undefined, line: NumberedDiffLine): { chosen: boolean; discussed: boolean } => {
        return {
            chosen: marked !== undefined && (on === undefined || on === marked.side) && isInCommentRange(line, marked),
            discussed: (on !== "old" && discussedRows.new.has(index)) || (on !== "new" && discussedRows.old.has(index)),
        };
    };
    const isOnlyHere = part === undefined || part.isFirst;
    const earlierLabelId = useId();
    const root = useRef<HTMLDivElement>(null);
    // A backend from before it names no such capability, and nothing is offered.
    const reader = isHostCapabilityAvailable(capabilities, "pullRequest.fileText") ? fileText : undefined;
    const isCurrent = !stale && patchSha === headSha;
    const more = useMoreContext({
        address,
        comparison: `${patchSha}\u{0}${patchBase}\u{0}${patchBaseSha ?? ""}`,
        diff: root,
        headSha: patchSha,
        isReadable: isCurrent,
        lines,
        onFocusLost: onLinkFocusLost,
        page: filesPage,
        path,
        reader,
        rows: shapedRows,
    });
    // Of the rows that are no line of the patch, only the file's lines are many.
    const rows = quiet.isAll ? NONE_ROWS : more.rows;
    const shownLines = useMemo(() => rows.flatMap((row) => (row.kind === "file" ? [row.line] : [])), [rows]);

    useEffect(() => {
        if (shownLines.length === 0) {
            return undefined;
        }

        onShownLines?.(shownLines);

        return () => onShownLines?.([]);
    }, [onShownLines, shownLines]);

    const rowKinds = useMemo(() => rows.map(({ kind }) => (kind === "file" || kind === "gap" ? kind : "patch")), [rows]);
    const widthLines = useMemo(() => [...lines, ...shownLines], [lines, shownLines]);
    // As wide as the controls before a line's text.
    const gutter = canComment ? "w-12 any-pointer-coarse:w-22" : "w-12 any-pointer-coarse:w-17";

    const draftCard = (comment: DraftCommentEntry) => (
        <DraftComment address={address} comment={comment} commitId={draftCommitId} hostLabel={hostLabel} key={comment.id} locked={locked} />
    );

    const drawLine = (index: number, side?: SplitSide) => {
        const line = lines[index] as NumberedDiffLine;
        const target = diffLineTarget(line);
        const key = target === null ? null : lineKey(target.side, target.line);
        const { chosen, discussed } = isMarked(index, side, line);
        // What hangs off a line is drawn once: a part that shows the hunk as code only leaves it to the part that draws it.
        const quietHere = part?.quiet?.has(partFold?.hunkOf[index] ?? -1) === true;
        const url = target === null || fileLink === undefined ? undefined : diffLineUrl(fileLink, target);

        return (
            // The patch is static text, so the line's position is its stable key.
            <DiffLineRow
                address={address}
                alwaysRevealed={coarse}
                canComment={canComment}
                canRange={canRange}
                capabilities={capabilities}
                changed={quiet.changed.get(index)}
                choosing={index === choiceEnd ? (choosing ?? undefined) : undefined}
                chosen={chosen}
                commitId={patchSha}
                composing={!quietHere && key !== null && composingKey === key ? composed : undefined}
                copiedUrl={url !== undefined && url === copiedUrl ? copiedUrl : undefined}
                currentBase={baseBranch}
                currentBaseSha={baseSha}
                currentHead={headSha}
                discussed={discussed}
                draftCommitId={draftCommitId}
                drafts={key === null || quietHere ? undefined : draftsByLine.get(key)}
                fileLink={fileLink}
                hostLabel={hostLabel}
                index={index}
                isPicking={isPicking && composingKey === key}
                key={rowKey(line, index, patchSha, patchBase, patchBaseSha)}
                // A line's position within one comparison is its identity there; another comparison's row at the same position is another
                // line, so it is a new row (a focused control on it is not carried over to mean something else).

                line={quiet.lineAt(index)}
                locked={locked}
                onCopy={copy}
                onLinkFocusLost={onLinkFocusLost}
                onPick={onPick}
                onStop={setStop}
                patchBase={patchBase}
                patchBaseSha={patchBaseSha}
                path={path}
                refusal={index === refusedAt ? refusal : null}
                reviewCommitId={reviewCommitId}
                side={side}
                stale={stale}
                store={store}
                tabStop={index === stop}
                threads={key === null || quietHere ? undefined : threadsByLine.get(key)}
                tokens={tokens[index]}
            />
        );
    };

    return (
        <div
            className={cn("group/diff @container overflow-x-auto font-mono text-xs leading-5", isDragging && "cursor-row-resize select-none")}
            data-copy-rows=""
            data-copy-side={isSideBySide ? "new" : undefined}
            data-picking={isPicking ? "" : undefined}
            data-wrap={wrapLines || isSideBySide ? "" : undefined}
            {...handlers}
            onPointerDown={(event) => {
                handlers.onPointerDown(event);

                if (isSideBySide) {
                    takeCopySide(event);
                }
            }}
            ref={root}
            role="presentation"
        >
            {reader !== undefined && <ShownStatus said={more.said} />}
            {canRange && (
                // repo-rule-disable-next-line live-region-mounted-with-its-message -- it is there with the diff, before any line is refused
                <p className="sr-only" role="status">
                    {refusal ?? (choiceEnd !== undefined && choosing !== null ? labelOf(choosing) : null)}
                </p>
            )}
            <CopyLinkStatus outcome={outcome} />
            <StatusMessage className="text-muted-foreground px-4 py-1 font-sans text-xs">
                {openRefused && session !== undefined && t`Save or discard your earlier comment on this file before you start another.`}
            </StatusMessage>
            <WhitespaceNote className="sticky left-0 w-[100cqw]" hidden={quiet.hidden} isAll={quiet.isAll} isShown={quiet.isShown} onToggle={quiet.toggle} />
            {/* As wide as the longest line, so a tint does not end where the panel does. */}
            <div className="w-max min-w-full group-data-wrap/diff:w-auto">
                <DiffBlocks className="block" gutter={3.5} lines={widthLines} rowKinds={rowKinds} rowPlaces={quiet.placesOf(rows)} total={lines.length}>
                    {drawRows({
                        as: "div",
                        copy: (index, old = index) => (
                            <SplitCopy
                                as="div"
                                className={markOf(isMarked(old, "old", lines[old] as NumberedDiffLine))}
                                gutter={gutter}
                                index={old}
                                text={quiet.lineAt(index).text}
                                tokens={tokens[index]}
                            />
                        ),
                        folded: (at) =>
                            partFold?.folded.has(at) === true ? (
                                <PartFoldedRow
                                    header={lines[at]?.text ?? ""}
                                    key={`folded:${String(at)}`}
                                    leadsTo={partFold.leads.get(at)}
                                    onGoTo={part?.onGoTo}
                                    onShow={() => {
                                        if (part?.id === undefined) {
                                            setPartShown({ hunks: new Set([...shownHunks, at]), lines });
                                        } else {
                                            opens.open(opensKey, at, part.id);
                                        }
                                    }}
                                />
                            ) : (
                                <FoldedHunkRow header={lines[at]?.text ?? ""} key={`folded:${String(at)}`} onShow={() => quiet.show(at)} />
                            ),
                        fileLine: (line, side) => (
                            <FileLineRow gutter={gutter} key={`file:${String(line.new)}`} line={line} side={side} tokens={more.tokens.get(line.new)} />
                        ),
                        gap: ({ gap, hidden }) => (
                            <GapRow
                                gap={gap}
                                hidden={hidden}
                                hostLabel={hostLabel}
                                isOver={more.isOver}
                                isReadable={isCurrent}
                                isReading={more.readingAt !== null}
                                isReadingHere={more.readingAt?.at === gap.hunk}
                                key={`gap:${String(gap.hunk)}`}
                                onRefresh={more.onRefresh}
                                onShow={more.onShow}
                                problem={more.problem?.at === gap.hunk ? more.problem.problem : undefined}
                            />
                        ),
                        isSideBySide,
                        line: drawLine,
                        rows,
                    })}
                </DiffBlocks>
            </div>
            {isOnlyHere && strandedComposer !== undefined && (
                <section className="font-sans text-sm">
                    <p className="text-muted-foreground px-4 pt-3 font-mono text-xs">
                        {strandedStart === null
                            ? t`Your unsaved comment on line ${strandedLine} was written on an earlier revision (${strandedCommit}); this diff no longer shows that line`
                            : t`Your unsaved comment on lines ${strandedStart} to ${strandedLine} was written on an earlier revision (${strandedCommit}); this diff no longer shows those lines`}
                    </p>
                    <div className="surface-raised text-foreground sticky left-0 mx-3 my-2 max-w-3xl rounded-xl p-3 whitespace-normal">
                        <NewCommentCard
                            address={address}
                            base={strandedComposer.base}
                            baseSha={strandedComposer.baseSha}
                            commitId={strandedComposer.sha}
                            currentBase={baseBranch}
                            currentBaseSha={baseSha}
                            currentHead={headSha}
                            draftCommitId={reviewCommitId}
                            hostLabel={hostLabel}
                            label={labelOf(strandedComposer)}
                            onDismiss={onLinkFocusLost}
                            path={path}
                            stale={stale}
                            store={store}
                            submitLabel={t`Add to review`}
                        />
                    </div>
                </section>
            )}
            {isOnlyHere && looseDrafts.length > 0 && (
                <div className="font-sans text-sm">
                    <p className="text-muted-foreground px-4 pt-3 font-mono text-xs">{t`Your comments on lines this diff does not show`}</p>
                    {looseDrafts.map((comment) => draftCard(comment))}
                </div>
            )}
            {isOnlyHere && !draftsFitPatch && apartDrafts.length > 0 && (
                <section aria-labelledby={earlierLabelId} className="font-sans text-sm">
                    <p className="text-muted-foreground px-4 pt-3 font-mono text-xs" id={earlierLabelId}>
                        {t`Your comments from an earlier revision (${earlierCommit}); their line numbers refer to that revision, not to this diff`}
                    </p>
                    {apartDrafts.map((comment) => draftCard(comment))}
                </section>
            )}
            {isOnlyHere && otherBaseDrafts.length > 0 && (
                <section aria-labelledby={earlierLabelId} className="font-sans text-sm">
                    <p className="text-muted-foreground px-4 pt-3 font-mono text-xs" id={earlierLabelId}>
                        {t`Your comments on lines of the old file were written against another base branch; their line numbers refer to that comparison, not to this diff`}
                    </p>
                    {otherBaseDrafts.map((comment) => draftCard(comment))}
                </section>
            )}
            {isOnlyHere && unverifiedDrafts.length > 0 && (
                <section aria-label={t`Comments whose original comparison could not be verified`} className="font-sans text-sm">
                    <p className="text-muted-foreground px-4 pt-3 font-mono text-xs">
                        {t`Your comments on lines of the old file: the comparison they were written against could not be verified, so they are not placed on a line`}
                    </p>
                    {unverifiedDrafts.map((comment) => draftCard(comment))}
                </section>
            )}
            {isOnlyHere && loose.length > 0 && (
                <div className="font-sans text-sm">
                    <p className="text-muted-foreground px-4 pt-3 font-mono text-xs">{t`Conversations on lines this diff no longer shows`}</p>
                    {loose.map((thread) => (
                        <ReviewThread address={address} capabilities={capabilities} hostLabel={hostLabel} key={thread.id} thread={thread} />
                    ))}
                </div>
            )}
        </div>
    );
};

export type { ReviewPart } from "../lib/part-fold";
export default ReviewDiff;
