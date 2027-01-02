"use client";

import { useLingui } from "@lingui/react/macro";
import { Input } from "@neore/ui/components/input";
import { CaretDownIcon, CaretUpIcon, XIcon } from "@phosphor-icons/react";
import type { ChangeEvent, FC, FormEvent, KeyboardEvent } from "react";
import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import TooltipIconButton from "@/features/chat/components/tooltip-icon-button";
import { useChatMessages, useChatThread } from "@/features/chat/core/context/chat-context";
import { FIND_IN_THREAD_EVENT } from "@/features/keyboard/lib/find-in-thread-target";
import isImeKey from "@/lib/is-ime-key";

import { scrollToMessage } from "../message-list";
import type { FindPaging } from "./match";
import { clampIndex, findMatches, MAX_FIND_QUERY_LENGTH, nextFindPaging, stepIndex } from "./match";
import useFindHighlights from "./use-find-highlights";

/** Rows asked for per page while the search pulls in older messages. */
const FIND_PAGE_SIZE = 50;

/**
 * Find in thread: a bar pinned to the top of the open thread. Matches come from the message data
 * (`match.ts`), so messages the list has not mounted count; the hit is scrolled to through the list's own
 * jump and painted by `use-find-highlights.ts`. Opened by the `findInThread` shortcut.
 */
const ThreadFindBar: FC = () => {
    const { t } = useLingui();
    const { loadMore, messages, messagesStatus } = useChatMessages();
    const { threadId } = useChatThread();
    const [isOpen, setIsOpen] = useState(false);
    // Bumped by every open, so the shortcut pressed again with the bar open focuses and selects the field again.
    const [openRequest, setOpenRequest] = useState(0);
    const [query, setQuery] = useState("");
    const [index, setIndex] = useState(0);
    // Bumped by every navigation, so stepping onto the same message scrolls back to it.
    const [revealKey, setRevealKey] = useState(0);
    const inputRef = useRef<HTMLInputElement>(null);
    const barRef = useRef<HTMLFormElement>(null);
    const returnFocusRef = useRef<HTMLElement | null>(null);

    const deferredQuery = useDeferredValue(query);
    const matches = useMemo(() => (isOpen ? findMatches(messages, deferredQuery) : []), [isOpen, messages, deferredQuery]);
    const activeIndex = clampIndex(index, matches.length);
    const current = matches[activeIndex];
    const currentMessageId = current?.messageId;

    useFindHighlights(isOpen, deferredQuery, current, revealKey);

    // Matches come from loaded messages only, so a search reads the older pages in until the thread is exhausted.
    // It stops after an errored page (no progress twice) or past a page cap, and says so.
    const pagingRef = useRef<FindPaging>({ lastCount: 0, pages: 0, stalls: 0 });
    const [gaveUp, setGaveUp] = useState(false);
    const messageCount = messages.length;

    useEffect(() => {
        pagingRef.current = { lastCount: messageCount, pages: 0, stalls: 0 };
        setGaveUp(false);
        // Restart only when the search itself changes, not when messages arrive.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isOpen, deferredQuery]);

    useEffect(() => {
        if (!isOpen || deferredQuery.trim() === "" || messagesStatus !== "CanLoadMore" || gaveUp) {
            return;
        }

        const { paging, stop } = nextFindPaging(pagingRef.current, messageCount);

        pagingRef.current = paging;

        if (stop) {
            setGaveUp(true);

            return;
        }

        loadMore(FIND_PAGE_SIZE);
    }, [isOpen, deferredQuery, messagesStatus, messageCount, gaveUp, loadMore]);

    useEffect(() => {
        const open = () => {
            const { activeElement } = document;

            if (!barRef.current?.contains(activeElement) && activeElement instanceof HTMLElement) {
                returnFocusRef.current = activeElement;
            }

            setIsOpen(true);
            setOpenRequest((count) => count + 1);
        };

        globalThis.addEventListener(FIND_IN_THREAD_EVENT, open);

        return () => globalThis.removeEventListener(FIND_IN_THREAD_EVENT, open);
    }, []);

    // In the commit that mounts the field, not a frame later: a frame can come before that commit (the field is not there yet)
    // or after the first keys (selecting them, so the next key replaces them).
    useLayoutEffect(() => {
        if (openRequest === 0) {
            return;
        }

        inputRef.current?.focus();
        inputRef.current?.select();
    }, [openRequest]);

    useEffect(() => {
        if (isOpen && currentMessageId !== undefined) {
            // The bar keeps focus: the list would otherwise move it to the message.
            scrollToMessage(currentMessageId, { focus: false, threadId });
        }
    }, [isOpen, currentMessageId, revealKey, threadId]);

    const close = useCallback(() => {
        setIsOpen(false);

        const target = returnFocusRef.current;

        returnFocusRef.current = null;

        if (target?.isConnected) {
            target.focus();
        }
    }, []);

    // Escape from any control in the bar closes it. A listener rather than a JSX handler: the form is not itself interactive.
    useEffect(() => {
        const bar = barRef.current;

        if (!isOpen || !bar) {
            return undefined;
        }

        const handleEscape = (event: globalThis.KeyboardEvent) => {
            if (event.key !== "Escape") {
                return;
            }

            event.preventDefault();
            event.stopPropagation();
            close();
        };

        bar.addEventListener("keydown", handleEscape);

        return () => bar.removeEventListener("keydown", handleEscape);
    }, [isOpen, close]);

    const step = useCallback(
        (direction: -1 | 1) => {
            setIndex(stepIndex(activeIndex, matches.length, direction));
            setRevealKey((key) => key + 1);
        },
        [activeIndex, matches.length],
    );

    if (!isOpen) {
        return null;
    }

    const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
        setQuery(event.target.value);
        setIndex(0);
        setRevealKey((key) => key + 1);
    };

    // Enter submits the form (next); Shift+Enter is the one key the form cannot tell apart.
    const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
        if (!(event.key === "Enter" && event.shiftKey) || isImeKey(event.nativeEvent)) {
            return;
        }

        event.preventDefault();
        step(-1);
    };

    const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        step(1);
    };

    const hasQuery = deferredQuery.trim() !== "";
    let status = "";

    if (hasQuery) {
        const isReadingOlder = !gaveUp && (messagesStatus === "CanLoadMore" || messagesStatus === "LoadingMore");
        const limited = gaveUp && messagesStatus !== "Exhausted";

        if (matches.length > 0) {
            status = limited ? t`${activeIndex + 1} of ${matches.length} (latest messages only)` : t`${activeIndex + 1} of ${matches.length}`;
        } else if (limited) {
            status = t`Searched the latest messages only`;
        } else {
            status = isReadingOlder ? t`Searching…` : t`No matches`;
        }
    }

    return (
        <form
            aria-label={t`Find in chat`}
            className="bg-popover text-popover-foreground surface-edge absolute top-2 right-6 z-20 flex max-w-[calc(100%-2rem)] items-center gap-1 rounded-xl p-1"
            noValidate
            onSubmit={handleSubmit}
            ref={barRef}
            role="search"
        >
            <Input
                aria-label={t`Find in chat`}
                autoComplete="off"
                className="w-44 sm:w-56"
                maxLength={MAX_FIND_QUERY_LENGTH}
                onChange={handleChange}
                onKeyDown={handleInputKeyDown}
                placeholder={t`Find in chat`}
                ref={inputRef}
                size="sm"
                spellCheck={false}
                type="text"
                value={query}
            />
            <span aria-live="polite" className="text-muted-foreground min-w-16 px-1 text-center text-xs tabular-nums" role="status">
                {status}
            </span>
            <TooltipIconButton disabled={matches.length === 0} onClick={() => step(-1)} tooltip={t`Previous match`} type="button">
                <CaretUpIcon aria-hidden="true" className="size-4" />
            </TooltipIconButton>
            <TooltipIconButton disabled={matches.length === 0} onClick={() => step(1)} tooltip={t`Next match`} type="button">
                <CaretDownIcon aria-hidden="true" className="size-4" />
            </TooltipIconButton>
            <TooltipIconButton onClick={close} tooltip={t`Close find`} type="button">
                <XIcon aria-hidden="true" className="size-4" />
            </TooltipIconButton>
        </form>
    );
};

ThreadFindBar.displayName = "ThreadFindBar";

export default ThreadFindBar;
