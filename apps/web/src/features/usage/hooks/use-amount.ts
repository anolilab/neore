import { useLingui } from "@lingui/react/macro";

import { formatValue } from "../lib/format";
import type { UsageMetric } from "../lib/usage-series";

/** Words a figure of the page. A cost that some prices are missing from says that it is a floor, or that nothing of it is known. */
export const useAmount = (): ((value: number, metric: UsageMetric, costMissing?: boolean) => string) => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";

    return (value, metric, costMissing = false) => {
        const amount = formatValue(value, metric, locale);

        if (metric === "tokens" || !costMissing) {
            return amount;
        }

        return value > 0 ? t`At least ${amount}` : t`Price unknown`;
    };
};
