import { useLingui } from "@lingui/react/macro";

import useIsAnonymous from "@/features/auth/hooks/use-is-anonymous";
import useAfterFirstPaint from "@/hooks/use-after-first-paint";

import useNotificationInbox from "./use-notification-inbox";

/**
 * How many notifications are unread, as every control that says so shows it: `badge` is the number, capped, and absent with nothing
 * unread; `label` is the name of a control that stands for the notifications. A guest has none, and nothing is asked for one.
 */
const useUnreadNotifications = (): { badge: string | undefined; label: string } => {
    const { t } = useLingui();
    const { isAnonymous } = useIsAnonymous();
    const isAfterFirstPaint = useAfterFirstPaint();
    const { unreadCount } = useNotificationInbox({ enabled: isAfterFirstPaint && !isAnonymous });

    if (isAnonymous || unreadCount === 0) {
        return { badge: undefined, label: t`Notifications` };
    }

    const badge = unreadCount > 99 ? "99+" : String(unreadCount);

    return { badge, label: t`Notifications, ${badge} unread` };
};

export default useUnreadNotifications;
