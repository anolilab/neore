import type { FC } from "react";

import useIsAnonymous from "@/features/auth/hooks/use-is-anonymous";

import NotificationAnnouncer from "./notification-announcer";
import NotificationSheet from "./notification-sheet";

/** What the notifications need beside the rail with the bell, which a phone hides: the announcements and the phone's sheet. Once per page, as the rail. */
const NotificationCenter: FC = () => {
    const { isAnonymous } = useIsAnonymous();

    return isAnonymous ? null : (
        <>
            <NotificationAnnouncer />
            <NotificationSheet />
        </>
    );
};

export default NotificationCenter;
