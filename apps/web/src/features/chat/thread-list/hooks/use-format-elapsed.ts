import { useLingui } from "@lingui/react/macro";

import type { Elapsed } from "../lib/elapsed";

const shortDateFormats = new Map<string, Intl.DateTimeFormat>();

/** One formatter per locale for the "older than a week" date, shared by every row instead of built on each render. */
const shortDateFormat = (locale: string): Intl.DateTimeFormat => {
    let format = shortDateFormats.get(locale);

    if (!format) {
        format = new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" });
        shortDateFormats.set(locale, format);
    }

    return format;
};

/** Words the short form a chat's time shows: now, 5m, 2h, 3d, then the date. */
export const useFormatElapsed = (): ((elapsed: Elapsed) => string) => {
    const { i18n, t } = useLingui();

    return (elapsed) => {
        switch (elapsed.kind) {
            case "date": {
                return shortDateFormat(i18n.locale).format(elapsed.value);
            }
            case "day": {
                const days = elapsed.value;

                return t`${days}d`;
            }
            case "hour": {
                const hours = elapsed.value;

                return t`${hours}h`;
            }
            case "minute": {
                const minutes = elapsed.value;

                return t`${minutes}m`;
            }
            default: {
                return t`now`;
            }
        }
    };
};
