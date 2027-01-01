import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { ScrollArea } from "@neore/ui/components/scroll-area";
import { Link } from "@tanstack/react-router";
import type { FC, ReactNode } from "react";

import useNotificationInbox from "../hooks/use-notification-inbox";
import NotificationList from "./notification-list";

/** Items the panel lists; the full history is on the home page. */
const PANEL_ITEMS = 15;

interface NotificationPanelProps {
    /** At the end of the head row, where what holds the panel has a button to close it. */
    close?: ReactNode;
    listClassName: string;
    /** A notification was opened, or the way to the home page: what holds the panel closes. */
    onDone: () => void;
    title: ReactNode;
}

/** The latest notifications, in the bell's popover on a computer and in a sheet on a phone. Mounted only while it is open. */
const NotificationPanel: FC<NotificationPanelProps> = ({ close, listClassName, onDone, title }) => {
    const { t } = useLingui();
    const { items, markAllRead, markAllReadPending, markRead, unreadCount } = useNotificationInbox();

    return (
        <>
            <div className="border-border/50 flex items-center justify-between gap-2 border-b px-3 py-2">
                {title}
                <div className="flex min-w-0 items-center gap-1">
                    <Button
                        // On a narrow phone a long name takes two lines rather than push the close button out of view.
                        className="min-w-0 shrink pointer-coarse:h-auto pointer-coarse:min-h-11 pointer-coarse:whitespace-normal"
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
                    {close}
                </div>
            </div>
            <ScrollArea className={listClassName}>
                <NotificationList
                    items={items.slice(0, PANEL_ITEMS)}
                    onOpen={(item) => {
                        if (!item.read) {
                            markRead(item._id);
                        }

                        onDone();
                    }}
                />
            </ScrollArea>
            <div className="border-border/50 border-t px-3 py-2 text-right">
                <Link
                    className="text-primary-text text-xs font-medium hover:underline pointer-coarse:inline-flex pointer-coarse:min-h-11 pointer-coarse:items-center"
                    onClick={onDone}
                    to="/dashboard"
                >
                    {t`Open home`}
                </Link>
            </div>
        </>
    );
};

export default NotificationPanel;
