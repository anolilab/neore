"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { MODEL_LOOKUP } from "@neore/ai/models";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@neore/ui/components/tabs";
import { ToggleGroup, ToggleGroupItem } from "@neore/ui/components/toggle-group";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";
import { useState } from "react";

import UsageProjectBreakdown from "@/features/settings/components/chat/usage-project-breakdown";
import UsageSkillBreakdown from "@/features/settings/components/chat/usage-skill-breakdown";
import { useUsageBackfill } from "@/features/settings/hooks/use-usage-backfill";

import { useAgentUsage } from "../hooks/use-agent-usage";
import { usePickedUsage } from "../hooks/use-picked-usage";
import { useUsageByDay } from "../hooks/use-usage-by-day";
import { firstDayOf, formatDay, formatPercent } from "../lib/format";
import type { ModelInfo, UsageDayModel, UsageMetric } from "../lib/usage-series";
import type { UsageView } from "../lib/usage-view";
import { shownViewOf, usageViewOf } from "../lib/usage-view";
import UsageAgentsTab from "./usage-agents-tab";
import UsageChart from "./usage-chart";
import UsageFailed from "./usage-failed";
import UsageLimitsTab from "./usage-limits-tab";
import UsageLoading from "./usage-loading";
import UsageModels from "./usage-models";
import UsageSection from "./usage-section";

const PERIODS = [7, 30, 90] as const;

type Period = (typeof PERIODS)[number];

/** A tab with a height of its own: on a narrow phone the longest names of the four take a second line, which the list grows by. */
const TAB = "h-6.5";

/** From ten times as much on a comparison says little but that the period before was all but empty. */
const MOST_CHANGE = 9;

const resolveModel = (modelId: string): ModelInfo => {
    const definition = MODEL_LOOKUP.get(modelId);

    return { maker: definition?.displayProvider, name: definition?.name };
};

interface OverviewProps {
    /** What the period before used, up to the same time of day; absent when it is no longer kept. */
    before?: { costMicrodollars: number; tokens: number };
    days: Period;
    metric: UsageMetric;
    rows: UsageDayModel[];
    today: string;
}

/** How a total compares with the period of `days` days before it, in words; nothing without anything to compare it with. */
const useComparison = (total: number, before: number, days: Period): string | undefined => {
    const { i18n, t } = useLingui();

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
const Overview: FC<OverviewProps> = ({ before, days, metric, rows, today }) => {
    const { t } = useLingui();
    const { buckets, models, onPick, period, picked, series } = usePickedUsage(rows, { days, metric, resolve: resolveModel, today });
    const comparison = useComparison(series.total, (metric === "cost" ? before?.costMicrodollars : before?.tokens) ?? 0, days);
    /* eslint-disable no-restricted-syntax -- not a conversion to a string: a bare `plural()` compiles to the global i18n, which this app never activates */
    const requests =
        metric === "cost"
            ? t`${plural(series.requests, { one: "in # request", other: "in # requests" })}`
            : t`${plural(series.requests, { one: "tokens in # request", other: "tokens in # requests" })}`;
    /* eslint-enable no-restricted-syntax */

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
            <UsageChart
                buckets={buckets}
                metric={metric}
                note={[requests, comparison].filter(Boolean).join(" · ")}
                onPick={onPick}
                period={period}
                picked={picked}
                series={series}
            />
            <UsageModels metric={metric} models={models} period={period} />
        </div>
    );
};

/** What stands under the page's title, by tab. */
const Description: FC<{ hasAgents: boolean; view: UsageView | undefined }> = ({ hasAgents, view }) => {
    const { t } = useLingui();

    if (view === "limits") {
        return t`What is left of your limits, and when each one resets`;
    }

    if (view === "cost" || view === "tokens") {
        return (
            <>
                {t`Coding agents on your own plan are not in these figures.`}
                {hasAgents && (
                    <>
                        {" "}
                        <Link className="hover:text-foreground underline underline-offset-4" replace search={{ view: "agents" }} to="/usage">
                            {t`See coding agents`}
                        </Link>
                    </>
                )}
            </>
        );
    }

    return t`What Claude Code and Codex used on your computers, in Neore and outside it`;
};

/** The usage page: what was spent and used over 7, 30 or 90 days, who it went to, and where. */
const UsagePage: FC<{ onViewChange: (view: UsageView) => void; view: UsageView }> = ({ onViewChange, view: wanted }) => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";
    const [days, setDays] = useState<Period>(30);
    const { backfilling } = useUsageBackfill();
    const query = useUsageByDay(days);
    const { data } = query;
    const agents = useAgentUsage(days, wanted === "agents");
    const view = shownViewOf(wanted, agents.reports);
    const isModels = view === "cost" || view === "tokens";
    const shown = view === "agents" ? { rows: agents.data?.rows ?? [], today: agents.today } : data;
    const first = firstDayOf(shown?.rows ?? []);

    return (
        <div className="mx-auto grid w-full max-w-5xl grid-cols-1 gap-8">
            <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
                <div>
                    <h1 className="text-2xl font-semibold tracking-tight">{t`Usage`}</h1>
                    <p className="text-muted-foreground mt-1 text-sm">
                        <Description hasAgents={agents.reports === true} view={view} />
                    </p>
                </div>
                <Link className="text-muted-foreground hover:text-foreground text-sm underline underline-offset-4" to="/dashboard/settings/usage">
                    {t`Budget alerts`}
                </Link>
            </header>

            {/* An address that names the tab of the coding agents waits until it is known whether there is one, so that no other tab opens first. */}
            {view === undefined && <UsageLoading />}
            {view !== undefined && (
                <Tabs onValueChange={(value) => onViewChange(usageViewOf(value))} value={view}>
                    <div className="flex flex-wrap items-center justify-between gap-3">
                        <TabsList className="max-w-full flex-wrap gap-y-0.5 group-data-horizontal/tabs:h-auto">
                            <TabsTrigger className={TAB} value="cost">{t`Cost`}</TabsTrigger>
                            <TabsTrigger className={TAB} value="tokens">{t`Tokens`}</TabsTrigger>
                            {agents.reports && <TabsTrigger className={TAB} value="agents">{t`Coding agents`}</TabsTrigger>}
                            <TabsTrigger className={TAB} value="limits">{t`Limits`}</TabsTrigger>
                        </TabsList>
                        {/* Limits are as they are now: they have no period. */}
                        {view !== "limits" && (
                            <div className="flex items-center gap-3">
                                {first !== undefined && shown?.today !== undefined && (
                                    <span className="text-muted-foreground text-xs">{t`${formatDay(first, locale)} to ${formatDay(shown.today, locale)}`}</span>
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
                                    {query.isPending && <UsageLoading />}
                                    {query.isError && (
                                        <UsageFailed
                                            onRetry={() => {
                                                void query.refetch();
                                            }}
                                        />
                                    )}
                                    {data && <Overview before={data.before} days={days} metric={value} rows={data.rows} today={data.today} />}
                                </>
                            )}
                        </TabsContent>
                    ))}
                    {agents.reports && (
                        <TabsContent className="pt-6 text-sm" value="agents">
                            {view === "agents" && <UsageAgentsTab days={days} usage={agents} />}
                        </TabsContent>
                    )}
                    <TabsContent className="pt-6 text-sm" value="limits">
                        {view === "limits" && <UsageLimitsTab />}
                    </TabsContent>
                </Tabs>
            )}

            {isModels && (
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
