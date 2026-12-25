"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";

import { waitParts } from "../lib/wait-after-run";

/** Returns a function that words a task's wait after each run, such as "2 hours after each run". */
export const useWaitLabel = (): ((minutes: number) => string) => {
    const { t } = useLingui();

    return (minutes: number): string => {
        const { amount, unit } = waitParts(minutes);

        /* eslint-disable no-restricted-syntax -- the macro compiles these to messages, not string conversions */
        if (unit === "days") {
            return t`${plural(amount, { one: "# day after each run", other: "# days after each run" })}`;
        }

        return unit === "hours"
            ? t`${plural(amount, { one: "# hour after each run", other: "# hours after each run" })}`
            : t`${plural(amount, { one: "# minute after each run", other: "# minutes after each run" })}`;
        /* eslint-enable no-restricted-syntax */
    };
};
