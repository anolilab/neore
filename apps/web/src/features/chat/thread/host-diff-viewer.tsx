"use client";

/**
 * A host turn's frozen patch as text, one list of lines per file, where lines can be selected and commented on
 * (acp-agent-host.md §4.9). The patch is the agent's text, so every line is plain text, never Markdown. Each file's
 * lines are a multi-select list with a roving tab stop: Arrow keys move, Shift with an arrow extends the selection,
 * Space selects the line, Enter (or the button) opens the comment box, Escape clears. A selection stays in one file
 * and in one hunk: the comment quotes a single hunk header, so extending past the hunk's edge does nothing.
 * The review keys (`review-keys.ts`) move between changes and files.
 */

import { Trans, useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import DiffBlocks from "@neore/ui/components/diff-blocks";
import DiffLineContent from "@neore/ui/components/diff-line-content";
import useDiffHighlight from "@neore/ui/hooks/use-diff-highlight";
import cn from "@neore/ui/utils/cn";
import type { DiffLineTokens } from "@neore/ui/utils/diff-highlight";
import { MessageSquarePlusIcon } from "lucide-react";
import type { FC, KeyboardEvent, MouseEvent } from "react";
import { memo, useEffect, useId, useMemo, useRef, useState } from "react";

import DiffCommentForm from "@/features/chat/host/diff-comment-form";
import type { DiffFile, DiffLine } from "@/features/chat/host/diff-comments";
import { describeRange, parsePatchFiles, rangeOf, sameHunk } from "@/features/chat/host/diff-comments";
import { useDiffCommentStore, useDiffDraft, useDiffDraftFull } from "@/features/chat/host/diff-comments-store";
import { boxKey, useUnfinishedCommentsStore } from "@/features/chat/host/unfinished-comments-store";
import { handleReviewKey } from "@/features/keyboard/lib/review-keys";

import DiffFileNote from "./diff-file-note";
import type { PatchLineKind } from "./host-changes-lines";
import { classifyPatch, splitPatchFiles } from "./host-changes-lines";
import ReviewKeysHint from "./review-keys-hint";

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
const linesBetween = (file: DiffFile, selection: Pick<Selection, "anchor" | "head">): DiffLine[] =>
    file.lines
        .slice(Math.min(selection.anchor, selection.head), Math.max(selection.anchor, selection.head) + 1)
        .filter((line) => line.selectable && line.hunk === file.lines[selection.anchor]?.hunk);

const selectableAt = (file: DiffFile, from: number, step: 1 | -1): number | undefined => {
    for (let index = from; index >= 0 && index < file.lines.length; index += step) {
        if (file.lines[index]?.selectable) {
            return index;
        }
    }

    return undefined;
};

/** The first line under a hunk header: where the review keys go for that change, since the header itself is no option of the list. */
const isHunkStart = (file: DiffFile, index: number): boolean => file.lines[index]?.selectable === true && file.lines[index - 1]?.kind === "hunk";

interface DiffFileViewProps {
    commented: ReadonlySet<string>;
    file: DiffFile;
    fileIndex: number;
    messageId: string;
    /** The selection, when it is in this file; every other file gets `undefined`, so selecting lines draws only this file again. */
    selection: Selection | undefined;
    setSelection: (next: Selection | undefined) => void;
    threadId: string;
    /** The tokens of the patch's lines, by line id. */
    tokens: ReadonlyMap<string, DiffLineTokens>;
}

const DiffFileView = memo(({ commented, file, fileIndex, messageId, selection, setSelection, threadId, tokens }: DiffFileViewProps) => {
    const { t } = useLingui();
    const mine = selection?.file === fileIndex ? selection : undefined;
    const [stop, setStop] = useState(() => selectableAt(file, 0, 1) ?? 0);
    const elements = useRef(new Map<number, HTMLLIElement>());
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

    const move = (index: number, extend: boolean) => {
        const anchor = mine?.anchor ?? stop;

        // The edge of the anchor's hunk: the selection, and the focus with it, stay put.
        if (extend && !sameHunk(file, anchor, index)) {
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

    const onKeyDown = (event: KeyboardEvent<HTMLLIElement>, index: number) => {
        const shift = event.shiftKey;
        let target: number | undefined;

        switch (event.key) {
            case " ": {
                event.preventDefault();
                setSelection({ anchor: index, file: fileIndex, head: index });

                return;
            }
            case "ArrowDown": {
                target = selectableAt(file, index + 1, 1);

                break;
            }
            case "ArrowUp": {
                target = selectableAt(file, index - 1, -1);

                break;
            }
            case "c":
            case "Enter": {
                event.preventDefault();
                startComment(index);

                return;
            }
            case "End": {
                target = selectableAt(file, file.lines.length - 1, -1);

                break;
            }
            case "Home": {
                target = selectableAt(file, 0, 1);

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

    const onClick = (event: MouseEvent<HTMLLIElement>, index: number) => {
        setStop(index);
        // Shift-click extends the selection within its hunk; in another hunk it starts a new one.
        setSelection({
            anchor: event.shiftKey && mine && sameHunk(file, mine.anchor, index) ? mine.anchor : index,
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
                    <MessageSquarePlusIcon aria-hidden="true" className="size-3.5" />
                    <Trans>Comment on file</Trans>
                </Button>
            </div>
            <ul aria-label={t`Lines of ${file.path}`} aria-multiselectable="true" className="grid overflow-x-auto font-mono text-xs leading-5" role="listbox">
                <DiffBlocks className="grid" gutter={1.5} lines={file.lines}>
                    {file.lines.map((line, index) => {
                        if (!line.selectable) {
                            return (
                                <li className={cn("px-3 whitespace-pre", LINE_CLASS[line.kind])} key={line.id} role="presentation">
                                    {line.text}
                                </li>
                            );
                        }

                        const number = line.newNumber ?? line.oldNumber ?? 0;
                        const isSelected = index >= lo && index <= hi;

                        return (
                            <li
                                aria-label={t`Line ${number}, ${kindWord[line.kind]}: ${line.text}`}
                                aria-selected={isSelected}
                                className={cn(
                                    "focus-visible:ring-ring cursor-pointer scroll-mt-6 px-3 whitespace-pre focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset",
                                    LINE_CLASS[line.kind],
                                    isSelected && "bg-linear-to-r from-primary/10 to-primary/10",
                                    commented.has(`${file.path}\u{0}${line.id}`) && "border-l-primary border-l-2",
                                )}
                                data-line={line.id}
                                data-review-hunk={isHunkStart(file, index) ? "" : undefined}
                                key={line.id}
                                onClick={(event) => onClick(event, index)}
                                onFocus={() => setStop(index)}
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
                                {/* In view however far the lines are scrolled sideways; it takes the row's padding, so the text does not move. */}
                                {isSelected && <span aria-hidden="true" className="bg-primary sticky start-0 -ms-3 me-2 inline-block h-5 w-1 align-top" />}
                                <DiffLineContent text={line.text} tokens={tokens.get(line.id)} />
                            </li>
                        );
                    })}
                </DiffBlocks>
            </ul>
            {mine && range && !isSelectionInBox && (
                <div className="border-border border-t p-2">
                    <Button onClick={() => startComment(mine.head)} size="sm" type="button" variant="outline">
                        <MessageSquarePlusIcon aria-hidden="true" className="size-4" />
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
const PlainPatch: FC<{ isPart: boolean; patch: string }> = ({ isPart, patch }) => {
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
            <pre
                aria-describedby={isPart ? undefined : keysId}
                aria-label={t`Changed files`}
                className="focus-visible:outline-ring grid overflow-x-auto font-mono text-xs leading-5 outline-none focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-solid"
                data-testid="host-changes-patch"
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
                            {file.lines.map(({ id, kind, text }) => (
                                <span
                                    className={cn(
                                        "px-1",
                                        LINE_CLASS[kind],
                                        kind === "hunk" && "focus-visible:ring-ring scroll-mt-4 outline-none focus-visible:ring-2 focus-visible:ring-inset",
                                    )}
                                    key={id}
                                    {...(kind === "hunk" && {
                                        "aria-label": t`Change: ${text}`,
                                        "data-review-hunk": "",
                                        role: "group",
                                        tabIndex: -1,
                                    })}
                                >
                                    <DiffLineContent text={text} tokens={tokens.get(id)} />
                                    {"\n"}
                                </span>
                            ))}
                        </DiffBlocks>
                    </span>
                ))}
            </pre>
        </div>
    );
};

const CommentableDiff: FC<{ isPart: boolean; messageId: string; patch: string; threadId: string }> = ({ isPart, messageId, patch, threadId }) => {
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
        return <PlainPatch isPart={isPart} patch={patch} />;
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
                {files.map((file, index) => (
                    <DiffFileView
                        commented={commented}
                        file={file}
                        fileIndex={index}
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
    const root = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (focusPath === undefined) {
            return undefined;
        }

        // After the dialog has placed the focus, which scrolls to the first control.
        const frame = requestAnimationFrame(() => {
            const file = root.current?.querySelector<HTMLElement>(`[data-diff-file="${CSS.escape(focusPath)}"]`);

            file?.scrollIntoView({ block: "start" });
            file?.focus({ preventScroll: true });
        });

        return () => cancelAnimationFrame(frame);
    }, [focusPath]);

    return (
        <div ref={root}>
            {comment ? (
                <CommentableDiff isPart={isPart} messageId={comment.messageId} patch={patch} threadId={comment.threadId} />
            ) : (
                <PlainPatch isPart={isPart} patch={patch} />
            )}
        </div>
    );
};

export default HostDiffViewer;
