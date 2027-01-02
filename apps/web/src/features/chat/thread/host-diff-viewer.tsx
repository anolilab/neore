"use client";

/**
 * A host turn's frozen patch as text, one list of lines per file, where lines can be selected and commented on
 * (acp-agent-host.md §4.9). The patch is the agent's text, so every line is plain text, never Markdown. Each file's
 * lines are a multi-select list with a roving tab stop: Arrow keys move, Shift with an arrow extends the selection,
 * Space selects the line, Enter (or the button) opens the comment box, Escape clears. A selection stays in one file
 * and in one hunk: the comment quotes a single hunk header, so extending past the hunk's edge does nothing.
 * Side by side, both ends of a selection stay on one side, and Left and Right go to the other. What is selected is what is quoted, and a sent
 * quote is found again only as consecutive lines of the patch (`parse-diff-comments.ts`): so removed lines between two lines of the new side
 * are selected with them, and a selection on the old side ends where the removed lines do.
 * The review keys (`review-keys.ts`) move between changes and files.
 */

import { Trans, useLingui } from "@lingui/react/macro";
import type { DiffFile, DiffFileLine, DiffRow, PatchFile, PatchLineKind } from "@neore/client-runtime";
import { classifyPatch, describeRange, linesOfRow, pairPatchLines, parsePatchFiles, rangeOf, sameHunk, splitPatchFiles } from "@neore/client-runtime";
import { Button } from "@neore/ui/components/button";
import DiffBlocks from "@neore/ui/components/diff-blocks";
import DiffLineContent from "@neore/ui/components/diff-line-content";
import useDiffHighlight from "@neore/ui/hooks/use-diff-highlight";
import cn from "@neore/ui/utils/cn";
import type { DiffLineTokens } from "@neore/ui/utils/diff-highlight";
import { ChatCircleDotsIcon } from "@phosphor-icons/react";
import type { FC, KeyboardEvent, MouseEvent, ReactNode } from "react";
import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";

import FindFile from "@/components/diff/find-file";
import { BlockUndoRows } from "@/features/chat/checkpoints/block-undo-rows";
import DiffCommentForm from "@/features/chat/host/diff-comment-form";
import { useDiffCommentStore, useDiffDraft, useDiffDraftFull } from "@/features/chat/host/diff-comments-store";
import { boxKey, useUnfinishedCommentsStore } from "@/features/chat/host/unfinished-comments-store";
import type { SplitSide } from "@/features/develop/components/split-rows";
import { drawRows, takeCopySide } from "@/features/develop/components/split-rows";
import { FoldedHunkRow, useFoldedText, WhitespaceNote } from "@/features/develop/components/whitespace-notes";
import { holdPlace } from "@/features/develop/lib/hold-place";
import { useIsSideBySide } from "@/features/develop/lib/use-is-side-by-side";
import { useQuietDiff } from "@/features/develop/lib/use-quiet-diff";
import { drawnHunksOf, handleReviewKey } from "@/features/keyboard/lib/review-keys";
import { revealHidden } from "@/lib/reveal-hidden";

import type { DialogSearch, FoundLine } from "./agent-diff-search";
import AgentDiffSearch, { diffFileKey } from "./agent-diff-search";
import AskAboutLines from "./ask-about-lines";
import DiffFileNote from "./diff-file-note";
import ReviewKeysHint from "./review-keys-hint";

const LINE_CLASS: Record<PatchLineKind, string | undefined> = {
    add: "bg-success/10",
    context: undefined,
    header: "text-muted-foreground font-medium",
    hunk: "text-muted-foreground",
    remove: "bg-destructive/10",
};

interface Selection {
    anchor: number;
    file: number;
    head: number;
}

interface HostDiffViewerProps {
    /** Where comments go; without it the patch is shown read-only. */
    comment?: { messageId: string; threadId: string };
    /** Names this diff among those searched together, when it is only read; otherwise its message does. */
    diffKey?: string;
    /** The file to bring to the top first, when the diff was opened for one. */
    focusPath?: string;
    /** The line a search around this diff went to. */
    found?: FoundLine;
    /** One of several diffs in a row, whose surroundings explain the keys and lead on from its ends (`handleReviewPartKey`). */
    isPart?: boolean;
    /** Lines are only chosen here, to ask about them: nothing can be commented, and a second press without Shift chooses up to there. */
    isSelectOnly?: boolean;
    patch: string;
    /** The search of the dialog the diff is alone in. */
    search?: DialogSearch;
}

/** The positions of the selectable lines between two others, in order, and only those under the anchor's hunk. */
const positionsBetween = (file: DiffFile, { anchor, head }: Pick<Selection, "anchor" | "head">): number[] =>
    file.lines.flatMap((line, index) =>
        index >= Math.min(anchor, head) && index <= Math.max(anchor, head) && line.selectable && line.hunk === file.lines[anchor]?.hunk ? [index] : [],
    );

const linesBetween = (file: DiffFile, selection: Pick<Selection, "anchor" | "head">): DiffFileLine[] =>
    positionsBetween(file, selection).map((index) => file.lines[index] as DiffFileLine);

/** The side a line is selected on: an unchanged one is on the new side. */
const sideOf = (file: DiffFile, index: number): SplitSide => (file.lines[index]?.kind === "remove" ? "old" : "new");

/**
 * The lines in the order they are read, by position: side by side, a removed line is followed by the one beside it. A hunk of which nothing is
 * left is one stop, by the position of its header.
 */
const readingOrder = (file: DiffFile, rows: ReadonlyArray<DiffRow>): number[] =>
    rows.flatMap((row) => (row.kind === "folded" ? [row.at] : linesOfRow(row).filter((index) => file.lines[index]?.selectable === true)));

/** Whether a selection can go from one line to another. On the old side of a diff side by side, only over removed lines. */
const canExtend = (file: DiffFile, anchor: number, index: number, isSideBySide: boolean): boolean =>
    sameHunk(file, anchor, index) &&
    (!isSideBySide || sideOf(file, index) === "new" || linesBetween(file, { anchor, head: index }).every((line) => line.kind === "remove"));

/** The first line drawn of each hunk: where the review keys go for that change, since the header itself is no option of the list. */
const hunkStarts = (rows: ReadonlyArray<DiffRow>): ReadonlySet<number> =>
    new Set(rows.flatMap((row, index) => (rows[index - 1]?.kind === "hunk" ? linesOfRow(row).slice(0, 1) : [])));

interface DiffFileViewProps {
    commented: ReadonlySet<string>;
    file: DiffFile;
    fileIndex: number;
    /** The line a search went to, by position. */
    foundAt: number | undefined;
    isSelectOnly: boolean;
    isSideBySide: boolean;
    messageId: string;
    /** The selection, when it is in this file; every other file gets `undefined`, so selecting lines draws only this file again. */
    selection: Selection | undefined;
    setSelection: (next: Selection | undefined) => void;
    threadId: string;
    /** The tokens of the patch's lines, by line id. */
    tokens: ReadonlyMap<string, DiffLineTokens>;
}

const DiffFileView = memo(
    ({ commented, file, fileIndex, foundAt, isSelectOnly, isSideBySide, messageId, selection, setSelection, threadId, tokens }: DiffFileViewProps) => {
        const { t } = useLingui();
        const mine = selection?.file === fileIndex ? selection : undefined;
        const pairs = useMemo(() => pairPatchLines(file.lines), [file]);
        const elements = useRef(new Map<number, HTMLDivElement>());
        const focusedLine = useRef<number | undefined>(undefined);
        // Named by its place as well: a patch can hold the same file twice.
        const linesBox = boxKey(threadId, messageId, `lines-${String(fileIndex)}`, file.path);
        const fileBox = boxKey(threadId, messageId, `file-${String(fileIndex)}`, file.path);
        const boxLines = useUnfinishedCommentsStore((state) => state.boxes[linesBox]?.lines);
        // What is selected, commented, being commented or searched for is shown as the patch has it.
        const kept = useMemo(
            () =>
                new Set([
                    ...file.lines.flatMap((line, index) => (commented.has(`${file.path}\u{0}${line.id}`) ? [index] : [])),
                    ...(boxLines ? positionsBetween(file, boxLines) : []),
                    ...(mine ? positionsBetween(file, mine) : []),
                    ...(foundAt === undefined ? [] : [foundAt]),
                ]),
            [boxLines, commented, file, foundAt, mine],
        );
        const quiet = useQuietDiff({ isSideBySide, kept, lines: file.lines, pairs, path: file.path });
        const { changed, rows } = quiet;
        const order = useMemo(() => readingOrder(file, rows), [file, rows]);
        const starts = useMemo(() => hunkStarts(rows), [rows]);
        const [lastStop, setStop] = useState(() => order[0] ?? 0);
        const [lastFound, setLastFound] = useState(foundAt);

        // The list goes on from the line a search went to, however the search is closed.
        if (foundAt !== lastFound) {
            setLastFound(foundAt);
            setStop(foundAt ?? lastStop);
        }

        // The line can be hidden since.
        const stop = order.includes(lastStop) ? lastStop : (order[0] ?? 0);
        const foldedText = useFoldedText();
        const isFileBoxOpen = useUnfinishedCommentsStore((state) => state.boxes[fileBox] !== undefined);
        const { close, open } = useUnfinishedCommentsStore.getState();
        const fileFormOpener = useRef<HTMLButtonElement>(null);

        const closeFileForm = (): void => {
            close(fileBox);
            fileFormOpener.current?.focus();
        };
        const selected = mine ? linesBetween(file, mine) : [];
        const range = rangeOf(selected);
        const kindWord: Record<PatchLineKind, string> = { add: t`added`, context: t`unchanged`, header: "", hunk: "", remove: t`removed` };
        const boxRange = boxLines && rangeOf(linesBetween(file, boxLines));
        const boxLabelOf = (rangeLabel: string): string => t`Comment on ${revealHidden(file.path).text}, lines ${rangeLabel}`;
        const isSelectionInBox = mine !== undefined && boxLines?.anchor === mine.anchor && boxLines.head === mine.head;
        const rangeLabel = range ? describeRange(range, kindWord.remove) : "";
        const full = useDiffDraftFull(threadId);
        const lo = mine ? Math.min(mine.anchor, mine.head) : -1;
        const hi = mine ? Math.max(mine.anchor, mine.head) : -1;

        // The lines are drawn anew in the other view (a window made narrower): the focus goes on to the same line.
        useLayoutEffect(() => {
            if (focusedLine.current !== undefined && document.activeElement === document.body) {
                elements.current.get(focusedLine.current)?.focus({ preventScroll: true });
            }
        }, [isSideBySide]);

        const move = (index: number, extend: boolean) => {
            // Side by side, a selection with its start on the other side is not gone on with: a new one starts at the focused line.
            const anchor = mine === undefined || (isSideBySide && sideOf(file, mine.anchor) !== sideOf(file, index)) ? stop : mine.anchor;

            // The edge of the anchor's hunk, or of the removed lines: the selection, and the focus with it, stay put.
            if (extend && !canExtend(file, anchor, index, isSideBySide)) {
                return;
            }

            setStop(index);
            elements.current.get(index)?.focus();

            if (extend) {
                setSelection({ anchor, file: fileIndex, head: index });
            }
        };

        // The selection is commented when the focus is inside it; once the focus has left it, the focused line is.
        const startComment = (index: number) => {
            const inside = mine !== undefined && index >= lo && index <= hi;

            if (isSelectOnly) {
                if (!inside) {
                    setSelection({ anchor: index, file: fileIndex, head: index });
                }

                return;
            }

            const lines = { anchor: inside ? mine.anchor : index, head: inside ? mine.head : index };

            setSelection({ ...lines, file: fileIndex });
            open(linesBox, lines);
        };

        /** The line on that side of the row a line is in. */
        const besideOf = (index: number, side: SplitSide): number | undefined => {
            const row = rows.find((candidate) => linesOfRow(candidate).includes(index));

            return row?.kind === "pair" ? (row[side] ?? undefined) : undefined;
        };

        const onKeyDown = (event: KeyboardEvent<HTMLElement>, index: number) => {
            const shift = event.shiftKey;
            // A selection goes from line to line as the patch has them, which is not the order on screen where a re-spaced line stands between.
            const selectable = isSideBySide ? order.filter((line) => sideOf(file, line) === sideOf(file, index)) : order.toSorted((a, b) => a - b);
            const reach = shift ? selectable : order;
            let target: number | undefined;

            switch (event.key) {
                case " ": {
                    event.preventDefault();
                    setSelection({ anchor: index, file: fileIndex, head: index });

                    return;
                }
                case "ArrowDown": {
                    target = reach[reach.indexOf(index) + 1];

                    break;
                }
                case "ArrowLeft":
                case "ArrowRight": {
                    if (!isSideBySide || shift) {
                        return;
                    }

                    target = besideOf(index, (event.key === "ArrowRight") === (getComputedStyle(event.currentTarget).direction === "rtl") ? "old" : "new");

                    break;
                }
                case "ArrowUp": {
                    target = reach[reach.indexOf(index) - 1];

                    break;
                }
                case "c":
                case "Enter": {
                    event.preventDefault();
                    startComment(index);

                    return;
                }
                case "End": {
                    target = reach.at(-1);

                    break;
                }
                case "Home": {
                    [target] = reach;

                    break;
                }
                default: {
                    if (event.key === "Escape" && mine) {
                        event.preventDefault();
                        event.stopPropagation();
                        setSelection(undefined);

                        return;
                    }

                    return;
                }
            }

            event.preventDefault();

            if (target !== undefined) {
                move(target, shift);
            }
        };

        const onClick = (event: MouseEvent<HTMLElement>, index: number) => {
            const isExtending =
                mine !== undefined &&
                (event.shiftKey || (isSelectOnly && mine.anchor === mine.head)) &&
                (!isSideBySide || sideOf(file, mine.anchor) === sideOf(file, index)) &&
                canExtend(file, mine.anchor, index, isSideBySide);

            const restore = holdPlace(event.currentTarget);

            // A selected line may bring the one it replaced into view above it: the line that was clicked stays under the pointer.
            flushSync(() => {
                setStop(index);
                // Shift-click extends the selection within its hunk and side; anywhere else it starts a new one.
                setSelection({
                    anchor: isExtending ? mine.anchor : index,
                    file: fileIndex,
                    head: index,
                });
            });
            restore();
        };

        const closeLinesBox = (): void => {
            close(linesBox);
            setSelection(undefined);
            elements.current.get(stop)?.focus();
        };

        const addLineComment = (text: string): boolean => {
            // A full draft keeps the box open with the text in it.
            if (boxRange && !useDiffCommentStore.getState().add(threadId, { messageId, path: file.path, range: boxRange, text })) {
                return false;
            }

            closeLinesBox();

            return true;
        };

        const isSelectedAt = (index: number): boolean => index >= lo && index <= hi;
        const textClass = isSideBySide ? "wrap-anywhere whitespace-pre-wrap" : "whitespace-pre";

        /** Shows a hunk that was folded, and goes on at its first line. */
        const showHunk = (at: number): void => {
            flushSync(() => quiet.show(at));

            const first = file.lines.findIndex((line, index) => index > at && line.selectable);

            setStop(first);
            elements.current.get(first)?.focus();
        };

        const register =
            (index: number) =>
            (element: HTMLDivElement | null): void => {
                if (element) {
                    elements.current.set(index, element);
                } else {
                    elements.current.delete(index);
                }
            };

        const drawFolded = (at: number) => {
            const text = foldedText(file.lines[at]?.text ?? "");

            return (
                <div
                    aria-label={t`${text} Press Enter to show them.`}
                    aria-selected={false}
                    className="bg-muted/40 text-muted-foreground focus-visible:ring-ring flex cursor-pointer items-center gap-x-2 px-3 py-0.5 font-sans whitespace-normal select-none focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset any-pointer-coarse:min-h-11"
                    key={`folded:${String(at)}`}
                    onClick={() => showHunk(at)}
                    onFocus={() => setStop(at)}
                    onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                            event.preventDefault();
                            showHunk(at);
                        } else if (event.key !== "c") {
                            onKeyDown(event, at);
                        }
                    }}
                    ref={register(at)}
                    role="option"
                    tabIndex={at === stop ? 0 : -1}
                >
                    <span>{text}</span>
                    <span className="text-foreground font-medium">{t`Show`}</span>
                </div>
            );
        };

        const drawLine = (index: number, side?: SplitSide) => {
            const line = quiet.lineAt(index);

            if (!line.selectable) {
                return (
                    <div className={cn("px-3", textClass, LINE_CLASS[line.kind])} data-side={side} key={line.id} role="presentation">
                        {line.text}
                    </div>
                );
            }

            const number = line.newNumber ?? line.oldNumber ?? 0;
            const isSelected = isSelectedAt(index);

            return (
                <div
                    aria-label={t`Line ${number}, ${kindWord[line.kind]}: ${line.text}`}
                    aria-selected={isSelected}
                    className={cn(
                        "focus-visible:ring-ring cursor-pointer scroll-mt-6 px-3 focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset",
                        textClass,
                        LINE_CLASS[line.kind],
                        isSelected && "bg-linear-to-r from-primary/10 to-primary/10",
                        isSelected && isSideBySide && "relative",
                        // Over the line between the two sides.
                        commented.has(`${file.path}\u{0}${line.id}`) && "border-l-primary! border-l-2!",
                    )}
                    data-line={line.id}
                    data-line-row={index}
                    data-review-hunk={starts.has(index) ? "" : undefined}
                    data-side={side}
                    key={line.id}
                    onBlur={() => {
                        focusedLine.current = undefined;
                    }}
                    onClick={(event) => onClick(event, index)}
                    onFocus={() => {
                        focusedLine.current = index;
                        setStop(index);
                    }}
                    onKeyDown={(event) => onKeyDown(event, index)}
                    ref={register(index)}
                    role="option"
                    tabIndex={index === stop ? 0 : -1}
                >
                    {isSelected && (
                        <span
                            aria-hidden="true"
                            className={cn(
                                "bg-primary w-1",
                                // In view however far the lines are scrolled sideways; it takes the row's padding, so the text does not move.
                                isSideBySide ? "absolute inset-y-0 start-0" : "sticky start-0 -ms-3 me-2 inline-block h-5 align-top",
                            )}
                        />
                    )}
                    <DiffLineContent changed={changed.get(index)} text={line.text} tokens={tokens.get(line.id)} />
                </div>
            );
        };

        /** An unchanged line on the old side: a click on it is one on the line itself. */
        const drawCopy = (index: number) => {
            const line = quiet.lineAt(index);

            return (
                <div
                    aria-hidden
                    className={cn("cursor-pointer px-3", textClass, isSelectedAt(index) && "bg-linear-to-r from-primary/10 to-primary/10")}
                    data-side="old"
                    onClick={(event) => onClick(event, index)}
                >
                    <DiffLineContent text={line.text} tokens={tokens.get(line.id)} />
                </div>
            );
        };

        return (
            <section
                aria-label={t`Changes to ${revealHidden(file.path).text}`}
                className="surface-flat focus-visible:ring-ring scroll-mt-4 overflow-hidden rounded-xl outline-none focus-visible:ring-2"
                data-diff-file={file.path}
                data-file-key={diffFileKey(messageId, fileIndex)}
                data-review-file=""
                data-review-file-target=""
                tabIndex={-1}
            >
                <div className="border-border/50 flex flex-wrap items-center justify-between gap-x-2 border-b px-3 py-1">
                    <h3 className="min-w-0 truncate font-mono text-xs font-medium">{revealHidden(file.path).text}</h3>
                    <DiffFileNote path={file.path} />
                    {!isSelectOnly && (
                        <Button
                            aria-label={t`Comment on file ${revealHidden(file.path).text}`}
                            onClick={() => open(fileBox)}
                            ref={fileFormOpener}
                            size="xs"
                            type="button"
                            variant="ghost"
                        >
                            <ChatCircleDotsIcon aria-hidden="true" className="size-3.5" />
                            <Trans>Comment on file</Trans>
                        </Button>
                    )}
                </div>
                <BlockUndoRows path={file.path} />
                <WhitespaceNote hidden={quiet.hidden} isAll={quiet.isAll} isShown={quiet.isShown} onToggle={quiet.toggle} />
                <div data-wrap={isSideBySide ? "" : undefined}>
                    {!quiet.isAll && (
                        <div
                            aria-label={t`Lines of ${revealHidden(file.path).text}`}
                            aria-multiselectable="true"
                            className="grid overflow-x-auto font-mono text-xs leading-5"
                            data-copy-side={isSideBySide ? "new" : undefined}
                            onPointerDown={isSideBySide ? takeCopySide : undefined}
                            role="listbox"
                        >
                            <DiffBlocks className="grid" gutter={1.5} lines={file.lines} rowPlaces={quiet.placesOf(rows)} total={file.lines.length}>
                                {drawRows({ as: "div", copy: drawCopy, folded: drawFolded, isSideBySide, line: drawLine, rows })}
                            </DiffBlocks>
                        </div>
                    )}
                </div>
                {mine && range && !isSelectionInBox && (
                    <div className="border-border flex flex-wrap gap-2 border-t p-2">
                        {!isSelectOnly && (
                            <Button onClick={() => startComment(mine.head)} size="sm" type="button" variant="outline">
                                <ChatCircleDotsIcon aria-hidden="true" className="size-4" />
                                {t`Comment on lines ${rangeLabel}`}
                            </Button>
                        )}
                        <AskAboutLines path={file.path} range={range} />
                    </div>
                )}
                {boxRange && (
                    <div className="border-border border-t">
                        <DiffCommentForm
                            box={linesBox}
                            full={full}
                            label={boxLabelOf(describeRange(boxRange, kindWord.remove))}
                            onCancel={closeLinesBox}
                            onSubmit={addLineComment}
                        />
                    </div>
                )}
                {isFileBoxOpen && (
                    <div className="border-border border-t">
                        <DiffCommentForm
                            box={fileBox}
                            full={full}
                            label={t`Comment on the whole file ${revealHidden(file.path).text}`}
                            onCancel={closeFileForm}
                            onSubmit={(text) => {
                                const stored = useDiffCommentStore.getState().add(threadId, { messageId, path: file.path, text });

                                if (stored) {
                                    closeFileForm();
                                }

                                return stored;
                            }}
                        />
                    </div>
                )}
            </section>
        );
    },
);

DiffFileView.displayName = "DiffFileView";

interface PlainFileProps {
    file: PatchFile;
    /** The line a search went to, by position. */
    foundAt: number | undefined;
    isSideBySide: boolean;
    /** The tokens of the patch's lines, by line id. */
    tokens: ReadonlyMap<string, DiffLineTokens>;
    /** How many lines the whole patch has. */
    total: number;
}

const PlainFile = memo(({ file, foundAt, isSideBySide, tokens, total }: PlainFileProps) => {
    const { t } = useLingui();
    const pairs = useMemo(() => pairPatchLines(file.lines), [file]);
    const kept = useMemo(() => new Set(foundAt === undefined ? [] : [foundAt]), [foundAt]);
    const quiet = useQuietDiff({ isSideBySide, kept, lines: file.lines, pairs, path: file.path });

    return (
        <>
            <WhitespaceNote hidden={quiet.hidden} isAll={quiet.isAll} isShown={quiet.isShown} onToggle={quiet.toggle} />
            <DiffBlocks as="span" className="grid" gutter={0.5} lines={file.lines} rowPlaces={quiet.placesOf(quiet.rows)} total={total}>
                {drawRows({
                    as: "span",
                    copy: (index) => {
                        const { id, text } = quiet.lineAt(index);

                        return (
                            <span aria-hidden className="px-1" data-side="old">
                                <DiffLineContent text={text} tokens={tokens.get(id)} />
                                {"\n"}
                            </span>
                        );
                    },
                    folded: (at) => <FoldedHunkRow header={file.lines[at]?.text ?? ""} key={`folded:${String(at)}`} onShow={() => quiet.show(at)} />,
                    isSideBySide,
                    line: (index, side) => {
                        const { id, kind, text } = quiet.lineAt(index);

                        return (
                            <span
                                className={cn(
                                    "px-1",
                                    LINE_CLASS[kind],
                                    kind === "hunk" && "focus-visible:ring-ring scroll-mt-4 outline-none focus-visible:ring-2 focus-visible:ring-inset",
                                )}
                                data-line-row={index}
                                data-side={side}
                                key={id}
                                {...(kind === "hunk" && {
                                    "aria-label": t`Change: ${text}`,
                                    "data-review-hunk": "",
                                    role: "group",
                                    tabIndex: -1,
                                })}
                            >
                                <DiffLineContent changed={quiet.changed.get(index)} text={text} tokens={tokens.get(id)} />
                                {"\n"}
                            </span>
                        );
                    },
                    rows: quiet.rows,
                })}
            </DiffBlocks>
        </>
    );
});

PlainFile.displayName = "PlainFile";

interface PatchProps {
    diffKey: string;
    found: FoundLine | undefined;
    /** What stands over the diff. */
    head: ReactNode;
    isPart: boolean;
    isSideBySide: boolean;
    patch: string;
}

const foundIn = (found: FoundLine | undefined, fileKey: string): number | undefined => (found?.key === fileKey ? (found.at ?? undefined) : undefined);

/** The patch without comments, for someone who only reads it. */
const PlainPatch: FC<PatchProps> = ({ diffKey, found, head, isPart, isSideBySide, patch }) => {
    const { t } = useLingui();
    const keysId = useId();
    const lineTokens = useDiffHighlight(patch);
    const lines = useMemo(() => classifyPatch(patch), [patch]);
    const files = useMemo(() => splitPatchFiles(lines), [lines]);
    const tokens = useMemo(() => new Map(lines.map((line, index) => [line.id, lineTokens[index]])), [lines, lineTokens]);
    const pressed = useRef<Element | null>(null);

    return (
        <div
            onKeyDown={(event) => {
                handleReviewKey(event, {
                    count: files.length,
                    hunksOf: drawnHunksOf(event.currentTarget),
                    isPart,
                    pressed: pressed.current,
                });

                // The key moved on from there.
                if (event.isDefaultPrevented()) {
                    pressed.current = null;
                }
            }}
            onMouseDown={(event) => {
                pressed.current = event.target as Element;
            }}
            role="presentation"
        >
            {!isPart && <ReviewKeysHint id={keysId} />}
            {head}
            <pre
                aria-describedby={isPart ? undefined : keysId}
                aria-label={t`Changed files`}
                className="focus-visible:outline-ring grid overflow-x-auto font-mono text-xs leading-5 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid data-wrap:wrap-anywhere data-wrap:whitespace-pre-wrap"
                data-copy-side={isSideBySide ? "new" : undefined}
                data-testid="host-changes-patch"
                data-wrap={isSideBySide ? "" : undefined}
                onPointerDown={isSideBySide ? takeCopySide : undefined}
                role="group"
                // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- the only way into the diff for a keyboard: to scroll it, and for its keys
                tabIndex={0}
            >
                {files.map((file, index) => (
                    <span
                        aria-label={file.path === undefined ? undefined : t`Changes to ${revealHidden(file.path).text}`}
                        className="focus-visible:outline-ring grid scroll-mt-4 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid"
                        data-diff-file={file.path}
                        data-file-key={diffFileKey(diffKey, index)}
                        data-review-file=""
                        data-review-file-target=""
                        data-review-panel=""
                        key={`${String(index)}:${file.path ?? ""}`}
                        role="group"
                        tabIndex={-1}
                    >
                        <PlainFile
                            file={file}
                            foundAt={foundIn(found, diffFileKey(diffKey, index))}
                            isSideBySide={isSideBySide}
                            tokens={tokens}
                            total={lines.length}
                        />
                    </span>
                ))}
            </pre>
        </div>
    );
};

const CommentableDiff: FC<Omit<PatchProps, "diffKey"> & { isSelectOnly: boolean; messageId: string; threadId: string }> = ({
    found,
    head,
    isPart,
    isSelectOnly,
    isSideBySide,
    messageId,
    patch,
    threadId,
}) => {
    const files = useMemo(() => parsePatchFiles(patch), [patch]);
    const lineTokens = useDiffHighlight(patch);
    const tokens = useMemo(() => new Map(classifyPatch(patch).map((line, index) => [line.id, lineTokens[index]])), [lineTokens, patch]);
    const drafts = useDiffDraft(threadId);
    const [selection, setSelection] = useState<Selection | undefined>();
    const { t } = useLingui();
    const keysId = useId();
    const commented = useMemo(() => {
        const ids = new Set<string>();

        for (const comment of drafts) {
            if (comment.messageId !== messageId || !comment.range) {
                continue;
            }

            for (const id of comment.range.lineIds) {
                ids.add(`${comment.path}\u{0}${id}`);
            }
        }

        return ids;
    }, [drafts, messageId]);

    // A patch with no file header in it has nothing to attach a comment to.
    if (files.length === 0) {
        return <PlainPatch diffKey={messageId} found={found} head={head} isPart={isPart} isSideBySide={isSideBySide} patch={patch} />;
    }

    return (
        <div
            onKeyDown={(event) =>
                handleReviewKey(event, {
                    count: files.length,
                    hunksOf: drawnHunksOf(event.currentTarget),
                    isPart,
                })
            }
            role="presentation"
        >
            <div
                aria-describedby={isPart ? undefined : keysId}
                aria-label={t`Changed files`}
                className="flex flex-col gap-3"
                data-testid="host-changes-patch"
                role="group"
            >
                {!isPart && <ReviewKeysHint id={keysId} />}
                {head}
                {files.map((file, index) => (
                    <DiffFileView
                        commented={commented}
                        file={file}
                        fileIndex={index}
                        foundAt={foundIn(found, diffFileKey(messageId, index))}
                        isSelectOnly={isSelectOnly}
                        isSideBySide={isSideBySide}
                        key={`${String(index)}:${file.path}`}
                        messageId={messageId}
                        selection={selection?.file === index ? selection : undefined}
                        setSelection={setSelection}
                        threadId={threadId}
                        tokens={tokens}
                    />
                ))}
            </div>
        </div>
    );
};

/** With fewer files than this, going through them is as quick as naming one. */
const MIN_FILES_TO_FIND = 10;

/** Goes to a file of a turn that changed many. Its path is the agent's text, so its hidden characters are written out. */
const FindAgentFile: FC<{ onFind: (path: string) => void; patch: string }> = ({ onFind, patch }) => {
    const paths = useMemo(
        () => new Map(splitPatchFiles(classifyPatch(patch)).flatMap(({ path }) => (path === undefined ? [] : [[revealHidden(path).text, path]]))),
        [patch],
    );
    const files = useMemo(
        () =>
            [...paths.keys()].map((path) => {
                return { path };
            }),
        [paths],
    );

    return files.length < MIN_FILES_TO_FIND ? null : <FindFile files={files} isHidden={() => false} onFind={(path) => onFind(paths.get(path) ?? path)} />;
};

/** Brings a file to the top and the focus to it, once whatever asked for it has let go of the focus. */
const goToFile = (root: HTMLElement, path: string): number =>
    requestAnimationFrame(() => {
        const file = root.querySelector<HTMLElement>(`[data-diff-file="${CSS.escape(path)}"]`);

        file?.scrollIntoView({ block: "start" });
        file?.focus({ preventScroll: true });
    });

const HostDiffViewer: FC<HostDiffViewerProps> = ({ comment, diffKey: ownKey = "", focusPath, found, isPart = false, isSelectOnly = false, patch, search }) => {
    const [root, setRoot] = useState<HTMLDivElement | null>(null);
    const isSideBySide = useIsSideBySide(root);
    const line = found ?? search?.found;
    const diffKey = comment?.messageId ?? ownKey;
    const isCommentable = comment !== undefined;
    const searched = useMemo(() => [{ diffKey, patch }], [diffKey, patch]);
    const head = search && (
        <>
            <FindAgentFile onFind={(path) => root !== null && goToFile(root, path)} patch={patch} />
            <AgentDiffSearch container={root} diffs={searched} isCommentable={isCommentable} search={search} />
        </>
    );

    useEffect(() => {
        if (focusPath === undefined || root === null) {
            return undefined;
        }

        // After the dialog has placed the focus, which scrolls to the first control.
        const frame = goToFile(root, focusPath);

        return () => cancelAnimationFrame(frame);
    }, [focusPath, root]);

    return (
        <div ref={setRoot}>
            {/* Not drawn in one column first only to be drawn again. */}
            {isSideBySide !== undefined &&
                (comment ? (
                    <CommentableDiff
                        found={line}
                        head={head}
                        isPart={isPart}
                        isSelectOnly={isSelectOnly}
                        isSideBySide={isSideBySide}
                        messageId={comment.messageId}
                        patch={patch}
                        threadId={comment.threadId}
                    />
                ) : (
                    <PlainPatch diffKey={diffKey} found={line} head={head} isPart={isPart} isSideBySide={isSideBySide} patch={patch} />
                ))}
        </div>
    );
};

export default HostDiffViewer;
