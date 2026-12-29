"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import cn from "@neore/ui/utils/cn";
import type { ComponentProps, FC, ReactNode } from "react";
import { createContext, use, useCallback, useId, useLayoutEffect, useRef, useState } from "react";

type ReportCut = (noteId: string, isCut: boolean) => void;

const CutBoxesContext = createContext<ReportCut | undefined>(undefined);

const SCROLLS = /auto|scroll/u;
const LAST_NEWLINE = /\n$/u;

/** Whether all of `element` is on screen. An element that is not drawn has no height, and says nothing about its text: no. */
const fits = (element: Element): boolean =>
    // Heights are rounded, so one pixel over is not a hidden line.
    element.clientHeight > 0 && element.scrollHeight - element.clientHeight <= 1 && element.scrollWidth - element.clientWidth <= 1;

/** Whether `element` keeps part of its text behind a scroll bar of its own: a code block with a long line, a wide table. */
const isCutInside = (element: Element): boolean => {
    if (element.scrollHeight - element.clientHeight <= 1 && element.scrollWidth - element.clientWidth <= 1) {
        return false;
    }

    const { overflowX, overflowY } = getComputedStyle(element);

    return SCROLLS.test(`${overflowX} ${overflowY}`);
};

const showsAll = (box: Element): boolean => fits(box) && [...box.querySelectorAll("*")].every((element) => !isCutInside(element));

const countLines = (text: string): number => text.replace(LAST_NEWLINE, "").split("\n").length;

/** The boxes of one card that do not show all of their text: `noteIds` belongs in the Allow button's description, `report` goes to {@link CutBoxes}. */
export const useCutBoxes = (): { noteIds: string[]; report: ReportCut } => {
    const [noteIds, setNoteIds] = useState<string[]>([]);
    const report = useCallback<ReportCut>((noteId, isCut) => {
        setNoteIds((ids) => {
            if (ids.includes(noteId) === isCut) {
                return ids;
            }

            return isCut ? [...ids, noteId] : ids.filter((id) => id !== noteId);
        });
    }, []);

    return { noteIds, report };
};

/** Goes around a card's content, so each {@link RequestBox} in it is told to the card's Allow button. */
export const CutBoxes: FC<{ children: ReactNode; report: ReportCut }> = ({ children, report }) => <CutBoxesContext value={report}>{children}</CutBoxesContext>;

/** What describes an Allow button: the ids of the lines it stands for, or nothing. */
export const describedBy = (...ids: (string | false)[]): string | undefined => ids.filter(Boolean).join(" ") || undefined;

interface RequestBoxProps extends ComponentProps<"div"> {
    /** The text as it is drawn, to say how many lines it has. Absent for text that is drawn in another form (Markdown). */
    text?: string;
}

/**
 * The scrolling box a card shows an agent's text in (a command, arguments, a plan). Some systems draw no scroll bar, so a command with sixty blank
 * lines before its second half would look like its first half alone: a line under the box says that there is more. The box is measured, since
 * text wraps, and the line is there until a measurement says that everything fits.
 *
 * Give it a name (`aria-label` or `aria-labelledby`): it takes the focus, to be scrolled by keyboard.
 */
export const RequestBox: FC<RequestBoxProps> = ({ children, className, text, ...region }) => {
    const { t } = useLingui();
    const report = use(CutBoxesContext);
    const noteId = useId();
    const boxRef = useRef<HTMLDivElement>(null);
    const contentRef = useRef<HTMLDivElement>(null);
    const [isCut, setIsCut] = useState(true);
    const lines = text === undefined ? 1 : countLines(text);

    useLayoutEffect(() => {
        const box = boxRef.current;
        const content = contentRef.current;

        if (!box || !content) {
            return undefined;
        }

        const measure = () => setIsCut(!showsAll(box));
        const observer = new ResizeObserver(measure);

        measure();
        observer.observe(box);
        // At its full height the box keeps its size while the text in it grows.
        observer.observe(content);

        return () => observer.disconnect();
    }, []);

    useLayoutEffect(() => {
        report?.(noteId, isCut);

        return () => report?.(noteId, false);
    }, [isCut, noteId, report]);

    return (
        <>
            <div
                className={cn("focus-visible:ring-ring mt-1 overflow-auto outline-none focus-visible:ring-2", className)}
                ref={boxRef}
                role="region"
                // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrolling region has to take the focus to be scrolled by keyboard
                tabIndex={0}
                {...region}
            >
                <div ref={contentRef}>{children}</div>
            </div>
            {isCut && (
                <p className="mt-1 text-xs text-amber-800 dark:text-amber-300" id={noteId}>
                    {lines > 1
                        ? // eslint-disable-next-line no-restricted-syntax -- the macro compiles this to a message, not a string conversion
                          t`${plural(lines, { one: "# line. Scroll to read all of it.", other: "# lines. Scroll to read all of it." })}`
                        : t`Too long to show at once. Scroll to read all of it.`}
                </p>
            )}
        </>
    );
};

/** A {@link RequestBox} for text as it was written: a command, a tool's arguments, instructions. Every line wraps, so nothing runs out to the side. */
export const RequestTextBox: FC<RequestBoxProps & { text: string }> = ({ className, ...box }) => (
    <RequestBox className={cn("rounded-lg p-2 font-mono text-xs wrap-anywhere whitespace-pre-wrap", className)} {...box} />
);
