import { useLingui } from "@lingui/react/macro";
import type { SlowTime } from "@neore/client-runtime/device-usage";
import { formatDate, formatTime } from "@neore/ui/utils/locale-format";

import { formatLasting } from "../lib/format";

/** The words for a slow time: what ran short and for how long, and when. */
export const useSlowText = (): { titleOf: (slow: SlowTime) => string; whenOf: (slow: SlowTime) => string } => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";
    const clock = (at: number): string => formatTime(at, locale, { hour: "2-digit", minute: "2-digit" });

    return {
        titleOf: ({ from, kind, to }) => {
            if (to === undefined) {
                return kind === "memory" ? t`Memory is almost full` : t`The processor is busy`;
            }

            // Less than a minute is still a minute: it was long enough to be noticed.
            const duration = formatLasting(Math.max(60_000, to - from), locale);

            return kind === "memory" ? t`Memory was almost full for ${duration}` : t`The processor was busy for ${duration}`;
        },
        whenOf: ({ from, to }) => {
            const dayOf = (at: number): string => formatDate(at, locale, { day: "numeric", month: "short", weekday: "short" });
            const day = dayOf(from);
            const start = clock(from);

            if (to === undefined) {
                return t`${day}, ${start} to now`;
            }

            const end = clock(to);
            const endDay = dayOf(to);

            if (endDay !== day) {
                return t`${day}, ${start} to ${endDay}, ${end}`;
            }

            return t`${day}, ${start} to ${end}`;
        },
    };
};
