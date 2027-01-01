"use client";

/** The covers of `private.tsx`, loaded only while hiding is on. */
import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import type { FC, FocusEvent, ReactNode } from "react";
import { useCallback, useEffect, useRef, useState } from "react";

import { COVER_TEXT, rememberCovered } from "../lib/covered-values";
import type { PrivateProps } from "./private";

/** How long a value stays in sight after a press. A code to scan with a phone needs longer than a line to read. */
const LINE_SHOWN_MS = 10_000;
const BLOCK_SHOWN_MS = 60_000;

const useShownFor = (duration: number) => {
    const [isShown, setIsShown] = useState(false);

    useEffect(() => {
        if (!isShown) {
            return undefined;
        }

        const timer = setTimeout(setIsShown, duration, false);

        return () => clearTimeout(timer);
    }, [duration, isShown]);

    return { isShown, setIsShown };
};

/** The text of a value that is plain text, for a copy of the page around it. */
const textOf = (children: ReactNode): string | undefined => {
    if (typeof children === "string" || typeof children === "number") {
        return String(children);
    }

    if (Array.isArray(children)) {
        const parts = children.map((child: ReactNode) => (child === null || typeof child === "boolean" ? "" : textOf(child)));

        return parts.includes(undefined) ? undefined : parts.join("");
    }

    return undefined;
};

/** The same length for every value, in `em`, so it neither tells the length nor breaks with a zoom or another font. */
const Bar: FC<{ text: string | undefined }> = ({ text }) => {
    const ref = useCallback(
        (element: HTMLSpanElement | null) => {
            if (element !== null && text !== undefined) {
                rememberCovered(element, text);
            }
        },
        [text],
    );

    return (
        <span
            aria-hidden="true"
            className="bg-muted-foreground/70 inline-block h-[1em] w-[6em] max-w-full overflow-hidden rounded-[0.25em] align-[-0.125em] leading-none whitespace-nowrap text-transparent select-text"
            data-cover=""
            ref={ref}
        >
            {COVER_TEXT}
        </span>
    );
};

export const InlineCover: FC<PrivateProps> = ({ children, isInert = false, label }) => {
    const { t } = useLingui();
    const { isShown, setIsShown } = useShownFor(LINE_SHOWN_MS);

    if (isInert) {
        return (
            <>
                <Bar text={textOf(children)} />
                <span className="sr-only">{t`${label}, hidden`}</span>
            </>
        );
    }

    return (
        // One button all along, so the focus stays on it while the value comes and goes. On a touch screen it answers above and below
        // its line too, without making the line taller.
        <button
            aria-label={isShown ? undefined : t`${label}, hidden. Show it for a moment`}
            className="focus-visible:ring-ring relative max-w-full cursor-pointer rounded-[0.25em] text-start text-inherit outline-none select-text [font:inherit] focus-visible:ring-2 focus-visible:ring-inset pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-3.5"
            onClick={(event) => {
                event.stopPropagation();
                setIsShown((shown) => !shown);
            }}
            type="button"
        >
            {isShown ? children : <Bar text={textOf(children)} />}
        </button>
    );
};

export const BlockCover: FC<PrivateProps> = ({ children, label }) => {
    const { t } = useLingui();
    const { isShown, setIsShown } = useShownFor(BLOCK_SHOWN_MS);

    return (
        <div className="flex flex-col items-start gap-2">
            {isShown && children}
            <Button aria-expanded={isShown} onClick={() => setIsShown((shown) => !shown)} size="sm" type="button" variant="outline">
                {isShown ? t`Hide: ${label}` : t`Hidden: ${label}. Show`}
            </Button>
        </div>
    );
};

export const FieldCover: FC<PrivateProps & { leftAt?: number; value?: string }> = ({ children, label, leftAt, value = "" }) => {
    const { t } = useLingui();
    const [isOpen, setIsOpen] = useState(false);
    const fieldRef = useRef<HTMLDivElement>(null);
    const wasPressed = useRef(false);
    /** The field's height as it was left: a cover of another height would move a button below from under the press that left it. */
    const [height, setHeight] = useState(leftAt);
    // An empty field has nothing to cover, and one being typed in must not go away under the person's hands.
    const isCovered = value !== "" && !isOpen;

    useEffect(() => {
        if (!(isOpen && wasPressed.current)) {
            return;
        }

        wasPressed.current = false;
        fieldRef.current?.querySelector<HTMLElement>("input, textarea")?.focus();
    }, [isOpen]);

    if (isCovered) {
        return (
            <button
                aria-label={t`${label}, hidden. Show it to read or edit it`}
                className="border-input focus-visible:ring-ring flex h-9 w-full min-w-0 cursor-pointer items-center rounded-lg border px-3 text-base outline-none focus-visible:ring-2 sm:h-8 sm:text-sm"
                onClick={() => {
                    wasPressed.current = true;
                    setIsOpen(true);
                }}
                style={{ height }}
                type="button"
            >
                <Bar text={value} />
            </button>
        );
    }

    const onBlur = ({ currentTarget, relatedTarget }: FocusEvent<HTMLDivElement>) => {
        if (currentTarget.contains(relatedTarget)) {
            return;
        }

        // The wrapper has no box of its own; a layout that is not there (0) says nothing.
        setHeight(currentTarget.firstElementChild?.getBoundingClientRect().height || undefined);
        setIsOpen(false);
    };

    return (
        <div className="contents" onBlur={onBlur} onFocus={() => setIsOpen(true)} ref={fieldRef}>
            {children}
        </div>
    );
};
