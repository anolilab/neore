"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@neore/ui/components/popover";
import { ScrollArea } from "@neore/ui/components/scroll-area";
import cn from "@neore/ui/utils/cn";
import { Link } from "@tanstack/react-router";
import { Bell } from "lucide-react";
import type { FC } from "react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { useCurrentThreadId } from "@/features/chat/core/stores/thread-store-hooks";
import { useWaitingChatCount } from "@/features/chat/thread-list/hooks/use-waiting-details";
import { RAIL_ICON } from "@/features/layout/components/rail-nav-item";
import useAfterFirstPaint from "@/hooks/use-after-first-paint";
import { isNativeShell, notifyNative, setNativeBadge } from "@/lib/native/bridge";

import useNotificationInbox from "../hooks/use-notification-inbox";
import { findNewArrivals, nativeAlertOptions, pickAlertArrival, wantedArrivals } from "../lib/new-arrivals";
import useNotificationHeadline, { useNotificationSubject } from "../lib/notification-labels";
import NotificationList from "./notification-list";

/** Items the popover lists; the full history is on the home page. */
const POPOVER_ITEMS = 15;

/**
 * The bell in the app sidebar: unread badge, a popover inbox, and the
 * announcements for new arrivals — a polite live region for screen readers,
 * plus a system notification from the native shell (a no-op in the browser).
 * In the desktop shell it also keeps the dock badge at the number of chats
 * that wait for the person.
 *
 * The inbox query is live, so it costs a subscription; it waits until after
 * first paint, like the sidebar's admin link.
 */
const NotificationBell: FC<{ className?: string }> = ({ className }) => {
    const { t } = useLingui();
    const headline = useNotificationHeadline();
    const subject = useNotificationSubject();
    const afterFirstPaint = useAfterFirstPaint();
    const { items, loaded, markAllRead, markAllReadPending, markRead, unreadCount } = useNotificationInbox({ enabled: afterFirstPaint });
    const [open, setOpen] = useState(false);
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
    // a bell too, and that must not zero the main window's count.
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

    const badge = unreadCount > 99 ? "99+" : String(unreadCount);
    const label = unreadCount > 0 ? t`Notifications, ${badge} unread` : t`Notifications`;

    return (
        <>
            <Popover onOpenChange={setOpen} open={open}>
                <PopoverTrigger
                    render={
                        <button
                            aria-label={label}
                            className={cn(
                                "group text-muted-foreground hover:bg-surface-row-hover hover:text-foreground relative flex size-10 items-center justify-center rounded-[10px] transition-colors duration-150",
                                open && "bg-surface-row-active surface-hairline [--hairline-color:var(--surface-edge)] text-foreground",
                                className,
                            )}
                            type="button"
                        />
                    }
                >
                    <Bell aria-hidden="true" className={RAIL_ICON} strokeWidth={1.5} />
                    {unreadCount > 0 && (
                        <span
                            aria-hidden="true"
                            className="bg-destructive text-background absolute top-0 right-0 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-semibold tabular-nums"
                        >
                            {badge}
                        </span>
                    )}
                </PopoverTrigger>
                <PopoverContent align="end" className="w-[22rem] p-0" side="right" sideOffset={8}>
                    <div className="border-border/50 flex items-center justify-between gap-2 border-b px-3 py-2">
                        <PopoverTitle className="text-sm font-semibold">{t`Notifications`}</PopoverTitle>
                        <Button
                            disabled={unreadCount === 0 || markAllReadPending}
                            onClick={() => {
                                // A failed batch leaves the rest unread, which the live inbox shows.
                                markAllRead().catch(() => {});
                            }}
                            size="sm"
                            variant="ghost"
                        >
                            {t`Mark all read`}
                        </Button>
                    </div>
                    <ScrollArea className="max-h-[26rem]">
                        <NotificationList
                            items={items.slice(0, POPOVER_ITEMS)}
                            onOpen={(item) => {
                                if (!item.read) {
                                    markRead(item._id);
                                }

                                setOpen(false);
                            }}
                        />
                    </ScrollArea>
                    <div className="border-border/50 border-t px-3 py-2 text-right">
                        <Link className="text-primary-text text-xs font-medium hover:underline" onClick={() => setOpen(false)} to="/dashboard">
                            {t`Open home`}
                        </Link>
                    </div>
                </PopoverContent>
            </Popover>
            <span aria-live="polite" className="sr-only" role="status">
                {announcement}
            </span>
        </>
    );
};

export default NotificationBell;
