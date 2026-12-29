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

import { useUsageByDay } from "../hooks/use-usage-by-day";
import { formatDay } from "../lib/format";
import type { ModelInfo, UsageDayModel, UsageMetric } from "../lib/usage-series";
import { buildSeries } from "../lib/usage-series";
import UsageChart from "./usage-chart";
import UsageLimitsTab from "./usage-limits-tab";
import UsageModels from "./usage-models";

const PERIODS = [7, 30, 90] as const;

type Period = (typeof PERIODS)[number];

const VIEWS = ["cost", "tokens", "limits"] as const;

type View = (typeof VIEWS)[number];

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

/** The numbers and drawings of one metric over one window. */
const Overview: FC<OverviewProps> = ({ days, metric, rows, today }) => {
    const { t } = useLingui();
    const series = useMemo(() => buildSeries(rows, { days, metric, resolve: resolveModel, today }), [rows, days, metric, today]);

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
            <UsageChart metric={metric} series={series} />
            <UsageModels metric={metric} series={series} />
        </div>
    );
};

/** The usage page: what was spent and used over 7, 30 or 90 days, who it went to, and where. */
const UsagePage: FC = () => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";
    const [view, setView] = useState<View>("cost");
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

            <Tabs onValueChange={(value) => setView(VIEWS.find((candidate) => candidate === value) ?? "cost")} value={view}>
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
                    <UsageSkillBreakdown backfilling={backfilling} days={days} />
                    <UsageProjectBreakdown backfilling={backfilling} days={days} />
                </>
            )}
        </div>
    );
};

export default UsagePage;
