"use client";

import { plural } from "@lingui/core/macro";
import { Plural, useLingui } from "@lingui/react/macro";
import { cutText } from "@neore/ai/utils";
import type { DiffMatch, SearchedFile } from "@neore/client-runtime";
import { MAX_SEARCH_CHARS, MAX_SEARCH_MATCHES, searchDiffs } from "@neore/client-runtime";
import { Button } from "@neore/ui/components/button";
import { Input } from "@neore/ui/components/input";
import { CaretDownIcon, CaretUpIcon, TextAaIcon, XIcon } from "@phosphor-icons/react";
import type { KeyboardEvent } from "react";
import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";

import isImeKey from "@/lib/is-ime-key";

import { rowOfMatch, useDiffMarks } from "./use-diff-marks";

/** More of a line than this is not read out. */
const MAX_SPOKEN_CHARS = 200;

/** What a search cannot see, beside what it found. */
interface SearchLimits {
    /** Files whose diff the host cut. */
    cut?: number;
    /** Not every file could be loaded. */
    hasFailed?: boolean;
    isLoading?: boolean;
    /** Files without a diff. */
    missing: number;
    /** Replies of an agent of which no diff was kept. */
    replies?: number;
}

/** What the page under the bar scrolls in: the dialog's own panel, or the page. */
const scrollerOf = (bar: HTMLElement): HTMLElement => {
    for (let box = bar.parentElement; box; box = box.parentElement) {
        if (["auto", "scroll"].includes(getComputedStyle(box).overflowY)) {
            return box;
        }
    }

    return document.documentElement;
};

/** The space kept between the bar and a line that is brought into view under it. */
const BAR_GAP = 16;

/**
 * Searches the diffs that were loaded, in this page alone: nothing of what is typed is sent or kept. Typing moves nothing; the next and the
 * previous match open their file and come into view.
 */
const DiffSearch = ({
    container,
    files,
    hint,
    limits,
    onClose,
    onVisit,
}: {
    /** The list of files the matches are drawn in. */
    container: HTMLElement | null;
    files: ReadonlyArray<
        SearchedFile & {
            path: string;
            /** Which of an agent's replies the diff belongs to, where there are several. */
            reply?: number;
        }
    >;
    /** What is searched, said before anything is typed. */
    hint: string;
    limits: SearchLimits;
    /** Closes the search. `hasFocus` is whether the focus went on to a match, or has to go back to what opened it. */
    onClose: (hasFocus: boolean) => void;
    onVisit: (match: DiffMatch) => void;
}) => {
    const { t } = useLingui();
    const { hasFailed = false, isLoading = false, replies = 0 } = limits;
    const [query, setQuery] = useState("");
    const [matchCase, setMatchCase] = useState(false);
    // Which match the reader went to, and how often they went to one; none while they type.
    const [place, setPlace] = useState<{ index: number; search: unknown; visit: number }>({ index: -1, search: null, visit: 0 });
    const input = useRef<HTMLInputElement>(null);
    const bar = useRef<HTMLFormElement>(null);
    const scroller = useRef<HTMLElement | null>(null);
    const typed = useDeferredValue(query);
    const search = useMemo(() => searchDiffs(files, typed, matchCase), [files, matchCase, typed]);
    const { files: fileCount, isCut, matches } = search;
    const asked = JSON.stringify([typed, matchCase]);
    // More files can come in behind the place, so it stands for as long as the text does.
    const index = place.search === asked ? Math.min(place.index, matches.length - 1) : -1;
    const current = matches[index];

    useDiffMarks(container, matches, current, place.visit);

    useEffect(() => {
        const box = bar.current && scrollerOf(bar.current);

        scroller.current = box;
        input.current?.focus();

        return () => {
            box?.style.removeProperty("scroll-padding-top");
        };
    }, []);

    // The bar stays over what scrolls: a line or file that the review keys go to stops below it. Its height follows what it says.
    useEffect(() => {
        scroller.current?.style.setProperty("scroll-padding-top", `${String((bar.current?.offsetHeight ?? 0) + BAR_GAP)}px`);
    });

    const step = (direction: -1 | 1): void => {
        if (matches.length === 0) {
            return;
        }

        const from = index === -1 && direction === -1 ? 0 : index;
        const next = (from + direction + matches.length) % matches.length;

        setPlace(({ visit }) => {
            return { index: next, search: asked, visit: visit + 1 };
        });
        onVisit(matches[next] as DiffMatch);
    };

    const close = (): void => {
        const row = container === null || current === undefined ? null : rowOfMatch(container, current);
        // The reader goes on from the line they went to, as from one they clicked.
        const target = row?.matches('[role="option"]')
            ? row
            : (row?.querySelector<HTMLElement>("[data-comment-line]") ?? row?.closest<HTMLElement>("[data-review-panel]"));

        target?.focus({ preventScroll: true });
        onClose(target != null);
    };

    const onKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
        if (isImeKey(event.nativeEvent)) {
            return;
        }

        if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            close();
        } else if (event.key === "Enter" && event.target === input.current) {
            event.preventDefault();
            step(event.shiftKey ? -1 : 1);
        }
    };

    const { path, reply } = files.find(({ key }) => key === current?.key) ?? {};
    const count = t`${plural(matches.length, { one: "# match", other: "# matches" })} in ${plural(fileCount, { one: "# file", other: "# files" })}`;
    const number = index + 1;
    const isBlank = typed.trim() === "";

    return (
        <form
            aria-label={t`Search in the diffs`}
            className="bg-popover text-popover-foreground surface-edge sticky top-2 z-20 block space-y-1 rounded-xl p-2"
            noValidate
            onSubmit={(event) => event.preventDefault()}
            ref={bar}
            role="search"
        >
            <div className="flex items-center gap-1" onKeyDown={onKeyDown} role="presentation">
                <Input
                    aria-label={t`Search in the diffs`}
                    autoCapitalize="none"
                    autoComplete="off"
                    autoCorrect="off"
                    className="min-w-0 flex-1"
                    maxLength={MAX_SEARCH_CHARS}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder={t`Search in the diffs`}
                    ref={input}
                    spellCheck={false}
                    type="text"
                    value={query}
                />
                <Button
                    aria-label={t`Match case`}
                    aria-pressed={matchCase}
                    className="aria-pressed:bg-muted any-pointer-coarse:size-11"
                    onClick={() => setMatchCase(!matchCase)}
                    size="icon"
                    title={t`Match case`}
                    type="button"
                    variant="outline"
                >
                    <TextAaIcon aria-hidden />
                </Button>
                <Button
                    aria-label={t`Previous match`}
                    className="any-pointer-coarse:size-11"
                    disabled={matches.length === 0}
                    onClick={() => step(-1)}
                    size="icon"
                    title={t`Previous match`}
                    type="button"
                    variant="ghost"
                >
                    <CaretUpIcon aria-hidden />
                </Button>
                <Button
                    aria-label={t`Next match`}
                    className="any-pointer-coarse:size-11"
                    disabled={matches.length === 0}
                    onClick={() => step(1)}
                    size="icon"
                    title={t`Next match`}
                    type="button"
                    variant="ghost"
                >
                    <CaretDownIcon aria-hidden />
                </Button>
                <Button
                    aria-label={t`Close search`}
                    className="any-pointer-coarse:size-11"
                    onClick={close}
                    size="icon"
                    title={t`Close search`}
                    type="button"
                    variant="ghost"
                >
                    <XIcon aria-hidden />
                </Button>
            </div>
            <div className="min-h-4 text-xs" role="status">
                {!isBlank && (
                    <p>
                        {current === undefined ? count : t`${number} of ${count}`}
                        {isCut && <> {t`There are more: only the first ${MAX_SEARCH_MATCHES} are listed.`}</>}
                    </p>
                )}
                {current !== undefined && path !== undefined && (
                    <p className="text-muted-foreground font-mono wrap-anywhere">
                        {reply !== undefined && <>{t`Reply ${reply}:`} </>}
                        {current.side === "old" ? t`${path}, old file, line ${current.line}` : t`${path}, line ${current.line}`}
                        <span className="sr-only">: {cutText(current.text.trim(), MAX_SPOKEN_CHARS)}</span>
                    </p>
                )}
            </div>
            <p className="text-muted-foreground text-xs empty:hidden">
                {isBlank && hint}
                {isLoading && <> {t`More files are still loading.`}</>}
                {hasFailed && <> {t`Some files could not be loaded.`}</>}
                {limits.missing > 0 && (
                    <>
                        {" "}
                        <Plural one="# file has no diff to search." other="# files have no diff to search." value={limits.missing} />
                    </>
                )}
                {replies > 0 && (
                    <>
                        {" "}
                        <Plural
                            one="The diff of # reply is not available, so it is not searched."
                            other="The diffs of # replies are not available, so they are not searched."
                            value={replies}
                        />
                    </>
                )}
                {(limits.cut ?? 0) > 0 && (
                    <>
                        {" "}
                        <Plural
                            one="# diff is cut short: its end is not searched."
                            other="# diffs are cut short: their ends are not searched."
                            value={limits.cut ?? 0}
                        />
                    </>
                )}
            </p>
        </form>
    );
};

export default DiffSearch;
