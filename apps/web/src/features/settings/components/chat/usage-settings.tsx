"use client";

import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import { api } from "@neore/backend/api";
import { Badge } from "@neore/ui/components/badge";
import { Button } from "@neore/ui/components/button";
import { Heading, HeadingSection } from "@neore/ui/components/heading";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@neore/ui/components/select";
import { Skeleton } from "@neore/ui/components/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@neore/ui/components/table";
import { formatDateTime, formatNumber } from "@neore/ui/utils/locale-format";
import {
    BellIcon,
    BellSlashIcon,
    BrainIcon,
    CaretDownIcon,
    CaretRightIcon,
    CircleNotchIcon,
    CurrencyDollarIcon,
    LightningIcon,
    PulseIcon,
    TrashIcon,
    TrendUpIcon,
    WarningCircleIcon,
} from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { FC } from "react";
import { useId, useState } from "react";
import { toast } from "sonner";

import SettingsCard from "@/components/settings/settings-card";
import { useAction } from "@/lib/lunora/crpc";

import { useActivityDaysQuery } from "../../hooks/use-activity-days";
import { useUsageBackfill } from "../../hooks/use-usage-backfill";
import { periodStart, thinkingSince } from "../../lib/usage-activity";
import UsageActivityHeatmap from "./usage-activity-heatmap";
import UsageLimits from "./usage-limits";
import UsageProjectBreakdown from "./usage-project-breakdown";
import UsageSkillBreakdown from "./usage-skill-breakdown";

// ── Types ─────────────────────────────────────────────────────────────────────

type Metric = "daily_cost" | "monthly_cost" | "request_count" | "token_count";
type Period = "hour" | "day" | "month";
type RuleAction = "notify" | "block" | "notify_and_block";

interface NotificationRule {
    action: RuleAction;
    createdAt: string;
    id: string;
    isActive: boolean;
    lastTriggeredAt: string | null;
    metric: Metric;
    modelFilter: string | null;
    name: string;
    period: Period;
    threshold: number;
}

interface UsageSummary {
    byModel: Record<string, { cost: number; requests: number; tokens: number }>;
    dailyBreakdown: {
        completionTokens: number;
        costMicrodollars: number;
        date: string;
        promptTokens: number;
        requestCount: number;
    }[];
    period: string;
    totalCompletionTokens: number;
    totalCostMicrodollars: number;
    totalPromptTokens: number;
    totalRequests: number;
}

type UsageDailyEntry = UsageSummary["dailyBreakdown"][number];

// ── Helpers ───────────────────────────────────────────────────────────────────

const formatCost = (microdollars: number): string => {
    if (microdollars === 0) return "$0.00";

    const dollars = microdollars / 1_000_000;

    // Two significant digits ("$0.0015"), as the activity heatmap words it — a
    // millidollar "m" suffix read as millions.
    if (dollars < 0.01) return `$${dollars.toPrecision(2)}`;

    return `$${dollars.toFixed(4)}`;
};

const formatTokens = (n: number): string => {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;

    if (n >= 1000) return `${(n / 1000).toFixed(1)}K`;

    return String(n);
};

const METRIC_LABELS: Record<Metric, MessageDescriptor> = {
    daily_cost: msg`Daily cost (microdollars)`,
    monthly_cost: msg`Monthly cost (microdollars)`,
    request_count: msg`Request count`,
    token_count: msg`Token count`,
};

const PERIOD_LABELS: Record<Period, MessageDescriptor> = {
    day: msg`Day`,
    hour: msg`Hour`,
    month: msg`Month`,
};

const ACTION_LABELS: Record<RuleAction, MessageDescriptor> = {
    block: msg`Block requests`,
    notify: msg`Notify only`,
    notify_and_block: msg`Notify + block`,
};

const ACTION_VARIANTS: Record<RuleAction, "default" | "secondary" | "destructive"> = {
    block: "destructive",
    notify: "secondary",
    notify_and_block: "destructive",
};

const EMPTY_FORM = {
    action: "notify" as RuleAction,
    metric: "monthly_cost" as Metric,
    modelFilter: "",
    name: "",
    period: "month" as Period,
    threshold: 10_000_000, // $10 in microdollars
};

// ── Overview Card ─────────────────────────────────────────────────────────────

interface OverviewCardProps {
    icon: React.ReactNode;
    label: string;
    value: string | null;
}

const OverviewCard: FC<OverviewCardProps> = ({ icon, label, value }) => (
    <div className="px-4 py-4 first:ps-0 md:first:ps-0">
        <div className="text-muted-foreground flex items-center gap-1.5 text-xs">
            {icon}
            {label}
        </div>
        <div className="mt-1 text-2xl font-semibold">{value === null ? <Skeleton className="h-7 w-24" /> : value}</div>
    </div>
);

// ── Main Component ────────────────────────────────────────────────────────────

const UsageSettings: FC = () => {
    const { i18n, t } = useLingui();
    const [days, setDays] = useState<7 | 30 | 90>(30);
    const periodLabelId = useId();
    const periodTriggerId = useId();
    const { backfilling } = useUsageBackfill();
    const [showCreateForm, setShowCreateForm] = useState(false);
    const [formData, setFormData] = useState(EMPTY_FORM);
    const [showDailyBreakdown, setShowDailyBreakdown] = useState(false);

    // ── Data fetching ──────────────────────────────────────────────────────────

    const fetchUsage = useAction(api.saas.usage_functions.getMyUsage);
    const fetchRules = useAction(api.saas.usage_functions.listMyNotificationRules);
    const createRuleAction = useAction(api.saas.usage_functions.createMyNotificationRule);
    const deleteRuleAction = useAction(api.saas.usage_functions.deleteMyNotificationRule);

    const {
        data: usage,
        error: usageError,
        isPending: usagePending,
    } = useQuery({
        queryFn: () => fetchUsage({ days }),
        queryKey: ["usage", "my", days],
        refetchInterval: 5 * 60_000, // 5 min
        retry: 1,
        staleTime: 2 * 60_000,
    });
    // The gateway's figures above have no thinking part; the recorded replies do. Unset while no model reported one, or the read failed
    // (the heatmap under this says so).
    const { failed: daysFailed, query: daysQuery, today } = useActivityDaysQuery();
    const { data: activity, isPending: activityPending } = useQuery(daysQuery);
    const thinkingTokens = today === undefined ? undefined : thinkingSince(activity?.days ?? [], periodStart(today, days));
    const thinkingLabel = thinkingTokens === undefined ? "—" : formatTokens(thinkingTokens);
    const totalRequests = usage ? formatNumber(usage.totalRequests, i18n.locale) : "—";

    const {
        data: rules,
        isPending: rulesPending,
        refetch: refetchRules,
    } = useQuery({
        queryFn: () => fetchRules({}),
        queryKey: ["usage", "notification-rules"],
        retry: 1,
        staleTime: 30_000,
    });

    // ── Rule actions ───────────────────────────────────────────────────────────

    const [creatingRule, setCreatingRule] = useState(false);
    const [deletingRuleId, setDeletingRuleId] = useState<null | string>(null);

    const handleCreateRule = async () => {
        if (!formData.name.trim()) {
            toast.error(t`Rule name is required`);

            return;
        }

        setCreatingRule(true);

        const modelFilter = formData.modelFilter.trim() || undefined;

        try {
            await createRuleAction({
                action: formData.action,
                metric: formData.metric,
                modelFilter,
                name: formData.name.trim(),
                period: formData.period,
                threshold: formData.threshold,
            });
            toast.success(t`Budget alert created`);
            setShowCreateForm(false);
            setFormData(EMPTY_FORM);
            void refetchRules();
        } catch {
            toast.error(t`Failed to create budget alert`);
        }

        setCreatingRule(false);
    };

    const handleDeleteRule = async (ruleId: string) => {
        setDeletingRuleId(ruleId);

        try {
            await deleteRuleAction({ ruleId });
            toast.success(t`Budget alert deleted`);
            void refetchRules();
        } catch {
            toast.error(t`Failed to delete budget alert`);
        }

        setDeletingRuleId(null);
    };

    // ── Render ─────────────────────────────────────────────────────────────────

    const modelEntries = Object.entries(usage?.byModel ?? {}).toSorted((a, b) => b[1].cost - a[1].cost);
    const maxDailyCost = Math.max(...(usage?.dailyBreakdown ?? []).map((d: UsageDailyEntry) => d.costMicrodollars), 1);

    return (
        <div className="space-y-6">
            <div className="flex items-center justify-between gap-3 px-1">
                <div>
                    <Heading className="text-[15px] font-semibold">{t`Usage & Cost`}</Heading>
                    <p className="text-muted-foreground text-sm">{t`Track your LLM token usage, cost, and set budget alerts`}</p>
                    <Link className="text-muted-foreground hover:text-foreground text-sm underline underline-offset-4" to="/usage">
                        {t`See your usage over time`}
                    </Link>
                </div>

                <span className="sr-only" id={periodLabelId}>
                    {t`Period`}
                </span>
                <Select
                    items={{ "30": t`Last 30 days`, "7": t`Last 7 days`, "90": t`Last 90 days` }}
                    onValueChange={(v) => v && setDays(Number(v) as 7 | 30 | 90)}
                    value={String(days)}
                >
                    {/* Named "Period" plus the shown value, so the name holds the visible text even before the value renders. */}
                    <SelectTrigger aria-labelledby={`${periodLabelId} ${periodTriggerId}`} className="w-[150px]" id={periodTriggerId}>
                        <SelectValue>
                            {(value: string | null) => {
                                if (value === "7") {
                                    return t`Last 7 days`;
                                }

                                return value === "90" ? t`Last 90 days` : t`Last 30 days`;
                            }}
                        </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                        <SelectItem value="7">{t`Last 7 days`}</SelectItem>
                        <SelectItem value="30">{t`Last 30 days`}</SelectItem>
                        <SelectItem value="90">{t`Last 90 days`}</SelectItem>
                    </SelectContent>
                </Select>
            </div>

            <HeadingSection>
                <SettingsCard>
                    {usageError && (
                        <p className="text-destructive py-3 text-sm" role="alert">
                            {t`Failed to load usage data. Ensure the LLM Gateway is running and reachable.`}
                        </p>
                    )}

                    {/* Overview stats */}
                    <div className="divide-border/50 grid grid-cols-2 gap-y-px md:grid-cols-5 md:divide-x">
                        <OverviewCard
                            icon={<TrendUpIcon aria-hidden="true" className="size-4" />}
                            label={t`Requests`}
                            value={usagePending ? null : totalRequests}
                        />
                        <OverviewCard
                            icon={<CurrencyDollarIcon aria-hidden="true" className="size-4" />}
                            label={t`Total Cost`}
                            value={usagePending ? null : formatCost(usage?.totalCostMicrodollars ?? 0)}
                        />
                        <OverviewCard
                            icon={<PulseIcon aria-hidden="true" className="size-4" />}
                            label={t`Prompt Tokens`}
                            value={usagePending ? null : formatTokens(usage?.totalPromptTokens ?? 0)}
                        />
                        <OverviewCard
                            icon={<LightningIcon aria-hidden="true" className="size-4" />}
                            label={t`Completion Tokens`}
                            value={usagePending ? null : formatTokens(usage?.totalCompletionTokens ?? 0)}
                        />
                        <OverviewCard
                            icon={<BrainIcon aria-hidden="true" className="size-4" />}
                            label={t`Thinking Tokens`}
                            value={activityPending && !daysFailed ? null : thinkingLabel}
                        />
                    </div>
                    <p className="text-muted-foreground pb-3 text-xs">
                        {t`Thinking tokens are part of the completion tokens. They count only replies whose model reports them.`}
                    </p>
                </SettingsCard>

                <UsageLimits />

                {/* Activity heatmap (last 53 weeks, independent of the period selector) */}
                <UsageActivityHeatmap backfilling={backfilling} />

                {/* Model breakdown */}
                <SettingsCard description={t`Token usage and cost breakdown per model for the selected period`} title={t`Cost by Model`}>
                    <div className="py-3">
                        {usagePending && (
                            <div className="space-y-2">
                                {[1, 2, 3].map((i) => (
                                    <Skeleton className="h-10 w-full" key={i} />
                                ))}
                            </div>
                        )}
                        {!usagePending && modelEntries.length === 0 && (
                            <p className="text-muted-foreground py-4 text-center text-sm">{t`No usage data for this period.`}</p>
                        )}
                        {!usagePending && modelEntries.length > 0 && (
                            <Table>
                                <TableHeader>
                                    <TableRow>
                                        <TableHead>{t`Model`}</TableHead>
                                        <TableHead className="text-right">{t`Requests`}</TableHead>
                                        <TableHead className="text-right">{t`Tokens`}</TableHead>
                                        <TableHead className="text-right">{t`Cost`}</TableHead>
                                    </TableRow>
                                </TableHeader>
                                <TableBody>
                                    {modelEntries.map(([modelId, stats]) => (
                                        <TableRow key={modelId}>
                                            <TableCell className="font-medium">{modelId}</TableCell>
                                            <TableCell className="text-right">{formatNumber(stats.requests, i18n.locale)}</TableCell>
                                            <TableCell className="text-right">{formatTokens(stats.tokens)}</TableCell>
                                            <TableCell className="text-right">{formatCost(stats.cost)}</TableCell>
                                        </TableRow>
                                    ))}
                                </TableBody>
                            </Table>
                        )}
                    </div>
                </SettingsCard>

                {/* Skill / agent breakdown */}
                <UsageSkillBreakdown backfilling={backfilling} days={days} />

                {/* Project breakdown: the caller's own projects */}
                <UsageProjectBreakdown backfilling={backfilling} days={days} />

                {/* Daily cost trend */}
                <SettingsCard description={t`Daily spend and request volume`} title={t`Daily Cost Trend`}>
                    <div className="flex justify-end pt-3">
                        <Button
                            aria-expanded={showDailyBreakdown}
                            aria-label={showDailyBreakdown ? t`Collapse daily trend` : t`Expand daily trend`}
                            onClick={() => setShowDailyBreakdown((v) => !v)}
                            size="sm"
                            variant="ghost"
                        >
                            {showDailyBreakdown ? (
                                <CaretDownIcon aria-hidden="true" className="size-4" />
                            ) : (
                                <CaretRightIcon aria-hidden="true" className="size-4" />
                            )}
                        </Button>
                    </div>
                    {showDailyBreakdown && (
                        <div className="py-3">
                            {usagePending && (
                                <div className="flex gap-1">
                                    {[1, 2, 3, 4, 5, 6, 7].map((i) => (
                                        <Skeleton className="flex-1" key={i} style={{ height: `${30 + i * 8}px` }} />
                                    ))}
                                </div>
                            )}
                            {!usagePending && usage !== undefined && usage.dailyBreakdown.length > 0 && (
                                <div className="space-y-2">
                                    {usage.dailyBreakdown.map((day: UsageDailyEntry) => {
                                        const pct = (day.costMicrodollars / maxDailyCost) * 100;
                                        const requestCount = formatNumber(day.requestCount, i18n.locale);

                                        return (
                                            <div className="flex items-center gap-3 text-sm" key={day.date}>
                                                <span className="text-muted-foreground w-24 shrink-0 text-xs">{day.date}</span>
                                                <div className="bg-muted relative flex-1 overflow-hidden rounded">
                                                    <div className="bg-primary/60 h-6 transition-[width]" style={{ width: `${pct}%` }} />
                                                    <span className="absolute inset-0 flex items-center px-2 text-xs font-medium">
                                                        {formatCost(day.costMicrodollars)}
                                                    </span>
                                                </div>
                                                <span className="text-muted-foreground w-20 shrink-0 text-right text-xs">{t`${requestCount} req`}</span>
                                            </div>
                                        );
                                    })}
                                </div>
                            )}
                            {!usagePending && !usage?.dailyBreakdown.length && (
                                <p className="text-muted-foreground py-4 text-center text-sm">{t`No daily data for this period.`}</p>
                            )}
                        </div>
                    )}
                </SettingsCard>

                {/* Budget Alerts */}
                <SettingsCard
                    action={() => setShowCreateForm((v) => !v)}
                    actionLabel={t`Add Alert`}
                    description={t`Get notified or block requests when usage thresholds are reached`}
                    title={t`Budget Alerts`}
                >
                    {/* Create form */}
                    {showCreateForm && (
                        <div className="space-y-4 py-3">
                            <div>
                                <Heading className="text-sm font-medium" fallbackLevel={3}>{t`New Budget Alert`}</Heading>
                                <p className="text-muted-foreground text-xs">{t`Trigger a notification or block when a usage metric exceeds a threshold`}</p>
                            </div>
                            <div className="space-y-1.5">
                                <Label htmlFor="alert-name">{t`Name`}</Label>
                                <Input
                                    id="alert-name"
                                    maxLength={80}
                                    onChange={(e) =>
                                        setFormData((f) => {
                                            return { ...f, name: e.target.value };
                                        })
                                    }
                                    placeholder={t`e.g. Monthly $10 limit`}
                                    value={formData.name}
                                />
                            </div>

                            <div className="grid grid-cols-2 gap-4">
                                <div className="space-y-1.5">
                                    <Label htmlFor="alert-metric">{t`Metric`}</Label>
                                    <Select
                                        items={(Object.entries(METRIC_LABELS) as [Metric, MessageDescriptor][]).map(([value, label]) => {
                                            return { label: i18n._(label), value };
                                        })}
                                        onValueChange={(v) =>
                                            v &&
                                            setFormData((f) => {
                                                return { ...f, metric: v as Metric };
                                            })
                                        }
                                        value={formData.metric}
                                    >
                                        <SelectTrigger id="alert-metric">
                                            <SelectValue />
                                        </SelectTrigger>
                                        <SelectContent>
                                            {(Object.entries(METRIC_LABELS) as [Metric, MessageDescriptor][]).map(([value, label]) => (
                                                <SelectItem key={value} value={value}>
                                                    {i18n._(label)}
                                                </SelectItem>
                                            ))}
                                        </SelectContent>
                                    </Select>
                                </div>

                                <div className="space-y-1.5">
                                    <Label htmlFor="alert-period">{t`Period`}</Label>
                                    <Select
                                        items={(Object.entries(PERIOD_LABELS) as [Period, MessageDescriptor][]).map(([value, label]) => {
                                            return { label: i18n._(label), value };
                                        })}
                                        onValueChange={(v) =>
                                            v &&
                                            setFormData((f) => {
                                                return { ...f, period: v as Period };
                                            })
                                        }
                                        value={formData.period}
                                    >
                                        <SelectTrigger id="alert-period">
                                            <SelectValue />
                                        </SelectTrigger>
                                        <SelectContent>
                                            {(Object.entries(PERIOD_LABELS) as [Period, MessageDescriptor][]).map(([value, label]) => (
                                                <SelectItem key={value} value={value}>
                                                    {i18n._(label)}
                                                </SelectItem>
                                            ))}
                                        </SelectContent>
                                    </Select>
                                </div>
                            </div>

                            <div className="grid grid-cols-2 gap-4">
                                <div className="space-y-1.5">
                                    <Label htmlFor="alert-threshold">
                                        {t`Threshold`}
                                        {(formData.metric === "daily_cost" || formData.metric === "monthly_cost") && (
                                            <span className="text-muted-foreground ml-1 text-xs">{t`(microdollars; 1,000,000 = $1)`}</span>
                                        )}
                                    </Label>
                                    <Input
                                        id="alert-threshold"
                                        min={1}
                                        onChange={(e) =>
                                            setFormData((f) => {
                                                return { ...f, threshold: Number(e.target.value) || 0 };
                                            })
                                        }
                                        type="number"
                                        value={formData.threshold}
                                    />
                                </div>

                                <div className="space-y-1.5">
                                    <Label htmlFor="alert-action">{t`Action`}</Label>
                                    <Select
                                        items={(Object.entries(ACTION_LABELS) as [RuleAction, MessageDescriptor][]).map(([value, label]) => {
                                            return { label: i18n._(label), value };
                                        })}
                                        onValueChange={(v) =>
                                            v &&
                                            setFormData((f) => {
                                                return { ...f, action: v as RuleAction };
                                            })
                                        }
                                        value={formData.action}
                                    >
                                        <SelectTrigger id="alert-action">
                                            <SelectValue />
                                        </SelectTrigger>
                                        <SelectContent>
                                            {(Object.entries(ACTION_LABELS) as [RuleAction, MessageDescriptor][]).map(([value, label]) => (
                                                <SelectItem key={value} value={value}>
                                                    {i18n._(label)}
                                                </SelectItem>
                                            ))}
                                        </SelectContent>
                                    </Select>
                                </div>
                            </div>

                            <div className="space-y-1.5">
                                <Label htmlFor="alert-model-filter">
                                    {t`Model filter`}
                                    <span className="text-muted-foreground ml-1 text-xs">{t`(optional)`}</span>
                                </Label>
                                <Input
                                    id="alert-model-filter"
                                    onChange={(e) =>
                                        setFormData((f) => {
                                            return { ...f, modelFilter: e.target.value };
                                        })
                                    }
                                    placeholder={t`e.g. claude-opus-4 (leave blank for all models)`}
                                    value={formData.modelFilter}
                                />
                            </div>

                            <div className="flex gap-2">
                                <Button
                                    aria-label={t`Save budget alert`}
                                    disabled={creatingRule || !formData.name.trim()}
                                    onClick={() => {
                                        void handleCreateRule();
                                    }}
                                    size="sm"
                                >
                                    {creatingRule && <CircleNotchIcon aria-hidden="true" className="mr-1.5 size-3.5 animate-spin" />}
                                    {t`Save Alert`}
                                </Button>
                                <Button
                                    aria-label={t`Cancel`}
                                    onClick={() => {
                                        setShowCreateForm(false);
                                        setFormData(EMPTY_FORM);
                                    }}
                                    size="sm"
                                    variant="outline"
                                >
                                    {t`Cancel`}
                                </Button>
                            </div>
                        </div>
                    )}

                    {/* Rules list */}
                    {rulesPending && (
                        <div className="space-y-2 py-3">
                            {[1, 2].map((i) => (
                                <Skeleton className="h-16 w-full" key={i} />
                            ))}
                        </div>
                    )}
                    {!rulesPending && rules !== undefined && rules.length > 0 && (
                        <div>
                            {rules.map((rule: NotificationRule) => {
                                const metricLabel = i18n._(METRIC_LABELS[rule.metric]);
                                const threshold =
                                    rule.metric === "daily_cost" || rule.metric === "monthly_cost"
                                        ? formatCost(rule.threshold)
                                        : formatNumber(rule.threshold, i18n.locale);
                                const { modelFilter, name: ruleName } = rule;
                                const lastTriggeredAt = rule.lastTriggeredAt ? formatDateTime(rule.lastTriggeredAt, i18n.locale) : null;
                                let ruleSummary: string;

                                switch (rule.period) {
                                    case "day": {
                                        ruleSummary = t`${metricLabel} > ${threshold} per day`;
                                        break;
                                    }
                                    case "hour": {
                                        ruleSummary = t`${metricLabel} > ${threshold} per hour`;
                                        break;
                                    }
                                    default: {
                                        ruleSummary = t`${metricLabel} > ${threshold} per month`;
                                    }
                                }

                                return (
                                    <div className="border-border/50 flex items-start justify-between gap-4 py-3 not-first:border-t" key={rule.id}>
                                        <div className="flex items-start gap-3">
                                            <BellIcon aria-hidden="true" className="text-muted-foreground mt-0.5 size-4 shrink-0" />
                                            <div>
                                                <div className="flex flex-wrap items-center gap-2">
                                                    <span className="text-sm font-medium">{rule.name}</span>
                                                    <Badge variant={ACTION_VARIANTS[rule.action]}>{i18n._(ACTION_LABELS[rule.action])}</Badge>
                                                </div>
                                                <p className="text-muted-foreground mt-0.5 text-xs">
                                                    {ruleSummary}
                                                    {modelFilter && t` · model: ${modelFilter}`}
                                                </p>
                                                {lastTriggeredAt && (
                                                    <p className="text-muted-foreground mt-0.5 text-xs">
                                                        <WarningCircleIcon aria-hidden="true" className="mr-1 inline size-3" />
                                                        <Trans>Last triggered: {lastTriggeredAt}</Trans>
                                                    </p>
                                                )}
                                            </div>
                                        </div>

                                        <Button
                                            aria-label={t`Delete alert "${ruleName}"`}
                                            className="shrink-0"
                                            disabled={deletingRuleId === rule.id}
                                            onClick={() => {
                                                void handleDeleteRule(rule.id);
                                            }}
                                            size="icon"
                                            variant="ghost"
                                        >
                                            {deletingRuleId === rule.id ? (
                                                <CircleNotchIcon aria-hidden="true" className="size-4 animate-spin" />
                                            ) : (
                                                <TrashIcon aria-hidden="true" className="size-4" />
                                            )}
                                        </Button>
                                    </div>
                                );
                            })}
                        </div>
                    )}
                    {!rulesPending && !rules?.length && (
                        <div className="py-6 text-center">
                            <BellSlashIcon aria-hidden="true" className="text-muted-foreground mx-auto mb-3 size-8" />
                            <p className="text-muted-foreground text-sm">{t`No budget alerts configured.`}</p>
                            <p className="text-muted-foreground mt-1 text-xs">{t`Add an alert above to be notified when your usage crosses a threshold.`}</p>
                        </div>
                    )}
                </SettingsCard>
            </HeadingSection>
        </div>
    );
};

export default UsageSettings;
