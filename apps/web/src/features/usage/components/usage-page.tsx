"use client";

import { useLingui } from "@lingui/react/macro";
import { MODEL_LOOKUP } from "@neore/ai/models";
import { Button } from "@neore/ui/components/button";
import { Skeleton } from "@neore/ui/components/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@neore/ui/components/tabs";
import { ToggleGroup, ToggleGroupItem } from "@neore/ui/components/toggle-group";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";
import { useMemo, useState } from "react";

import UsageProjectBreakdown from "@/features/settings/components/chat/usage-project-breakdown";
import UsageSkillBreakdown from "@/features/settings/components/chat/usage-skill-breakdown";
import { useUsageBackfill } from "@/features/settings/hooks/use-usage-backfill";
import { referenceNow } from "@/lib/reference-time";

import { useUsageByDay, useUsageOfTwice } from "../hooks/use-usage-by-day";
import { formatDay, formatDayLong, formatPercent } from "../lib/format";
import type { ModelInfo, UsageDayModel, UsageMetric } from "../lib/usage-series";
import { bucketsOf, buildSeries, modelsWithin, valueSum } from "../lib/usage-series";
import type { UsageView } from "../lib/usage-view";
import { usageViewOf } from "../lib/usage-view";
import UsageChart from "./usage-chart";
import UsageLimitsTab from "./usage-limits-tab";
import UsageModels from "./usage-models";
import UsageSection from "./usage-section";

const PERIODS = [7, 30, 90] as const;

type Period = (typeof PERIODS)[number];

/** More columns than this are too thin to read on a phone: a longer window is drawn in weeks. */
const MOST_DAY_COLUMNS = 60;

/** From ten times as much on a comparison says little but that the period before was all but empty. */
const MOST_CHANGE = 9;

const resolveModel = (modelId: string): ModelInfo => {
    const definition = MODEL_LOOKUP.get(modelId);

    return { maker: definition?.displayProvider, name: definition?.name };
};

/** The oldest day with usage, which can be a day before the period's first full one. */
const firstDay = (rows: UsageDayModel[]): string | undefined => rows.map((row) => row.date).toSorted((a, b) => a.localeCompare(b))[0];

const Loading: FC = () => {
    const { t } = useLingui();

    return (
        <div role="status">
            <span className="sr-only">{t`Loading`}</span>
            <Skeleton className="h-9 w-32" />
            <Skeleton className="mt-1 h-5 w-24" />
            <Skeleton className="mt-11 h-56 w-full" />
            <Skeleton className="mt-6 h-2 w-full" />
            <Skeleton className="mt-3.5 h-11 w-full" />
        </div>
    );
};

interface OverviewProps {
    days: Period;
    metric: UsageMetric;
    rows: UsageDayModel[];
    today: string;
}

/** How a total compares with the period of `days` days before it, in words; nothing without anything to compare it with. */
const useComparison = (total: number, days: Period, metric: UsageMetric): string | undefined => {
    const { i18n, t } = useLingui();
    const rows = useUsageOfTwice(days);
    const before = rows === undefined ? 0 : valueSum(rows, metric) - total;

    if (before <= 0) {
        return undefined;
    }

    const change = total / before - 1;
    const percent = formatPercent(Math.abs(change), i18n.locale || "en");

    if (change > MOST_CHANGE) {
        return undefined;
    }

    if (Math.round(Math.abs(change) * 100) === 0) {
        return t`about as much as in the ${days} days before`;
    }

    return change > 0 ? t`${percent} more than in the ${days} days before` : t`${percent} less than in the ${days} days before`;
};

/** The numbers and drawings of one metric over one window. Pointing at a column turns all of them to its days. */
const Overview: FC<OverviewProps> = ({ days, metric, rows, today }) => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";
    const series = useMemo(() => buildSeries(rows, { days, metric, resolve: resolveModel, today }), [rows, days, metric, today]);
    const buckets = useMemo(() => bucketsOf(series, series.days.length > MOST_DAY_COLUMNS ? 7 : 1), [series]);
    const comparison = useComparison(series.total, days, metric);
    const [start, setStart] = useState<string | undefined>();
    const picked = buckets.find((bucket) => bucket.start === start);
    const models = useMemo(
        () => (picked ? modelsWithin(series.models, rows, { end: picked.end, metric, resolve: resolveModel, start: picked.start }) : series.models),
        [metric, picked, rows, series],
    );
    let period: string | undefined;

    if (picked) {
        period = picked.start === picked.end ? formatDayLong(picked.start, locale) : t`${formatDay(picked.start, locale)} to ${formatDay(picked.end, locale)}`;
    }

    if (series.empty) {
        return (
            <div className="text-muted-foreground py-10 text-center text-sm" role="status">
                <p className="text-foreground font-medium">{t`Nothing yet`}</p>
                <p className="mt-1">{t`Your usage shows here after your first reply in this period.`}</p>
            </div>
        );
    }

    return (
        <div className="grid grid-cols-1 gap-8">
            <UsageChart buckets={buckets} comparison={comparison} metric={metric} onPick={setStart} period={period} picked={picked} series={series} />
            <UsageModels metric={metric} models={models} period={period} />
        </div>
    );
};

/** The usage page: what was spent and used over 7, 30 or 90 days, who it went to, and where. */
const UsagePage: FC<{ onViewChange: (view: UsageView) => void; view: UsageView }> = ({ onViewChange, view }) => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";
    const [days, setDays] = useState<Period>(30);
    // Frozen per mount: the window is counted back from the day the page was opened.
    const [now] = useState(referenceNow);
    const today = new Date(now).toISOString().slice(0, 10);
    const { backfilling } = useUsageBackfill();
    const query = useUsageByDay(days);
    const rows = query.data?.rows;

    return (
        <div className="mx-auto grid w-full max-w-5xl grid-cols-1 gap-8">
            <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
                <div>
                    <h1 className="text-2xl font-semibold tracking-tight">{t`Usage`}</h1>
                    <p className="text-muted-foreground mt-1 text-sm">
                        {view === "limits"
                            ? t`What is left of your limits, and when each one resets`
                            : t`Coding agents on your own plan are not in these figures.`}
                    </p>
                </div>
                <Link className="text-muted-foreground hover:text-foreground text-sm underline underline-offset-4" to="/dashboard/settings/usage">
                    {t`Budget alerts`}
                </Link>
            </header>

            <Tabs onValueChange={(value) => onViewChange(usageViewOf(value))} value={view}>
                <div className="flex flex-wrap items-center justify-between gap-3">
                    <TabsList>
                        <TabsTrigger value="cost">{t`Cost`}</TabsTrigger>
                        <TabsTrigger value="tokens">{t`Tokens`}</TabsTrigger>
                        <TabsTrigger value="limits">{t`Limits`}</TabsTrigger>
                    </TabsList>
                    {/* Limits are as they are now: they have no period. */}
                    {view !== "limits" && (
                        <div className="flex items-center gap-3">
                            {rows && rows.length > 0 && (
                                <span className="text-muted-foreground text-xs">
                                    {t`${formatDay(firstDay(rows) ?? today, locale)} to ${formatDay(today, locale)}`}
                                </span>
                            )}
                            <ToggleGroup
                                aria-label={t`Period`}
                                onValueChange={(value) => {
                                    const next = PERIODS.find((period) => String(period) === value?.[0]);

                                    if (next !== undefined) {
                                        setDays(next);
                                    }
                                }}
                                size="sm"
                                value={[String(days)]}
                                variant="outline"
                            >
                                {PERIODS.map((period) => (
                                    <ToggleGroupItem key={period} value={String(period)}>
                                        {t`${period} days`}
                                    </ToggleGroupItem>
                                ))}
                            </ToggleGroup>
                        </div>
                    )}
                </div>

                {(["cost", "tokens"] as const).map((value) => (
                    <TabsContent className="pt-6 text-sm" key={value} value={value}>
                        {view === value && (
                            <>
                                {query.isPending && <Loading />}
                                {query.isError && (
                                    <div className="flex flex-col items-center gap-3 py-10 text-center" role="alert">
                                        <p>{t`Could not load your usage.`}</p>
                                        <Button
                                            onClick={() => {
                                                void query.refetch();
                                            }}
                                            size="sm"
                                            variant="outline"
                                        >
                                            {t`Try again`}
                                        </Button>
                                    </div>
                                )}
                                {rows && <Overview days={days} metric={value} rows={rows} today={today} />}
                            </>
                        )}
                    </TabsContent>
                ))}
                <TabsContent className="pt-6 text-sm" value="limits">
                    {view === "limits" && <UsageLimitsTab />}
                </TabsContent>
            </Tabs>

            {view !== "limits" && (
                <>
                    <UsageSkillBreakdown backfilling={backfilling} days={days} frame={UsageSection} />
                    <UsageProjectBreakdown backfilling={backfilling} days={days} frame={UsageSection} />
                    <p className="text-muted-foreground text-xs">
                        {t`Skills and projects are counted per reply, so they do not add up to the total above, which counts every request.`}
                    </p>
                </>
            )}
        </div>
    );
};

export default UsagePage;
