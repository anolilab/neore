"use client";

import { useLingui } from "@lingui/react/macro";
import { useVirtualizer } from "@tanstack/react-virtual";
import { useMemo, useRef } from "react";

const LINE_HEIGHT = 20;
const OVERSCAN_LINES = 20;
/** What is shown of one line: a single line can hold a whole file. */
const MAX_LINE_CHARS = 2000;
/** What is drawn before the box is measured. */
const FIRST_RECT = { height: 600, width: 800 };

const LINE_BREAK = /\r\n|\r|\n/u;

/** A file's text as it is, by line. Only the lines in view are drawn. */
const CsvSource = ({ content, label }: { content: string; label: string }) => {
    const { i18n, t } = useLingui();
    const boxRef = useRef<HTMLDivElement>(null);
    const lines = useMemo(() => content.split(LINE_BREAK), [content]);
    const view = useVirtualizer({
        count: lines.length,
        estimateSize: () => LINE_HEIGHT,
        getScrollElement: () => boxRef.current,
        initialRect: FIRST_RECT,
        overscan: OVERSCAN_LINES,
    });

    return (
        // Focusable, so the keyboard scrolls it: there is nothing in it to focus.
        <div
            aria-label={label}
            className="focus-visible:ring-ring size-full overflow-auto outline-none focus-visible:ring-2 focus-visible:ring-inset"
            ref={boxRef}
            role="region"
            // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scroll box without a focusable child is out of the keyboard's reach
            tabIndex={0}
        >
            <div className="w-max min-w-full font-mono text-xs" style={{ height: view.getTotalSize(), paddingTop: view.getVirtualItems()[0]?.start }}>
                {view.getVirtualItems().map(({ index }) => {
                    const line = lines[index] ?? "";
                    const cut = (line.length - MAX_LINE_CHARS).toLocaleString(i18n.locale);

                    return (
                        <div className="flex gap-4 px-3" key={index} style={{ height: LINE_HEIGHT }}>
                            <span aria-hidden className="text-muted-foreground min-w-8 shrink-0 text-end tabular-nums select-none">
                                {index + 1}
                            </span>
                            <span className="whitespace-pre">
                                {/* repo-rule-disable-next-line slice-splits-surrogate-pair -- a line of a read-only source view, followed by "N more characters are not shown": a halved emoji draws as the replacement character */}
                                {line.slice(0, MAX_LINE_CHARS)}
                                {line.length > MAX_LINE_CHARS && (
                                    <span className="text-muted-foreground ms-2 font-sans select-none">{t`… ${cut} more characters are not shown`}</span>
                                )}
                            </span>
                        </div>
                    );
                })}
            </div>
        </div>
    );
};

export default CsvSource;
