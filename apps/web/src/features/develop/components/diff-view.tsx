"use client";

import type { DiffLineKind, TextRange } from "@neore/client-runtime";
import { diffLineTarget, numberDiffLines, pairDiffLines } from "@neore/client-runtime";
import DiffBlocks from "@neore/ui/components/diff-blocks";
import DiffLineContent from "@neore/ui/components/diff-line-content";
import useDiffHighlight from "@neore/ui/hooks/use-diff-highlight";
import cn from "@neore/ui/utils/cn";
import type { DiffLineTokens } from "@neore/ui/utils/diff-highlight";
import { memo, useMemo } from "react";

import { diffLineUrl } from "../lib/deep-links";
import { useDiffViewStore } from "../lib/diff-view-store";
import { useHunkRow } from "../lib/use-hunk-row";
import { useDiffFileLink } from "../lib/use-path-anchor";
import { useQuietDiff } from "../lib/use-quiet-diff";
import { CopyLinkStatus, DiffLineLink, useCoarsePointer, useCopyLink, useLineCopyLabel, useRowReveal, useRowStop } from "./copy-link-button";
import type { SplitSide } from "./split-rows";
import { drawRows, SplitCopy, takeCopySide } from "./split-rows";
import { FoldedHunkRow, WhitespaceNote } from "./whitespace-notes";

const LINE_STYLE: Record<DiffLineKind, string> = {
    add: "bg-success/10",
    context: "",
    hunk: "bg-muted text-muted-foreground focus-visible:ring-ring scroll-mt-4 outline-none focus-visible:ring-2 focus-visible:ring-inset",
    meta: "text-muted-foreground italic",
    remove: "bg-destructive/10",
};

interface Line {
    changed: ReadonlyArray<TextRange> | undefined;
    kind: DiffLineKind;
    target: ReturnType<typeof diffLineTarget>;
    text: string;
    tokens: DiffLineTokens;
}

/**
 * One line. Memoized, and given the copied address only when it is this line's own, so a copy draws the line copied
 * (and the one that loses its check), not every line of the patch.
 */
const DiffRow = memo(
    ({
        alwaysRevealed,
        copiedUrl,
        fileLink,
        index,
        onCopy,
        onFocusLost,
        onStop,
        row,
        side,
        tabStop,
    }: {
        /** Every line shows its control (a touch screen has no hover to reveal it). */
        alwaysRevealed: boolean;
        copiedUrl: string | undefined;
        fileLink: string | undefined;
        /** The row's position in the patch: its identity as the diff's tab stop. */
        index: number;
        onCopy: (url: string) => void;
        onFocusLost: (() => void) | undefined;
        /** Called with the row's index when it takes focus, so the diff knows its one tab stop. */
        onStop: (index: number) => void;
        row: Line;
        /** The side it stands on, while the diff is read side by side. */
        side: SplitSide | undefined;
        /** This row is the one tab stop of the diff's copy rows. */
        tabStop: boolean;
    }) => {
        const { target } = row;
        const copyLabel = useLineCopyLabel(target);
        const hunkRow = useHunkRow(row);
        // The row is a button named for what it does and the line it holds (a button's content is not read apart from its name).
        const { handlers, revealed } = useRowReveal(
            alwaysRevealed || copiedUrl !== undefined,
            fileLink !== undefined && target !== null && copyLabel !== undefined
                ? {
                      label: `${copyLabel}: ${row.text}`,
                      onActivate: () => onCopy(diffLineUrl(fileLink, target)),
                      onFocusLost,
                      onStop: () => onStop(index),
                      tabStop,
                  }
                : undefined,
            hunkRow && onFocusLost,
        );

        return (
            <span className={cn("group flex min-w-full px-3", LINE_STYLE[row.kind])} data-line-row={index} data-side={side} {...handlers} {...hunkRow}>
                <DiffLineLink
                    copiedUrl={copiedUrl}
                    fileLink={fileLink}
                    onCopy={onCopy}
                    onFocusLost={onFocusLost}
                    revealed={revealed}
                    rowActs
                    target={row.target}
                />
                <span
                    className="min-w-0 flex-1 pl-1 whitespace-pre group-data-wrap/diff:wrap-anywhere group-data-wrap/diff:whitespace-pre-wrap"
                    data-line-text=""
                >
                    {row.text === "" ? " " : <DiffLineContent changed={row.changed} text={row.text} tokens={row.tokens} />}
                </span>
            </span>
        );
    },
);

/**
 * A unified patch, line by line, each content line with a copy-link action. The patch is text from the host and goes in as text:
 * React escapes it, and nothing here parses it as markup. The patch is read into lines once, and the copy state is the file's.
 */
const DiffView = ({
    baseBranch,
    baseSha,
    foundAt,
    headSha,
    isSideBySide = false,
    onLinkFocusLost,
    patch,
    patchBase,
    patchBaseSha,
    patchSha,
    path,
    pullUrl,
    stale = false,
}: {
    /** The pull request's current base branch: a line links to the host's page only while the patch was compared with it. */
    baseBranch: string;
    /** The base branch's current commit, when the pull request detail names it. */
    // eslint-disable-next-line sonarjs/no-redundant-optional -- callers hand over a value that may be undefined
    baseSha?: string | undefined;
    /** A line a search went to, by position in the patch: shown whatever is hidden around it. */
    // eslint-disable-next-line sonarjs/no-redundant-optional -- callers hand over a value that may be undefined
    foundAt?: number | undefined;
    /** The pull request's current head: a line links to the host's page only while the patch is this head's. */
    headSha: string;
    isSideBySide?: boolean;
    /** Called when a line's copy control that held keyboard focus goes because the patch is no longer the current revision's. */
    onLinkFocusLost?: () => void;
    patch: string;
    /** The base branch this patch was compared with. */
    patchBase: string;
    /** The base commit the host verified this patch at, `undefined` for a patch that was not verified. */
    // eslint-disable-next-line sonarjs/no-redundant-optional -- callers hand over a value that may be undefined
    patchBaseSha?: string | undefined;
    /** The head commit this patch was requested for. */
    patchSha: string;
    path: string;
    pullUrl: string;
    /** The pull request on screen is the last one the host confirmed, and a refresh was refused: no line action is offered from it. */
    stale?: boolean;
}) => {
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
    const tokens = useDiffHighlight(patch, path);
    const lines = useMemo(() => numberDiffLines(patch), [patch]);
    const pairs = useMemo(() => pairDiffLines(lines), [lines]);
    const kept = useMemo(() => (foundAt === undefined ? undefined : new Set([foundAt])), [foundAt]);
    const quiet = useQuietDiff({ isSideBySide, kept, lines, pairs, path });
    const { changed, rows } = quiet;
    const drawn = useMemo(
        () =>
            lines.map((line, index): Line => {
                return { changed: changed.get(index), kind: line.kind, target: diffLineTarget(line), text: line.text, tokens: tokens[index] };
            }),
        [changed, lines, tokens],
    );
    const { setStop, stop } = useRowStop(drawn.length, (index) => fileLink !== undefined && quiet.isDrawn(index) && (drawn[index]?.target ?? null) !== null);

    const drawLine = (index: number, side?: SplitSide) => {
        const unchanged = quiet.lineAt(index);
        const patchLine = drawn[index] as Line;
        // As the row draws it; what it is the line of stays as it is.
        const row = unchanged.kind === patchLine.kind ? patchLine : { ...patchLine, kind: unchanged.kind, text: unchanged.text };
        const own = copiedUrl !== undefined && fileLink !== undefined && row.target !== null && diffLineUrl(fileLink, row.target) === copiedUrl;

        return (
            <DiffRow
                alwaysRevealed={coarse}
                copiedUrl={own ? copiedUrl : undefined}
                fileLink={fileLink}
                // A line's position within one comparison is its identity there; another comparison's row at the same position is
                // another line, so it is a new row (a focused control on it is not carried over to mean something else).

                index={index}
                key={`${patchSha}\u{0}${patchBase}\u{0}${patchBaseSha ?? ""}\u{0}${row.target === null ? `#${String(index)}` : `${row.target.side}:${String(row.target.line)}:${row.text}`}`}
                onCopy={copy}
                onFocusLost={onLinkFocusLost}
                onStop={setStop}
                row={row}
                side={side}
                tabStop={index === stop}
            />
        );
    };

    return (
        <>
            <WhitespaceNote hidden={quiet.hidden} isAll={quiet.isAll} isShown={quiet.isShown} onToggle={quiet.toggle} />
            <pre
                className="group/diff overflow-x-auto font-mono text-xs leading-5"
                data-copy-rows=""
                data-copy-side={isSideBySide ? "new" : undefined}
                data-wrap={wrapLines || isSideBySide ? "" : undefined}
                onPointerDown={isSideBySide ? takeCopySide : undefined}
            >
                {/* As wide as the longest line, so a tint does not end where the panel does. */}
                <code className="block w-max min-w-full group-data-wrap/diff:w-auto">
                    <DiffBlocks as="span" className="block" gutter={3.25} lines={lines} rowPlaces={quiet.placesOf(rows)} total={lines.length}>
                        {drawRows({
                            as: "span",
                            copy: (index) => (
                                <SplitCopy as="span" gutter="w-9 any-pointer-coarse:w-14" text={quiet.lineAt(index).text} tokens={tokens[index]} />
                            ),
                            folded: (at) => <FoldedHunkRow header={lines[at]?.text ?? ""} key={`folded:${String(at)}`} onShow={() => quiet.show(at)} />,
                            isSideBySide,
                            line: drawLine,
                            rows,
                        })}
                    </DiffBlocks>
                </code>
            </pre>
            <CopyLinkStatus outcome={outcome} />
        </>
    );
};

export default DiffView;
