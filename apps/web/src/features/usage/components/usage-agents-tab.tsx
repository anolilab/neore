"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { ToggleGroup, ToggleGroupItem } from "@neore/ui/components/toggle-group";
import formatTimeAgo from "@neore/ui/utils/relative-time";
import type { FC } from "react";
import { useCallback, useMemo, useState } from "react";

import AgentMark from "@/features/chat/thread-list/agent-mark";

import type { useAgentUsage } from "../hooks/use-agent-usage";
import { useAmount } from "../hooks/use-amount";
import { usePickedUsage } from "../hooks/use-picked-usage";
import type { AgentUsage, AgentUsageRow } from "../lib/agent-usage";
import { agentModelInfo, agentNameOf, toUsageRows } from "../lib/agent-usage";
import { firstDayOf, formatDay } from "../lib/format";
import type { ModelSummary, UsageMetric } from "../lib/usage-series";
import { totalOf } from "../lib/usage-series";
import UsageChart from "./usage-chart";
import UsageFailed from "./usage-failed";
import UsageLoading from "./usage-loading";
import UsageModels from "./usage-models";

/** The value of the choice that is no computer. */
const ALL = "all";

interface FiguresProps {
    days: number;
    metric: UsageMetric;
    today: string;
    usage: AgentUsage;
}

const Figures: FC<FiguresProps> = ({ days, metric, today, usage }) => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";
    const amountOf = useAmount();
    const rows = useMemo(() => toUsageRows(usage.rows), [usage.rows]);
    const resolve = useCallback((modelId: string) => agentModelInfo(modelId, { other: t`Other models`, unknown: t`Unknown model` }), [t]);
    const { buckets, models, onPick, period, picked, series } = usePickedUsage(rows, { days, metric, resolve, today });
    const within = picked ? usage.rows.filter((row) => row.date >= picked.start && row.date <= picked.end) : usage.rows;
    const first = firstDayOf(usage.rows);

    if (first === undefined) {
        return (
            <div className="text-muted-foreground py-10 text-center" role="status">
                <p className="text-foreground font-medium">{t`Nothing in this period`}</p>
                <p className="mt-1">{t`What your coding agents use shows here after the next report of a computer.`}</p>
            </div>
        );
    }

    /* eslint-disable no-restricted-syntax -- not a conversion to a string: a bare `plural()` compiles to the global i18n, which this app never activates */
    const note =
        metric === "cost"
            ? t`${plural(series.requests, { one: "in # answer", other: "in # answers" })}`
            : t`${plural(series.requests, { one: "tokens in # answer", other: "tokens in # answers" })}`;
    /* eslint-enable no-restricted-syntax */
    const originTotal = (origin: AgentUsageRow["origin"]): string => {
        const { costMissing, value } = totalOf(toUsageRows(within.filter((row) => row.origin === origin)), metric);

        return amountOf(value, metric, costMissing);
    };
    const estimate = t`Estimated at list prices, not what you paid.`;
    const cached = amountOf(
        within.reduce((sum, row) => sum + row.cacheRead, 0),
        "tokens",
    );
    const noteOf = (model: ModelSummary) => {
        const agent = agentNameOf(model.id);
        const tokens = amountOf(model.tokens, "tokens");
        // eslint-disable-next-line no-restricted-syntax -- not a conversion to a string: a bare `plural()` compiles to the global i18n, which this app never activates
        const answers = t`${plural(model.requests, { one: "# answer", other: "# answers" })}`;

        return (
            <>
                <AgentMark agentKey={agent} className="me-1 align-[-2px]" isNamed label={agent} />
                {agent}
                {" · "}
                {answers}
                {/* On a wider page the tokens have a column of their own. */}
                {metric === "cost" && (
                    <span className="md:hidden">
                        {" · "}
                        {t`${tokens} tokens`}
                    </span>
                )}
            </>
        );
    };

    return (
        <div className="grid grid-cols-1 gap-8">
            <UsageChart buckets={buckets} metric={metric} note={note} onPick={onPick} period={period} picked={picked} series={series}>
                <p className="text-muted-foreground text-sm">
                    {metric === "cost" ? estimate : t`${cached} of them were read from the cache, which costs little.`}
                </p>
            </UsageChart>
            <dl className="grid grid-cols-[repeat(auto-fit,minmax(8rem,1fr))] gap-x-4 gap-y-3">
                <div>
                    <dt className="text-muted-foreground">{t`In Neore`}</dt>
                    <dd className="text-base font-medium tabular-nums">{originTotal("neore")}</dd>
                </div>
                <div>
                    <dt className="text-muted-foreground">{t`Outside Neore`}</dt>
                    <dd className="text-base font-medium tabular-nums">{originTotal("outside")}</dd>
                </div>
            </dl>
            <UsageModels metric={metric} models={models} noteOf={noteOf} period={period} />
            {/* A wider page has the costs beside the tokens, and they are the same estimate. */}
            {metric === "tokens" && <p className="text-muted-foreground hidden text-xs md:block">{estimate}</p>}
            {usage.truncated && (
                <p className="text-muted-foreground text-xs">{t`Days before ${formatDay(first, locale)} are left out: there is too much to add up at once.`}</p>
            )}
        </div>
    );
};

/** What Claude Code, Codex, Pi and OpenCode used on the person's own computers, also outside Neore: an estimate that is charged to nobody. */
const UsageAgentsTab: FC<{ days: number; usage: ReturnType<typeof useAgentUsage> }> = ({ days, usage }) => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";
    const [metric, setMetric] = useState<UsageMetric>("cost");
    const { computers, data, deviceId, isError, pickComputer, refetch, today } = usage;
    const choices = [
        { label: t`All computers`, value: ALL },
        ...computers.map((computer) => {
            return { label: computer.name, value: computer.deviceId };
        }),
    ];

    return (
        <div className="grid grid-cols-1 gap-6">
            <div className="flex flex-wrap items-center gap-3">
                <ToggleGroup
                    aria-label={t`Figures`}
                    onValueChange={(value) => {
                        const next = value?.[0];

                        if (next === "cost" || next === "tokens") {
                            setMetric(next);
                        }
                    }}
                    size="sm"
                    value={[metric]}
                    variant="outline"
                >
                    <ToggleGroupItem value="cost">{t`Cost`}</ToggleGroupItem>
                    <ToggleGroupItem value="tokens">{t`Tokens`}</ToggleGroupItem>
                </ToggleGroup>
                {computers.length > 1 && (
                    <Select items={choices} onValueChange={(value) => pickComputer(value ?? undefined)} value={deviceId ?? ALL}>
                        <SelectTrigger aria-label={t`Computer`} className="max-w-full min-w-0" size="sm">
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            {choices.map((choice) => (
                                <SelectItem key={choice.value} value={choice.value}>
                                    {choice.label}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                )}
            </div>
            {isError && (
                <UsageFailed
                    onRetry={() => {
                        void refetch();
                    }}
                />
            )}
            {!isError && (data === undefined || today === undefined) && <UsageLoading />}
            {data !== undefined && today !== undefined && <Figures days={days} metric={metric} today={today} usage={data} />}
            <ul className="text-muted-foreground grid gap-1 text-xs wrap-anywhere">
                {computers.map((computer) => {
                    const ago = formatTimeAgo(computer.lastReportAt, locale);

                    return <li key={computer.deviceId}>{t`${computer.name}: last report ${ago}`}</li>;
                })}
            </ul>
        </div>
    );
};

export default UsageAgentsTab;
