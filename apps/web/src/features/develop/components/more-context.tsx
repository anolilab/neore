"use client";

import { Plural, useLingui } from "@lingui/react/macro";
import type { DiffGap, DiffRow, FileLine, NumberedDiffLine, ShownLines } from "@neore/client-runtime";
import { agreesWithPatch, diffGaps, gapCount, NONE_SHOWN, withGaps } from "@neore/client-runtime";
import { Button } from "@neore/ui/components/button";
import DiffLineContent from "@neore/ui/components/diff-line-content";
import useDiffHighlight from "@neore/ui/hooks/use-diff-highlight";
import cn from "@neore/ui/utils/cn";
import type { DiffLineTokens } from "@neore/ui/utils/diff-highlight";
import { ArrowDownIcon, ArrowsVerticalIcon, ArrowUpIcon } from "@phosphor-icons/react";
import type { RefObject } from "react";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { holdPlace, isInView } from "../lib/hold-place";
import type { PullRequestAddress } from "../lib/use-develop";
import type { FileTextProblem, FileTextReader } from "../lib/use-file-text";
import type { SplitSide } from "./split-rows";

/** Lines one press shows. A gap of no more opens whole. */
const STEP = 20;

/** The most lines one press puts on the page: a longer gap opens in steps of it. */
const BIG_STEP = 1000;

/** What may pass: the buttons stay, to try again. */
const PASSING = new Set<FileTextProblem>(["host_error", "rate_limited"]);

type GapName = DiffGap["hunk"];

interface Problem {
    at: GapName;
    problem: FileTextProblem;
}

const NO_LINES: ReadonlyMap<GapName, ShownLines> = new Map();

/** The lines shown, as a patch of their own: what colours a diff's lines then colours these. */
const asPatch = (lines: ReadonlyArray<FileLine>): string => {
    const patch: string[] = [];
    let start = 0;

    for (const [index, line] of lines.entries()) {
        if (lines[index + 1]?.new === line.new + 1) {
            continue;
        }

        const own = lines.slice(start, index + 1);
        const size = String(own.length);

        patch.push(`@@ -${String(own[0]?.old)},${size} +${String(own[0]?.new)},${size} @@`, ...own.map(({ text }) => ` ${text}`));
        start = index + 1;
    }

    return patch.join("\n");
};

/**
 * The lines around the changes of one file. The file is read once, at the head the patch is of, when lines are first asked for; it serves every
 * gap and is held here alone, so it goes when the diff is closed, and counts for nothing once the head, the account or the host is another.
 */
export const useMoreContext = ({
    address,
    comparison,
    diff,
    headSha,
    isReadable,
    lines,
    onFocusLost,
    page,
    path,
    reader,
    rows,
}: {
    address: PullRequestAddress;
    /** Names the comparison the patch is of. */
    comparison: string;
    diff: RefObject<HTMLElement | null>;
    headSha: string;
    /** Whether it can be asked now: the patch is the current one. */
    isReadable: boolean;
    lines: ReadonlyArray<NumberedDiffLine>;
    /** Takes the focus where the control that had it goes and nothing came in its place. */
    onFocusLost: (() => void) | undefined;
    /** The page of the file list the file is on. */
    page: number;
    path: string;
    /** `undefined` where the host does not offer the text of a file. */
    reader: FileTextReader | undefined;
    rows: ReadonlyArray<DiffRow>;
}) => {
    const key = JSON.stringify([reader?.userId, address, comparison, path]);
    const [held, setHeld] = useState<{ file: ReadonlyArray<string>; key: string; lines: ReadonlyArray<NumberedDiffLine> } | null>(null);
    const [open, setOpen] = useState<{ byGap: ReadonlyMap<GapName, ShownLines>; key: string } | null>(null);
    const [failed, setFailed] = useState<(Problem & { key: string }) | null>(null);
    const [readingAt, setReadingAt] = useState<{ at: GapName; key: string } | null>(null);
    const [said, setSaid] = useState({ count: 0, turn: 0 });
    /** The read under way: a second press never starts another. */
    const reading = useRef<string | null>(null);
    const latest = useRef(key);

    useEffect(() => {
        latest.current = key;
    }, [key]);

    const file = held?.key === key && held.lines === lines ? held.file : undefined;
    const problem = failed?.key === key ? failed : null;
    const byGap = open?.key === key ? open.byGap : NO_LINES;
    const isOver = problem !== null && !PASSING.has(problem.problem);
    const isOffered = reader !== undefined;
    const gaps = useMemo(() => (isOffered ? diffGaps(lines) : []), [isOffered, lines]);
    // Said once: where it was asked for, and nothing at the other gaps that would only say it again.
    const offered = useMemo(
        () => (isOver ? gaps.filter((gap) => gap.hunk === problem.at || (byGap.get(gap.hunk) ?? NONE_SHOWN) !== NONE_SHOWN) : gaps),
        [byGap, gaps, isOver, problem],
    );
    const allRows = useMemo(() => withGaps(rows, offered, (gap) => byGap.get(gap.hunk) ?? NONE_SHOWN, file), [byGap, file, offered, rows]);
    const fileLines = useMemo(() => allRows.flatMap((row) => (row.kind === "file" ? [row.line] : [])), [allRows]);
    const patch = useMemo(() => asPatch(fileLines), [fileLines]);
    const patchTokens = useDiffHighlight(patch, path);
    const tokens = useMemo(() => {
        const byLine = new Map<number, DiffLineTokens>();
        let next = 0;

        for (const [index, text] of patch.split("\n").entries()) {
            const line = text.startsWith("@@") ? undefined : fileLines[next];

            if (line !== undefined) {
                byLine.set(line.new, patchTokens[index]);
                next += 1;
            }
        }

        return byLine;
    }, [fileLines, patch, patchTokens]);

    const show = (gap: DiffGap, end: keyof ShownLines, amount: number, text: ReadonlyArray<string>, row: Element | null): void => {
        const count = gapCount(gap, text) ?? 0;
        const before = byGap.get(gap.hunk) ?? NONE_SHOWN;
        const hidden = Math.max(0, count - before.top - before.bottom);
        const added = Math.min(amount, hidden);
        const isFocused = row?.contains(document.activeElement) === true;
        // What stands over the gap stays where it is. A gap that was scrolled out of view meanwhile moves nothing that is in it.
        const isRowInView = row !== null && isInView(row);
        const above = row?.previousElementSibling ?? row?.parentElement?.previousElementSibling ?? null;
        const kept = isRowInView ? above : [...(diff.current?.querySelectorAll("[data-line-row], [data-file-line]") ?? [])].find((line) => isInView(line));
        const restore = kept == null ? undefined : holdPlace(kept);

        flushSync(() => {
            setHeld({ file: text, key, lines });
            setOpen((current) => {
                const known = current?.key === key ? current.byGap : NO_LINES;

                return { byGap: new Map(known).set(gap.hunk, { ...before, [end]: before[end] + added }), key };
            });
            setSaid(({ turn }) => {
                return { count: added, turn: turn + 1 };
            });
        });
        restore?.();

        if (!isFocused || added < hidden) {
            return;
        }

        // The gap is gone, and the button that had the focus with it: the reader goes on at the first line that came.
        const first = diff.current?.querySelector<HTMLElement>(`[data-file-line="${CSS.escape(String(gap.newStart + before.top))}"]`);

        if (first == null) {
            onFocusLost?.();
        } else {
            first.focus({ preventScroll: true });
        }
    };

    const onShow = async (gap: DiffGap, end: keyof ShownLines, amount: number, button: Element): Promise<void> => {
        if (reader === undefined || reading.current === key || !isReadable) {
            return;
        }

        const row = button.closest<HTMLElement>("[data-diff-gap]");

        if (file !== undefined) {
            show(gap, end, amount, file, row);

            return;
        }

        reading.current = key;
        setFailed(null);
        setReadingAt({ at: gap.hunk, key });

        const answer = await reader.read({ headSha, page, path });

        if (reading.current === key) {
            reading.current = null;
        }

        if (latest.current !== key) {
            return;
        }

        if ("lines" in answer && agreesWithPatch(lines, answer.lines)) {
            setReadingAt(null);
            show(gap, end, amount, answer.lines, row);

            return;
        }

        const isFocused = row?.contains(document.activeElement) === true;

        flushSync(() => {
            setReadingAt(null);
            setFailed({ at: gap.hunk, key, problem: "problem" in answer ? answer.problem : "different" });
        });

        // The buttons may have gone: the reason stands in their row.
        if (isFocused && !row.contains(document.activeElement)) {
            row.focus({ preventScroll: true });
        }
    };

    return {
        isOver,
        onRefresh: async (): Promise<void> => {
            // The row goes once the page has read the pull request again.
            onFocusLost?.();
            await reader?.refresh();
            setFailed(null);
        },
        onShow,
        problem,
        readingAt: readingAt?.key === key ? readingAt : null,
        rows: allRows,
        said,
        tokens,
    };
};

/** What was shown last, for a screen reader. Each press is a new line, so that a second one of as many is said too. */
export const ShownStatus = ({ said }: { said: { count: number; turn: number } }) => {
    const { t } = useLingui();

    return (
        <p className="sr-only" role="status">
            {said.turn > 0 && (
                <span key={said.turn}>
                    {said.count === 0 ? t`The file ends here.` : <Plural one="# more line is shown" other="# more lines are shown" value={said.count} />}
                </span>
            )}
        </p>
    );
};

const useProblemText = (hostLabel: string): Record<FileTextProblem, string> => {
    const { t } = useLingui();

    return {
        different: t`The file ${hostLabel} has does not match this diff, so no more of it is shown.`,
        forbidden: t`${hostLabel} does not let your account read this file.`,
        host_error: t`${hostLabel} could not be asked for more lines. Try again in a moment.`,
        moved: t`This change has been updated since, so no more lines of this version can be shown.`,
        needs_reconnect: t`Your ${hostLabel} sign-in has expired, so no more lines can be read.`,
        not_a_file: t`There is no more to show: this is not a file with text.`,
        not_changed: t`${hostLabel} no longer lists this file as changed.`,
        not_connected: t`${hostLabel} is not connected, so no more lines can be read.`,
        not_found: t`${hostLabel} did not find this file, or does not show it to your account.`,
        not_text: t`No more lines can be shown: the file is not UTF-8 text.`,
        rate_limited: t`${hostLabel} is limiting requests for this account. Try again in a few minutes.`,
        signed_out: t`Your session has expired. Reload the page and sign in again.`,
        too_large: t`The file is too large to show more of it here.`,
    };
};

/** The row where lines are left out: how to see some of them, or why they cannot be shown. */
export const GapRow = ({
    gap,
    hidden,
    hostLabel,
    isOver,
    isReadable,
    isReading,
    isReadingHere,
    onRefresh,
    onShow,
    problem,
}: {
    gap: DiffGap;
    hidden: number | null;
    hostLabel: string;
    /** Nothing more can be shown of this file. */
    isOver: boolean;
    isReadable: boolean;
    isReading: boolean;
    isReadingHere: boolean;
    onRefresh: () => Promise<void>;
    onShow: (gap: DiffGap, end: keyof ShownLines, amount: number, button: Element) => Promise<void>;
    problem: FileTextProblem | undefined;
}) => {
    const { t } = useLingui();
    const texts = useProblemText(hostLabel);
    const isStart = gap.newStart === 1;
    const from = gap.newStart;
    const to = gap.count === null ? null : gap.newStart + gap.count - 1;
    // A page that is being read again keeps its buttons, and the focus on one of them; a press waits.
    const isOff = isReading || !isReadable;
    const isShort = hidden !== null && hidden <= STEP;
    const all = Math.min(hidden ?? BIG_STEP, BIG_STEP);
    const button = (end: keyof ShownLines, amount: number, children: React.ReactNode) => (
        <Button
            aria-disabled={isOff || undefined}
            className="aria-disabled:opacity-60 any-pointer-coarse:min-h-11"
            onClick={(event) => {
                void onShow(gap, end, amount, event.currentTarget);
            }}
            size="sm"
            type="button"
            variant="ghost"
        >
            {children}
        </Button>
    );

    return (
        <div
            aria-label={to === null ? t`Lines from ${from} on are not shown` : t`Some lines between ${from} and ${to} are not shown`}
            className="bg-muted/40 text-muted-foreground sticky left-0 flex w-[100cqw] flex-wrap items-center gap-x-1 px-2 py-0.5 font-sans text-xs whitespace-normal outline-none select-none focus-visible:outline-2 focus-visible:-outline-offset-2"
            data-diff-gap=""
            role="group"
            tabIndex={-1}
        >
            {!isOver && isShort && (
                <>
                    {button(
                        isStart ? "bottom" : "top",
                        hidden,
                        <>
                            <ArrowsVerticalIcon aria-hidden />
                            <Plural one="Show # more line" other="Show # more lines" value={hidden} />
                        </>,
                    )}
                </>
            )}
            {!isOver && !isShort && (
                <>
                    {!isStart &&
                        button(
                            "top",
                            STEP,
                            <>
                                <ArrowDownIcon aria-hidden />
                                {t`${STEP} lines down`}
                            </>,
                        )}
                    {gap.hunk !== null &&
                        button(
                            "bottom",
                            STEP,
                            <>
                                <ArrowUpIcon aria-hidden />
                                {t`${STEP} lines up`}
                            </>,
                        )}
                    {button(
                        isStart ? "bottom" : "top",
                        all,
                        <>
                            <ArrowsVerticalIcon aria-hidden />
                            {hidden === null && t`To the end of the file`}
                            {hidden !== null && hidden > BIG_STEP && t`${BIG_STEP} of ${hidden} lines`}
                            {hidden !== null && hidden <= BIG_STEP && t`All ${hidden} lines`}
                        </>,
                    )}
                </>
            )}
            <p className="px-1" role="status">
                {isReadingHere && t`Loading lines…`}
                {!isReadingHere && problem !== undefined && texts[problem]}
            </p>
            {problem === "moved" && (
                <Button
                    className="any-pointer-coarse:min-h-11"
                    onClick={() => {
                        void onRefresh();
                    }}
                    size="sm"
                    type="button"
                    variant="outline"
                >
                    {t`Refresh`}
                </Button>
            )}
        </div>
    );
};

/** A line of the file outside the patch: read like the others, with its number where they have their buttons, since no host takes a comment on it. */
export const FileLineRow = memo(({ gutter, line, side, tokens }: { gutter: string; line: FileLine; side?: SplitSide; tokens: DiffLineTokens }) => (
    <div
        aria-hidden={side === "old" || undefined}
        className="focus-visible:ring-ring flex min-w-full outline-none focus-visible:ring-2 focus-visible:ring-inset"
        data-file-line={side === "old" ? undefined : line.new}
        data-side={side}
        tabIndex={side === "old" ? undefined : -1}
    >
        <span className={cn("text-muted-foreground shrink-0 pe-1 text-end tabular-nums select-none", gutter)}>{side === "old" ? line.old : line.new}</span>
        <span className="block min-w-0 flex-1 px-1 whitespace-pre group-data-wrap/diff:wrap-anywhere group-data-wrap/diff:whitespace-pre-wrap">
            <DiffLineContent text={` ${line.text}`} tokens={tokens} />
        </span>
    </div>
));

FileLineRow.displayName = "FileLineRow";
