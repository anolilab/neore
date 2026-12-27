"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import cn from "@neore/ui/utils/cn";
import { ArrowDownIcon } from "@phosphor-icons/react";
import type { FC, ReactNode, Ref, RefObject } from "react";
import { useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useChatThread } from "@/features/chat/core/context/chat-context";
import { composerOwnerOf } from "@/features/chat/core/context/chat-context-types";

import { focusAfterCard } from "./focus-after-card";
import { RequestKeysContext } from "./request-control";
import { useRequestTrayStore } from "./request-tray-store";

interface RequestCardProps {
    children: ReactNode;
    /** An answer was sent and the run has not gone on yet: the card stays where it is, and the keys go to the next one. */
    isAnswered?: boolean;
    /** Whether the person looking has something to answer. An answered request, and one only its owner may answer, stays in the transcript. */
    isOpen: boolean;
    labelledBy: string;
    ref?: Ref<HTMLDivElement>;
}

/** The place in the transcript each card in a tray came from, so the tray keeps the transcript's order whatever loads first. */
const origins = new WeakMap<Element, Element>();

/** Puts `slot` into `tray` before the first card that was asked after it. */
const insertInOrder = (tray: HTMLElement, slot: HTMLElement, origin: Element): void => {
    origins.set(slot, origin);

    const next = [...tray.children].find((other) => {
        const place = origins.get(other);

        return place !== undefined && origin.compareDocumentPosition(place) === Node.DOCUMENT_POSITION_FOLLOWING;
    });

    tray.insertBefore(slot, next ?? null);
};

/** Keeps the focus with the request when its card goes: answered, or moved between the tray and the transcript. */
const FocusKeeper: FC<{ tray: HTMLElement | undefined }> = ({ tray }) => {
    const markRef = useRef<HTMLSpanElement>(null);

    useLayoutEffect(() => {
        const card = markRef.current?.parentElement;

        // The cleanup runs before the card leaves the page, while its focused control can still be read.
        return () => focusAfterCard(card, tray);
    }, [tray]);

    return <span hidden ref={markRef} />;
};

/** Holds a card's place in the tray. Rendered after the card, so the card's own cleanup still finds it in the page. */
const TraySlot: FC<{ origin: RefObject<HTMLElement | null>; slot: HTMLElement; tray: HTMLElement }> = ({ origin, slot, tray }) => {
    useLayoutEffect(() => {
        if (origin.current) {
            insertInOrder(tray, slot, origin.current);
        }

        return () => {
            slot.remove();
        };
    }, [origin, slot, tray]);

    return null;
};

const TrayCard: FC<{ children: ReactNode; tray: HTMLElement }> = ({ children, tray }) => {
    const { t } = useLingui();
    const originRef = useRef<HTMLDivElement>(null);
    const [slot] = useState(() => document.createElement("div"));

    return (
        <>
            <div className="text-muted-foreground mb-4 flex flex-wrap items-center gap-2 text-xs" ref={originRef}>
                {t`Waiting for you above the message box.`}
                <Button
                    className="pointer-coarse:min-h-11"
                    onClick={() => slot.querySelector<HTMLElement>('[role="group"]')?.focus()}
                    size="sm"
                    type="button"
                    variant="ghost"
                >
                    <ArrowDownIcon aria-hidden="true" />
                    {t`Go to the request`}
                </Button>
            </div>
            {createPortal(<RequestKeysContext value>{children}</RequestKeysContext>, slot)}
            <TraySlot origin={originRef} slot={slot} tray={tray} />
        </>
    );
};

/**
 * A request of the assistant's that waits for a person: an approval, a question, a secret. While it is open it shows in the tray above
 * the message box, so it stays in view however far the chat is scrolled, and its place in the transcript links to it. Without a tray (an
 * unfocused split pane, a comparison column, a shared page) it shows in the transcript, as an answered one always does.
 *
 * The state of the request lives in the caller, above this element, so it survives the move between the two.
 */
export const RequestCard: FC<RequestCardProps> = ({ children, isAnswered = false, isOpen, labelledBy, ref }) => {
    const owner = composerOwnerOf(useChatThread());
    const registered = useRequestTrayStore((state) => (owner === undefined ? undefined : state.trays[owner]));
    const tray = isOpen ? registered : undefined;
    const card = (
        <div
            aria-labelledby={labelledBy}
            // The transcript's prose colours are for the reply's own text: a code block here sits on a well of the card.
            className={cn(
                "not-prose text-foreground focus-visible:ring-ring rounded-xl outline-none focus-visible:ring-2",
                // On the tray it stands on the tray itself.
                tray === undefined ? "surface-flat mb-4 p-3" : "px-1.5 py-1",
            )}
            data-request-card={isOpen && !isAnswered ? "" : undefined}
            ref={ref}
            role="group"
            tabIndex={-1}
        >
            {isOpen && <FocusKeeper tray={tray} />}
            {children}
        </div>
    );

    return tray === undefined ? card : <TrayCard tray={tray}>{card}</TrayCard>;
};
