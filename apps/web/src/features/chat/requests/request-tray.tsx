"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { FC } from "react";
import { useCallback, useEffect, useRef, useState } from "react";

import { useRequestTrayStore } from "./request-tray-store";
import { REQUEST_CARD, useRequestKeys } from "./use-request-keys";

/**
 * The tray above the message box: every request of the chat that waits for the person, the oldest first, over the queued messages. The
 * cards come from the transcript (`request-card.tsx`), which keeps owning them; this is only where they show. Empty, it takes no room.
 */
const RequestTray: FC<{ threadId: string }> = ({ threadId }) => {
    const { t } = useLingui();
    const trayRef = useRef<HTMLDivElement | null>(null);
    const [waiting, setWaiting] = useState(0);
    const register = useCallback(
        (element: HTMLDivElement | null) => {
            if (!element) {
                return undefined;
            }

            trayRef.current = element;
            useRequestTrayStore.getState().open(threadId, element);

            return () => {
                trayRef.current = null;
                useRequestTrayStore.getState().close(threadId, element);
            };
        },
        [threadId],
    );

    useRequestKeys(trayRef);

    // The cards are not this component's children, so it counts what is in the page.
    useEffect(() => {
        const tray = trayRef.current;

        if (!tray) {
            return undefined;
        }

        const count = () => setWaiting(tray.querySelectorAll(REQUEST_CARD).length);
        const observer = new MutationObserver(count);

        count();
        observer.observe(tray, { attributeFilter: ["data-request-card"], attributes: true, childList: true, subtree: true });

        return () => observer.disconnect();
    }, []);

    return (
        <>
            {/* A request can come while the person reads or types elsewhere. */}
            <span aria-live="polite" className="sr-only" role="status">
                {/* eslint-disable-next-line no-restricted-syntax -- the macro compiles this to a message, not a string conversion */}
                {waiting === 0 ? "" : t`${plural(waiting, { one: "# request is waiting for you", other: "# requests are waiting for you" })}`}
            </span>
            <div
                aria-label={t`Requests waiting for you`}
                className="mx-1.5 mt-1.5 mb-2.5 flex max-h-[50dvh] flex-col gap-2 overflow-y-auto empty:hidden"
                ref={register}
                role="region"
            />
        </>
    );
};

export default RequestTray;
