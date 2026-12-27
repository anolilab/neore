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
import type { DiffFile, DiffFileLine, DiffPair, PatchLine, PatchLineKind, TextRange } from "@neore/client-runtime";
import { changedWordsOfLines, classifyPatch, describeRange, pairPatchLines, parsePatchFiles, rangeOf, sameHunk, splitPatchFiles } from "@neore/client-runtime";
import { Button } from "@neore/ui/components/button";
import DiffBlocks from "@neore/ui/components/diff-blocks";
import DiffLineContent from "@neore/ui/components/diff-line-content";
import useDiffHighlight from "@neore/ui/hooks/use-diff-highlight";
import cn from "@neore/ui/utils/cn";
import type { DiffLineTokens } from "@neore/ui/utils/diff-highlight";
import { ChatCircleDotsIcon } from "@phosphor-icons/react";
import type { FC, KeyboardEvent, MouseEvent } from "react";
import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";

import DiffCommentForm from "@/features/chat/host/diff-comment-form";
import { useDiffCommentStore, useDiffDraft, useDiffDraftFull } from "@/features/chat/host/diff-comments-store";
import { boxKey, useUnfinishedCommentsStore } from "@/features/chat/host/unfinished-comments-store";
import type { SplitSide } from "@/features/develop/components/split-rows";
import { splitRows, takeCopySide } from "@/features/develop/components/split-rows";
import { useIsSideBySide } from "@/features/develop/lib/use-is-side-by-side";
import { handleReviewKey } from "@/features/keyboard/lib/review-keys";

import DiffFileNote from "./diff-file-note";
import ReviewKeysHint from "./review-keys-hint";
import SideBySideToggle from "./side-by-side-toggle";

const LINE_CLASS: Record<PatchLineKind, string | undefined> = {
    add: "bg-emerald-500/10",
    context: undefined,
    header: "text-muted-foreground font-medium",
    hunk: "text-muted-foreground",
    remove: "bg-red-500/10",
};

interface Selection {
    anchor: number;
    file: number;
    head: number;
}

interface HostDiffViewerProps {
    /** Where comments go; without it the patch is shown read-only. */
    comment?: { messageId: string; threadId: string };
    /** The file to bring to the top first, when the diff was opened for one. */
    focusPath?: string;
    /** One of several diffs in a row, whose surroundings explain the keys and lead on from its ends (`handleReviewPartKey`). */
    isPart?: boolean;
    patch: string;
}

/** The selectable lines between two positions of a file's lines, in order, and only those under the anchor's hunk. */
const linesBetween = (file: DiffFile, selection: Pick<Selection, "anchor" | "head">): DiffFileLine[] =>
    file.lines
        .slice(Math.min(selection.anchor, selection.head), Math.max(selection.anchor, selection.head) + 1)
        .filter((line) => line.selectable && line.hunk === file.lines[selection.anchor]?.hunk);

/** The side a line is selected on: an unchanged one is on the new side. */
const sideOf = (file: DiffFile, index: number): SplitSide => (file.lines[index]?.kind === "remove" ? "old" : "new");

/** The selectable lines in the order they are read, by position: side by side, a removed line is followed by the one beside it. */
const readingOrder = (file: DiffFile, pairs: ReadonlyArray<DiffPair> | undefined): number[] => {
    const order =
        pairs === undefined
            ? file.lines.map((_, index) => index)
            : pairs.flatMap((pair) => {
                  if ("full" in pair) {
                      return [pair.full];
                  }

                  return pair.old === pair.new ? [pair.new] : [pair.old, pair.new];
              });

    return order.filter((index): index is number => index !== null && file.lines[index]?.selectable === true);
};

/** Whether a selection can go from one line to another. On the old side of a diff side by side, only over removed lines. */
const canExtend = (file: DiffFile, anchor: number, index: number, isSideBySide: boolean): boolean =>
    sameHunk(file, anchor, index) &&
    (!isSideBySide || sideOf(file, index) === "new" || linesBetween(file, { anchor, head: index }).every((line) => line.kind === "remove"));

/** The first line under a hunk header: where the review keys go for that change, since the header itself is no option of the list. */
const isHunkStart = (file: DiffFile, index: number): boolean => file.lines[index]?.selectable === true && file.lines[index - 1]?.kind === "hunk";

interface DiffFileViewProps {
    commented: ReadonlySet<string>;
    file: DiffFile;
    fileIndex: number;
    isSideBySide: boolean;
    messageId: string;
    /** The selection, when it is in this file; every other file gets `undefined`, so selecting lines draws only this file again. */
    selection: Selection | undefined;
    setSelection: (next: Selection | undefined) => void;
    threadId: string;
    /** The tokens of the patch's lines, by line id. */
    tokens: ReadonlyMap<string, DiffLineTokens>;
}

const DiffFileView = memo(({ commented, file, fileIndex, isSideBySide, messageId, selection, setSelection, threadId, tokens }: DiffFileViewProps) => {
    const { t } = useLingui();
    const mine = selection?.file === fileIndex ? selection : undefined;
    const allPairs = useMemo(() => pairPatchLines(file.lines), [file]);
    const pairs = isSideBySide ? allPairs : undefined;
    const changed = useMemo(() => changedWordsOfLines(file.lines, allPairs), [allPairs, file]);
    const order = useMemo(() => readingOrder(file, pairs), [file, pairs]);
    const [stop, setStop] = useState(() => order[0] ?? 0);
    const elements = useRef(new Map<number, HTMLDivElement>());
    const focusedLine = useRef<number | undefined>(undefined);
    // Named by its place as well: a patch can hold the same file twice.
    const linesBox = boxKey(threadId, messageId, `lines-${String(fileIndex)}`, file.path);
    const fileBox = boxKey(threadId, messageId, `file-${String(fileIndex)}`, file.path);
    const boxLines = useUnfinishedCommentsStore((state) => state.boxes[linesBox]?.lines);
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
    const boxLabelOf = (rangeLabel: string): string => t`Comment on ${file.path}, lines ${rangeLabel}`;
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

        const lines = { anchor: inside ? mine.anchor : index, head: inside ? mine.head : index };

        setSelection({ ...lines, file: fileIndex });
        open(linesBox, lines);
    };

    /** The line on that side of the row a line is in. */
    const besideOf = (index: number, side: SplitSide): number | undefined => {
        const pair = pairs?.find((row) => !("full" in row) && (row.old === index || row.new === index));

        return pair === undefined || "full" in pair ? undefined : (pair[side] ?? undefined);
    };

    const onKeyDown = (event: KeyboardEvent<HTMLElement>, index: number) => {
        const shift = event.shiftKey;
        const reach = shift && isSideBySide ? order.filter((line) => sideOf(file, line) === sideOf(file, index)) : order;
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
            event.shiftKey &&
            mine !== undefined &&
            (!isSideBySide || sideOf(file, mine.anchor) === sideOf(file, index)) &&
            canExtend(file, mine.anchor, index, isSideBySide);

        setStop(index);
        // Shift-click extends the selection within its hunk and side; anywhere else it starts a new one.
        setSelection({
            anchor: isExtending ? mine.anchor : index,
            file: fileIndex,
            head: index,
        });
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

    const drawLine = (index: number, side?: SplitSide) => {
        const line = file.lines[index] as DiffFileLine;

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
                data-review-hunk={isHunkStart(file, index) ? "" : undefined}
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
                ref={(element) => {
                    if (element) {
                        elements.current.set(index, element);
                    } else {
                        elements.current.delete(index);
                    }
                }}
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
        const line = file.lines[index] as DiffFileLine;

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
            aria-label={t`Changes to ${file.path}`}
            className="surface-flat focus-visible:ring-ring scroll-mt-4 overflow-hidden rounded-xl outline-none focus-visible:ring-2"
            data-diff-file={file.path}
            data-review-file=""
            data-review-file-target=""
            tabIndex={-1}
        >
            <div className="border-border/50 flex flex-wrap items-center justify-between gap-x-2 border-b px-3 py-1">
                <h3 className="min-w-0 truncate font-mono text-xs font-medium">{file.path}</h3>
                <DiffFileNote path={file.path} />
                <Button aria-label={t`Comment on file ${file.path}`} onClick={() => open(fileBox)} ref={fileFormOpener} size="xs" type="button" variant="ghost">
                    <ChatCircleDotsIcon aria-hidden="true" className="size-3.5" />
                    <Trans>Comment on file</Trans>
                </Button>
            </div>
            <div data-wrap={isSideBySide ? "" : undefined}>
                <div
                    aria-label={t`Lines of ${file.path}`}
                    aria-multiselectable="true"
                    className="grid overflow-x-auto font-mono text-xs leading-5"
                    data-copy-side={isSideBySide ? "new" : undefined}
                    onPointerDown={isSideBySide ? takeCopySide : undefined}
                    role="listbox"
                >
                    <DiffBlocks className="grid" gutter={1.5} lines={file.lines} total={file.lines.length}>
                        {pairs === undefined ? file.lines.map((_, index) => drawLine(index)) : splitRows({ as: "div", copy: drawCopy, pairs, row: drawLine })}
                    </DiffBlocks>
                </div>
            </div>
            {mine && range && !isSelectionInBox && (
                <div className="border-border border-t p-2">
                    <Button onClick={() => startComment(mine.head)} size="sm" type="button" variant="outline">
                        <ChatCircleDotsIcon aria-hidden="true" className="size-4" />
                        {t`Comment on lines ${rangeLabel}`}
                    </Button>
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
                        label={t`Comment on the whole file ${file.path}`}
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
});

DiffFileView.displayName = "DiffFileView";

/** The patch without comments, for someone who only reads it. */
const PlainPatch: FC<{ isPart: boolean; isSideBySide: boolean; patch: string }> = ({ isPart, isSideBySide, patch }) => {
    const { t } = useLingui();
    const keysId = useId();
    const lineTokens = useDiffHighlight(patch);
    const lines = useMemo(() => classifyPatch(patch), [patch]);
    const files = useMemo(
        () =>
            splitPatchFiles(lines).map((file) => {
                const pairs = pairPatchLines(file.lines);

                return { ...file, changed: changedWordsOfLines(file.lines, pairs), pairs };
            }),
        [lines],
    );
    const tokens = useMemo(() => new Map(lines.map((line, index) => [line.id, lineTokens[index]])), [lines, lineTokens]);
    const pressed = useRef<Element | null>(null);

    const drawLine = ({ id, kind, text }: PatchLine, changed: ReadonlyArray<TextRange> | undefined, side?: SplitSide) => (
        <span
            className={cn(
                "px-1",
                LINE_CLASS[kind],
                kind === "hunk" && "focus-visible:ring-ring scroll-mt-4 outline-none focus-visible:ring-2 focus-visible:ring-inset",
            )}
            data-side={side}
            key={id}
            {...(kind === "hunk" && {
                "aria-label": t`Change: ${text}`,
                "data-review-hunk": "",
                role: "group",
                tabIndex: -1,
            })}
        >
            <DiffLineContent changed={changed} text={text} tokens={tokens.get(id)} />
            {"\n"}
        </span>
    );
    const splitLines = ({ changed, lines: own, pairs }: (typeof files)[number]) =>
        splitRows({
            as: "span",
            copy: (index) => {
                const { id, text } = own[index] as PatchLine;

                return (
                    <span aria-hidden className="px-1" data-side="old">
                        <DiffLineContent text={text} tokens={tokens.get(id)} />
                        {"\n"}
                    </span>
                );
            },
            pairs,
            row: (index, side) => drawLine(own[index] as PatchLine, changed.get(index), side),
        });

    return (
        <div
            onKeyDown={(event) => {
                handleReviewKey(event, {
                    count: files.length,
                    hunksOf: (index) => files[index]?.lines.filter((line) => line.kind === "hunk").length ?? 0,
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
            {!isPart && <SideBySideToggle />}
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
                        aria-label={file.path === undefined ? undefined : t`Changes to ${file.path}`}
                        className="focus-visible:outline-ring grid scroll-mt-4 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid"
                        data-diff-file={file.path}
                        data-review-file=""
                        data-review-file-target=""
                        data-review-panel=""
                        key={`${String(index)}:${file.path ?? ""}`}
                        role="group"
                        tabIndex={-1}
                    >
                        <DiffBlocks as="span" className="grid" gutter={0.5} lines={file.lines} total={lines.length}>
                            {isSideBySide ? splitLines(file) : file.lines.map((line, place) => drawLine(line, file.changed.get(place)))}
                        </DiffBlocks>
                    </span>
                ))}
            </pre>
        </div>
    );
};

const CommentableDiff: FC<{ isPart: boolean; isSideBySide: boolean; messageId: string; patch: string; threadId: string }> = ({
    isPart,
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
        return <PlainPatch isPart={isPart} isSideBySide={isSideBySide} patch={patch} />;
    }

    return (
        <div
            onKeyDown={(event) =>
                handleReviewKey(event, {
                    count: files.length,
                    hunksOf: (index) => files[index]?.lines.filter((_, line) => isHunkStart(files[index] as DiffFile, line)).length ?? 0,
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
                {!isPart && <SideBySideToggle />}
                {files.map((file, index) => (
                    <DiffFileView
                        commented={commented}
                        file={file}
                        fileIndex={index}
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

const HostDiffViewer: FC<HostDiffViewerProps> = ({ comment, focusPath, isPart = false, patch }) => {
    const [root, setRoot] = useState<HTMLDivElement | null>(null);
    const isSideBySide = useIsSideBySide(root);

    useEffect(() => {
        if (focusPath === undefined || root === null) {
            return undefined;
        }

        // After the dialog has placed the focus, which scrolls to the first control.
        const frame = requestAnimationFrame(() => {
            const file = root.querySelector<HTMLElement>(`[data-diff-file="${CSS.escape(focusPath)}"]`);

            file?.scrollIntoView({ block: "start" });
            file?.focus({ preventScroll: true });
        });

        return () => cancelAnimationFrame(frame);
    }, [focusPath, root]);

    return (
        <div ref={setRoot}>
            {/* Not drawn in one column first only to be drawn again. */}
            {isSideBySide !== undefined &&
                (comment ? (
                    <CommentableDiff isPart={isPart} isSideBySide={isSideBySide} messageId={comment.messageId} patch={patch} threadId={comment.threadId} />
                ) : (
                    <PlainPatch isPart={isPart} isSideBySide={isSideBySide} patch={patch} />
                ))}
        </div>
    );
};

export default HostDiffViewer;
