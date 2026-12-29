"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { FC } from "react";

import { formatPercent, formatValue } from "../lib/format";
import type { MakerKey, UsageMetric, UsageSeries } from "../lib/usage-series";

interface UsageSummaryProps {
    makerName: (key: MakerKey, label: string | undefined) => string;
    metric: UsageMetric;
    series: UsageSeries;
}

/** The window's total, how many requests made it, and what each maker's share of it is. */
const UsageSummary: FC<UsageSummaryProps> = ({ makerName, metric, series }) => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";
    /* eslint-disable no-restricted-syntax -- not a conversion to a string: a bare `plural()` compiles to the global i18n, which this app never activates */
    const caption =
        metric === "cost"
            ? t`${plural(series.requests, { one: "in # request", other: "in # requests" })}`
            : t`${plural(series.requests, { one: "tokens in # request", other: "tokens in # requests" })}`;
    const requestsOf = (count: number): string => t`${plural(count, { one: "# request", other: "# requests" })}`;
    /* eslint-enable no-restricted-syntax */

    return (
        <div className="min-w-0">
            <p className="text-3xl font-semibold tracking-tight tabular-nums">{formatValue(series.total, metric, locale)}</p>
            <p className="text-muted-foreground mt-1 mb-5 text-sm">{caption}</p>
            <ul className="grid gap-3.5">
                {series.makers.map((maker) => (
                    <li className="grid grid-cols-[10px_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-0.5 text-sm" key={maker.key}>
                        <i aria-hidden="true" className="size-2.5 rounded-xs" style={{ background: `var(${maker.token})` }} />
                        <span className="truncate font-medium">{makerName(maker.key, maker.label)}</span>
                        <span className="font-medium tabular-nums">{formatValue(maker.value, metric, locale)}</span>
                        <span className="text-muted-foreground col-start-2 text-xs tabular-nums">{requestsOf(maker.requests)}</span>
                        <span className="text-muted-foreground text-end text-xs tabular-nums">{formatPercent(maker.share, locale)}</span>
                    </li>
                ))}
            </ul>
        </div>
    );
};

export default UsageSummary;
