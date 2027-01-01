"use client";

import { useLingui } from "@lingui/react/macro";
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from "@neore/ui/components/popover";
import cn from "@neore/ui/utils/cn";
import { BellIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { useState } from "react";

import { RAIL_ICON } from "@/features/layout/components/rail-nav-item";

import useUnreadNotifications from "../hooks/use-unread-notifications";
import NotificationPanel from "./notification-panel";
import UnreadBadge from "./unread-badge";

/** The bell in the app sidebar: unread badge and a popover inbox. New arrivals are announced by `NotificationAnnouncer`. */
const NotificationBell: FC<{ className?: string }> = ({ className }) => {
    const { t } = useLingui();
    const { badge, label } = useUnreadNotifications();
    const [open, setOpen] = useState(false);

    return (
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
                <BellIcon aria-hidden="true" className={RAIL_ICON} />
                <UnreadBadge badge={badge} className="absolute top-0 right-0" />
            </PopoverTrigger>
            <PopoverContent align="end" className="w-[22rem] p-0" side="right" sideOffset={8}>
                <NotificationPanel
                    listClassName="max-h-[26rem]"
                    onDone={() => setOpen(false)}
                    title={<PopoverTitle className="text-sm font-semibold">{t`Notifications`}</PopoverTitle>}
                />
            </PopoverContent>
        </Popover>
    );
};

export default NotificationBell;
