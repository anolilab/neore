import { useLingui } from "@lingui/react/macro";
import useIsHydrated from "@neore/ui/hooks/use-hydrated";
import type { FC } from "react";

import { useUIStateStore } from "@/features/layout/stores/ui-state-store";

import formatMessageTime from "./format-message-time";

/**
 * When a message was created, when Show Timestamps is on. Shown from hydration on: only the browser knows the reader's time zone, and a time
 * the server formatted in its own makes React rebuild the whole page.
 */
const MessageTimestamp: FC<{ createdAt: number }> = ({ createdAt }) => {
    const { i18n } = useLingui();
    const isHydrated = useIsHydrated();
    const showTimestamps = useUIStateStore((state) => state.preferences.showTimestamps);

    // Seeded and local rows can lack a creation time, and formatting NaN throws during render.
    if (!isHydrated || !showTimestamps || !Number.isFinite(createdAt) || createdAt <= 0) {
        return null;
    }

    return (
        <time
            className="text-muted-foreground ml-1 text-xs tabular-nums"
            dateTime={new Date(createdAt).toISOString()}
            title={new Date(createdAt).toLocaleString(i18n.locale)}
        >
            {formatMessageTime(createdAt, i18n.locale)}
        </time>
    );
};

export default MessageTimestamp;
