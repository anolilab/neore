"use client";

import { useLingui } from "@lingui/react/macro";
import type { FC } from "react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { useCurrentThreadId } from "@/features/chat/core/stores/thread-store-hooks";
import { useWaitingChatCount } from "@/features/chat/thread-list/hooks/use-waiting-details";
import useAfterFirstPaint from "@/hooks/use-after-first-paint";
import { isNativeShell, notifyNative, setNativeBadge } from "@/lib/native/bridge";

import useNotificationInbox from "../hooks/use-notification-inbox";
import { findNewArrivals, nativeAlertOptions, pickAlertArrival, wantedArrivals } from "../lib/new-arrivals";
import useNotificationHeadline, { useNotificationSubject } from "../lib/notification-labels";

/**
 * Says that a notification arrived: a polite live region for screen readers, plus a system notification from the native shell (a no-op
 * in the browser). In the desktop shell it also keeps the dock badge at the number of chats that wait for the person.
 *
 * Mounted once beside the rail, at every width: inside it, a phone would hide the region with the rail, and one per width would say an
 * arrival again when the window is resized.
 *
 * The inbox query is live, so it costs a subscription; it waits until after first paint, like the sidebar's admin link.
 */
const NotificationAnnouncer: FC = () => {
    const { t } = useLingui();
    const headline = useNotificationHeadline();
    const subject = useNotificationSubject();
    const afterFirstPaint = useAfterFirstPaint();
    const { items, loaded } = useNotificationInbox({ enabled: afterFirstPaint });
    const [announcement, setAnnouncement] = useState("");
    const seen = useRef<Set<string> | undefined>(undefined);
    const openThreadId = useCurrentThreadId();
    // Read when an arrival lands, not a dependency of the effect: a navigation must not re-announce anything.
    const alertOptions = useEffectEvent((item: Parameters<typeof nativeAlertOptions>[0]) => nativeAlertOptions(item, openThreadId));
    // The push switches also govern the shell's system notification; read when an arrival lands, like the options above.
    const { data: userSettings } = useUserSettings();
    const wanted = useEffectEvent((arrivals: (typeof items)[number][]) => wantedArrivals(arrivals, userSettings));

    // The desktop shell's dock badge counts the chats that wait for the person, which is not the bell's unread number: reading a
    // notification must not drop a chat that still waits. Read after mount, as `isNativeShell` is read in effects: the shell exists only
    // in the browser, and the server render must match the first client render. A browser asks nothing for it.
    const [inShell, setInShell] = useState(false);

    useEffect(() => {
        setInShell(isNativeShell());
    }, []);

    const waitingChats = useWaitingChatCount(inShell && afterFirstPaint);

    // Publish only after the first answer: before it there is no number, and a placeholder zero would overwrite a real count. A read cut
    // short gives a lower bound, shown as it is. Sign-out clears the badge explicitly. Not on unmount: closing a thread window unmounts
    // this too, and that must not zero the main window's count.
    useEffect(() => {
        if (waitingChats !== undefined) {
            void setNativeBadge(waitingChats);
        }
    }, [waitingChats]);

    useEffect(() => {
        if (!loaded) {
            return;
        }

        const arrivals = findNewArrivals(seen.current, items);

        seen.current = new Set(items.map((item) => item._id));

        // The screen-reader announcement covers every arrival; the system notification only the ones the person wants.
        const newest = arrivals[0];

        if (!newest) {
            return;
        }

        const alertable = pickAlertArrival(wanted(arrivals));

        setAnnouncement(arrivals.length === 1 ? `${headline(newest)}: ${subject(newest)}` : t`${arrivals.length} new notifications`);

        if (alertable) {
            void notifyNative({ body: subject(alertable), title: headline(alertable), ...alertOptions(alertable) });
        }
    }, [headline, items, loaded, subject, t]);

    return (
        <span aria-live="polite" className="sr-only" role="status">
            {announcement}
        </span>
    );
};

export default NotificationAnnouncer;
