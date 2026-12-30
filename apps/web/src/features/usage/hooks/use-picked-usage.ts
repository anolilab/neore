import { useLingui } from "@lingui/react/macro";
import { useMemo, useState } from "react";

import { formatDay, formatDayLong } from "../lib/format";
import type { ResolveModel, UsageDayModel, UsageMetric } from "../lib/usage-series";
import { bucketsOf, buildSeries, modelsWithin } from "../lib/usage-series";

/** More columns than this are too thin to read on a phone: a longer window is drawn in weeks. */
const MOST_DAY_COLUMNS = 60;

interface PickedUsageOptions {
    days: number;
    metric: UsageMetric;
    resolve: ResolveModel;
    today: string;
}

/** What the chart and the list of models draw of some rows. Picking a column turns the models to its days, which `period` words. */
export const usePickedUsage = (rows: UsageDayModel[], { days, metric, resolve, today }: PickedUsageOptions) => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";
    const series = useMemo(() => buildSeries(rows, { days, metric, resolve, today }), [rows, days, metric, resolve, today]);
    const buckets = useMemo(() => bucketsOf(series, series.days.length > MOST_DAY_COLUMNS ? 7 : 1), [series]);
    const [start, setStart] = useState<string | undefined>();
    const picked = buckets.find((bucket) => bucket.start === start);
    const models = useMemo(
        () => (picked ? modelsWithin(series.models, rows, { end: picked.end, metric, resolve, start: picked.start }) : series.models),
        [metric, picked, resolve, rows, series],
    );
    let period: string | undefined;

    if (picked) {
        period = picked.start === picked.end ? formatDayLong(picked.start, locale) : t`${formatDay(picked.start, locale)} to ${formatDay(picked.end, locale)}`;
    }

    return { buckets, models, onPick: setStart, period, picked, series };
};
