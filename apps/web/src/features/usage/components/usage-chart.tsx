"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { Chart } from "@tanstack/charts/react";
import type { FC } from "react";
import { useMemo, useState } from "react";

import { formatDay, formatDayLong, formatPercent, formatValue } from "../lib/format";
import { usageChartDefinition } from "../lib/usage-chart-definition";
import type { MakerKey, UsageMetric, UsageSeries } from "../lib/usage-series";
import { bucketsOf } from "../lib/usage-series";

interface UsageChartProps {
    /** The name of a maker in the reader's language; `undefined` is "other". */
    makerName: (key: MakerKey, label: string | undefined) => string;
    metric: UsageMetric;
    series: UsageSeries;
}

/** More columns than this are too thin to read on a phone: a longer window is drawn in weeks. */
const MOST_DAY_COLUMNS = 60;

/**
 * The window's total, a column per day (or week), and how it splits between makers. Picking a column turns the numbers to that
 * day; a table with every day follows for screen readers.
 */
const UsageChart: FC<UsageChartProps> = ({ makerName, metric, series }) => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";
    const count = series.days.length;
    const weekly = count > MOST_DAY_COLUMNS;
    const buckets = useMemo(() => bucketsOf(series, weekly ? 7 : 1), [series, weekly]);
    const definition = useMemo(() => usageChartDefinition(buckets, metric, locale), [buckets, metric, locale]);
    const [start, setStart] = useState<string | undefined>();
    const picked = buckets.find((bucket) => bucket.start === start);

    const total = picked?.total ?? series.total;
    const makers = series.makers.map((maker) => {
        const value = picked ? (picked.parts.find((part) => part.key === maker.key)?.value ?? 0) : maker.value;

        return { ...maker, name: makerName(maker.key, maker.label), share: total > 0 ? value / total : 0, value };
    });
    /* eslint-disable no-restricted-syntax -- not a conversion to a string: a bare `plural()` compiles to the global i18n, which this app never activates */
    const requests =
        metric === "cost"
            ? t`${plural(series.requests, { one: "in # request", other: "in # requests" })}`
            : t`${plural(series.requests, { one: "tokens in # request", other: "tokens in # requests" })}`;
    /* eslint-enable no-restricted-syntax */
    const perDay = metric === "cost" ? t`Cost per day` : t`Tokens per day`;
    const perWeek = metric === "cost" ? t`Cost per week` : t`Tokens per week`;
    const title = weekly ? perWeek : perDay;
    let period: string | undefined;

    if (picked) {
        period = picked.start === picked.end ? formatDayLong(picked.start, locale) : t`${formatDay(picked.start, locale)} to ${formatDay(picked.end, locale)}`;
    }

    return (
        <div className="min-w-0">
            <p className="text-3xl font-semibold tracking-tight tabular-nums">{formatValue(total, metric, locale)}</p>
            <p className="text-muted-foreground mt-1 text-sm">{period ?? requests}</p>
            <p className="sr-only" role="status">
                {period &&
                    `${period}: ${formatValue(total, metric, locale)} (${makers.map((maker) => `${maker.name} ${formatValue(maker.value, metric, locale)}`).join(", ")})`}
            </p>

            <h2 className="text-muted-foreground mt-6 mb-2 text-xs">{title}</h2>
            {/* Time runs from left to right in every language. */}
            <div dir="ltr">
                <Chart
                    ariaDescription={t`Use the left and right arrow keys to move through the columns.`}
                    ariaLabel={title}
                    className="[&_svg:focus-visible]:outline-ring touch-pan-y tabular-nums [&_svg]:rounded-sm [&_svg]:outline-offset-4 [&_svg:focus-visible]:outline-2 [&_svg:not(:focus-visible)]:outline-none"
                    definition={definition}
                    height={224}
                    initialWidth={960}
                    onFocusChange={(point) => setStart(point?.xValue)}
                />
            </div>

            <div aria-hidden="true" className="mt-6 flex h-2 gap-0.5">
                {makers
                    .filter((maker) => maker.value > 0)
                    .map((maker) => (
                        <i className="min-w-0.5 basis-0 rounded-[2px]" key={maker.key} style={{ background: `var(${maker.token})`, flexGrow: maker.value }} />
                    ))}
                {total === 0 && <i className="bg-foreground/13 grow rounded-[2px]" />}
            </div>
            <ul className="mt-3.5 grid grid-cols-[repeat(auto-fit,minmax(8rem,1fr))] gap-x-4 gap-y-3">
                {makers.map((maker) => (
                    <li key={maker.key}>
                        <span className="text-muted-foreground flex items-center gap-2 text-sm">
                            <i aria-hidden="true" className="size-2 shrink-0 rounded-[2px]" style={{ background: `var(${maker.token})` }} />
                            <span className="truncate">{maker.name}</span>
                        </span>
                        <span className="flex items-baseline gap-1.5 tabular-nums">
                            <span className="text-base font-medium">{formatValue(maker.value, metric, locale)}</span>
                            <span className="text-muted-foreground text-xs">{formatPercent(maker.share, locale)}</span>
                        </span>
                    </li>
                ))}
            </ul>

            <table className="sr-only">
                <caption>
                    {metric === "cost"
                        ? t`Cost per day by maker, ${plural(count, { one: "# day", other: "# days" })}`
                        : t`Tokens per day by maker, ${plural(count, { one: "# day", other: "# days" })}`}
                </caption>
                <thead>
                    <tr>
                        <th scope="col">{t`Day`}</th>
                        {series.stack.map((band) => (
                            <th key={band.key} scope="col">
                                {makers.find((maker) => maker.key === band.key)?.name}
                            </th>
                        ))}
                        <th scope="col">{t`Total`}</th>
                    </tr>
                </thead>
                <tbody>
                    {series.days.map((day, position) => (
                        <tr key={day}>
                            <th scope="row">{formatDayLong(day, locale)}</th>
                            {series.stack.map((band) => (
                                <td key={band.key}>{formatValue(band.values[position] ?? 0, metric, locale)}</td>
                            ))}
                            <td>{formatValue(series.totals[position] ?? 0, metric, locale)}</td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
};

export default UsageChart;
