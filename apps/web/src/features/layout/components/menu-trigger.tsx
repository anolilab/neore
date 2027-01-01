import { useLingui } from "@lingui/react/macro";
import { SidebarTrigger } from "@neore/ui/components/sidebar";
import cn from "@neore/ui/utils/cn";
import type { FC } from "react";

import UnreadBadge from "@/features/notifications/components/unread-badge";
import useUnreadNotifications from "@/features/notifications/hooks/use-unread-notifications";

/** The chat header's button for the menu on a phone, with the number of unread notifications, which the hidden rail's bell shows on a computer. */
const MenuTrigger: FC<{ className?: string }> = ({ className }) => {
    const { t } = useLingui();
    const { badge, label } = useUnreadNotifications();

    return (
        <span className={cn("relative inline-flex shrink-0", className)}>
            <SidebarTrigger
                // The finger's area is wider than the button, so the header keeps its place for the title.
                className="pointer-coarse:after:absolute pointer-coarse:after:-inset-2.5"
                data-menu-button=""
                label={badge === undefined ? t`Toggle chat list` : `${t`Toggle chat list`}. ${label}`}
                name="left"
            />
            <UnreadBadge badge={badge} className="pointer-events-none absolute -end-2 -top-2" />
        </span>
    );
};

export default MenuTrigger;
