"use client";

import { useLingui } from "@lingui/react/macro";
import type { DiffSide } from "@neore/backend/source-control/types";
import type { NumberedDiffLine, RangeRefusal } from "@neore/client-runtime";
import { commentRange, stepCommentRange } from "@neore/client-runtime";
import type { FocusEvent, KeyboardEvent, MouseEvent, PointerEvent } from "react";
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

/** The lines a comment on several covers, said over its text; nothing for a comment on one line, which stands under it. */
export const CommentLines = ({ line, side, startLine }: { line: number | null; side: DiffSide; startLine: number | null }) => {
    const { t } = useLingui();

    if (line === null || startLine === null) {
        return null;
    }

    return (
        <p className="text-muted-foreground font-mono text-xs">
            {side === "old" ? t`Old file, lines ${startLine} to ${line}` : t`New file, lines ${startLine} to ${line}`}
        </p>
    );
};

/** Names the comment on one line or on several: its button, and its box. */
export const useCommentLabel = () => {
    const { t } = useLingui();

    return ({ line, startLine }: { line: number; startLine: number | null }): string =>
        startLine === null ? t`Comment on line ${line}` : t`Comment on lines ${startLine} to ${line}`;
};

/** Lines being chosen for a comment, by their positions in the patch: `anchor` stays, `head` moves. */
interface Choice {
    anchor: number;
    by: "keys" | "pointer";
    head: number;
    /** The patch the positions are of: with another one the choice is over. */
    lines: ReadonlyArray<NumberedDiffLine>;
}

/** Why a choice went no further, and the row it is said under. */
interface Refusal {
    index: number;
    lines: ReadonlyArray<NumberedDiffLine>;
    reason: RangeRefusal;
}

const buttonIndex = (target: EventTarget): number | undefined => {
    const index = (target as Element).closest<HTMLElement>("[data-comment-line]")?.dataset.commentLine;

    return index === undefined ? undefined : Number(index);
};

/** The line under the pointer; side by side, an unchanged one also stands on the old side, as a copy. */
const rowIndex = (target: EventTarget): number | undefined => {
    const row = (target as Element).closest<HTMLElement>("[data-line-row], [data-line-copy]")?.dataset;
    const index = row?.lineRow ?? row?.lineCopy;

    return index === undefined ? undefined : Number(index);
};

/**
 * Choosing the lines of a comment with the comment buttons of a diff. A press alone is a comment on that line. For several lines: a drag from a
 * button with a mouse or pen (a finger scrolls), Shift with the arrow keys on a button and then Enter, or, once a box is open, Shift with a press
 * on another button, or "picking", where the next press does the same without Shift.
 *
 * The handlers go on the diff's own element, so no row is drawn again for having them.
 */
export const useCommentRange = ({
    canRange,
    lines,
    onOpen,
    openAnchor,
    openToken,
}: {
    /** Whether the diff takes a new comment now, and the host one on several lines. */
    canRange: boolean;
    lines: ReadonlyArray<NumberedDiffLine>;
    /** Opens the box on the lines between two positions that make a range. */
    onOpen: (anchor: number, head: number) => void;
    /** Where the open box was started from, `undefined` while none is open on this diff. */
    openAnchor: number | undefined;
    /** Names the open box: picking is over once another one replaces it. */
    openToken: number | undefined;
}) => {
    const { t } = useLingui();
    const [choice, setChoice] = useState<Choice | null>(null);
    const [refusal, setRefusal] = useState<Refusal | null>(null);
    const [pickingFor, setPickingFor] = useState<number | null>(null);
    // The button a mouse went down on: a drag starts once the pointer is on another line.
    const pressed = useRef<number | null>(null);
    const chosen = canRange && choice?.lines === lines ? choice : null;
    const isPicking = canRange && openToken !== undefined && pickingFor === openToken;
    const refused = refusal?.lines === lines ? refusal : null;
    const isDragging = chosen?.by === "pointer";

    const open = (anchor: number, head: number) => {
        setChoice(null);
        setPickingFor(null);
        onOpen(anchor, head);
    };

    useEffect(() => {
        if (!isDragging) {
            return undefined;
        }

        const controller = new AbortController();
        const { signal } = controller;
        const cancel = () => {
            pressed.current = null;
            setChoice(null);
            setRefusal(null);
        };

        globalThis.addEventListener(
            "pointerup",
            () => {
                pressed.current = null;

                // Back on the line it began on is a press on that line, which the button itself reports.
                if (chosen.head === chosen.anchor && refused === null) {
                    setChoice(null);
                } else {
                    open(chosen.anchor, chosen.head);
                }
            },
            { signal },
        );
        globalThis.addEventListener("pointercancel", cancel, { signal });
        globalThis.addEventListener(
            "keydown",
            (event) => {
                if (event.key !== "Escape") {
                    return;
                }

                event.preventDefault();
                cancel();
            },
            { signal },
        );

        return () => controller.abort();
    });

    const press = (index: number, isShift: boolean) => {
        setRefusal(null);

        if (chosen !== null && chosen.head === index) {
            open(chosen.anchor, index);

            return;
        }

        if (canRange && openAnchor !== undefined && (isShift || isPicking)) {
            const range = commentRange(lines, openAnchor, index);

            if (typeof range === "string") {
                setRefusal({ index, lines, reason: range });
            } else {
                open(openAnchor, index);
            }

            return;
        }

        open(index, index);
    };

    const step = (event: KeyboardEvent<HTMLElement>, index: number) => {
        const from = chosen ?? { anchor: index, head: index };
        const next = stepCommentRange(lines, from.anchor, from.head, event.key === "ArrowDown" ? 1 : -1);

        event.preventDefault();

        if (typeof next === "string") {
            setRefusal({ index: from.head, lines, reason: next });

            return;
        }

        const diff = event.currentTarget;

        setRefusal(null);
        // Before the focus moves: the line can be one that is only drawn because it is chosen, and focus on any button but the end of the choice
        // drops it.
        flushSync(() => setChoice({ anchor: from.anchor, by: "keys", head: next, lines }));
        diff.querySelector<HTMLElement>(`[data-comment-line="${CSS.escape(String(next))}"]`)?.focus();
    };

    const reasons: Record<RangeRefusal, string> = {
        hunk: t`A comment covers lines of one block of the diff, and cannot reach over what lies between two.`,
        side: t`These lines cannot share a comment: a removed line can only be followed by removed lines, an added line only by added or unchanged ones.`,
    };
    const range = chosen === null ? null : commentRange(lines, chosen.anchor, chosen.head);

    return {
        /** The lines being chosen now, `null` while none are. */
        choosing: range === null || typeof range === "string" ? null : range,
        /** The row whose button ends the choice made with the keys. */
        end: chosen?.by === "keys" ? chosen.head : undefined,
        handlers: {
            onBlur: (event: FocusEvent<HTMLElement>) => {
                if (chosen?.by === "keys" && event.relatedTarget !== null && !event.currentTarget.contains(event.relatedTarget)) {
                    setChoice(null);
                }
            },
            onClick: (event: MouseEvent<HTMLElement>) => {
                const index = buttonIndex(event.target);

                if (index !== undefined) {
                    press(index, event.shiftKey);
                }
            },
            onFocus: (event: FocusEvent<HTMLElement>) => {
                if (chosen?.by === "keys" && buttonIndex(event.target) !== chosen.head) {
                    setChoice(null);
                }
            },
            onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
                const index = buttonIndex(event.target);

                if (event.key === "Escape" && chosen !== null) {
                    event.preventDefault();
                    setChoice(null);
                    setRefusal(null);
                } else if (
                    canRange &&
                    index !== undefined &&
                    event.shiftKey &&
                    !event.altKey &&
                    !event.ctrlKey &&
                    !event.metaKey &&
                    (event.key === "ArrowDown" || event.key === "ArrowUp")
                ) {
                    step(event, index);
                }
            },
            onPointerDown: (event: PointerEvent<HTMLElement>) => {
                pressed.current = canRange && event.button === 0 && event.pointerType !== "touch" ? (buttonIndex(event.target) ?? null) : null;
            },
            onPointerOver: (event: PointerEvent<HTMLElement>) => {
                const anchor = pressed.current;

                if (anchor === null) {
                    return;
                }

                // Let go outside the window: there was no "pointerup" to end it.
                if (event.buttons % 2 === 0) {
                    pressed.current = null;
                    setChoice(null);

                    return;
                }

                const index = rowIndex(event.target);

                // "No newline at end of file" stands in a block and is no line of the file.
                if (index === undefined || lines[index]?.kind === "meta" || (index === anchor && chosen === null)) {
                    return;
                }

                const reached = commentRange(lines, anchor, index);

                if (typeof reached === "string") {
                    const head = chosen?.head ?? anchor;

                    // The choice stays where it was; the reason is said once the button is let go, as a row more would move the lines under the pointer.
                    setRefusal({ index: Math.max(anchor, head), lines, reason: reached });
                    setChoice({ anchor, by: "pointer", head, lines });
                } else {
                    setRefusal(null);
                    setChoice({ anchor, by: "pointer", head: index, lines });
                }
            },
        },
        isDragging,
        isPicking,
        /** Why the choice stops where it does, once it is no longer moving. */
        refusal: refused === null || isDragging ? null : reasons[refused.reason],
        refusedAt: refused === null || isDragging ? undefined : refused.index,
        togglePicking: () => {
            setRefusal(null);
            setPickingFor(isPicking || openToken === undefined ? null : openToken);
        },
    };
};
