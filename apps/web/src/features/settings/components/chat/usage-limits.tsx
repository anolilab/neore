"use client";

import { useLingui } from "@lingui/react/macro";
import { Heading } from "@neore/ui/components/heading";
import { Progress, ProgressIndicator, ProgressLabel, ProgressTrack, ProgressValue } from "@neore/ui/components/progress";
import { Skeleton } from "@neore/ui/components/skeleton";
import cn from "@neore/ui/utils/cn";
import { formatDateTime, formatNumber } from "@neore/ui/utils/locale-format";
import type { FC } from "react";

import SettingsCard from "@/components/settings/settings-card";
import type { NativeAgentQuota } from "@/lib/native/agent-quotas";

import { useUsageLimits } from "../../hooks/use-usage-limits";

const ALMOST_FULL = 80;

interface LimitRowProps {
    label: string;
    now: number;
    /** Epoch ms; absent when nothing is used yet, or the agent did not say. */
    resetsAt?: number;
    /** Absent when the source only says whether the limit is reached. */
    usedPercent?: number;
    /** "12 of 20 used", as the row's value reads. */
    value: string;
}

/** One limit: how much of it is used, as a bar and in words, and when it resets. */
const LimitRow: FC<LimitRowProps> = ({ label, now, resetsAt, usedPercent, value }) => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";
    let resets = "";

    if (resetsAt !== undefined) {
        // The day is named only when it is not today.
        const isToday = new Date(resetsAt).toDateString() === new Date(now).toDateString();
        const at = formatDateTime(resetsAt, locale, isToday ? { timeStyle: "short" } : { dateStyle: "medium", timeStyle: "short" });

        resets = t`Resets ${at}`;
    }

    const time = resets !== "" && <p className="text-muted-foreground text-xs">{resets}</p>;

    // Nothing to draw a bar from: a bar with no value reads as one that is still loading.
    if (usedPercent === undefined) {
        return (
            <div className="flex flex-col gap-1.5">
                <div className="flex flex-wrap items-baseline justify-between gap-x-4">
                    <p className="text-sm font-medium">{label}</p>
                    <p className="text-muted-foreground text-xs">{value}</p>
                </div>
                {time}
            </div>
        );
    }

    return (
        <Progress aria-valuetext={value} className="gap-1.5" value={usedPercent}>
            <div className="flex flex-wrap items-baseline justify-between gap-x-4">
                <ProgressLabel>{label}</ProgressLabel>
                <ProgressValue className="text-muted-foreground text-xs">{() => value}</ProgressValue>
            </div>
            <ProgressTrack>
                <ProgressIndicator className={cn(usedPercent >= ALMOST_FULL && "bg-warning", usedPercent >= 100 && "bg-destructive")} />
            </ProgressTrack>
            {time}
        </Progress>
    );
};

/** A coding agent's own plan, as the agent last reported it to the desktop app. */
const AgentQuotaRows: FC<{ now: number; quota: NativeAgentQuota }> = ({ now, quota }) => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";
    const at = formatDateTime(quota.at, locale, { dateStyle: "medium", timeStyle: "short" });
    const states = { exceeded: t`Limit reached`, ok: t`Within the limit`, warning: t`Almost reached` };
    const name = quota.place === undefined ? quota.agentLabel : t`${quota.agentLabel} on ${quota.place}`;

    return (
        <section aria-label={name} className="space-y-3">
            <div>
                <Heading className="text-sm font-medium" fallbackLevel={3}>
                    {name}
                </Heading>
                <p className="text-muted-foreground text-xs">{t`As the agent said on ${at}`}</p>
            </div>
            {quota.pools.flatMap((pool, poolIndex) =>
                pool.meters.map((meter, meterIndex) => {
                    const percent = meter.usedPercent === undefined ? undefined : formatNumber(meter.usedPercent / 100, locale, { style: "percent" });
                    const isReached = meter.status === "exceeded";
                    const used = percent === undefined ? states[meter.status ?? "ok"] : t`${percent} used`;

                    return (
                        <LimitRow
                            // A pool names its windows by label at most, which two can share; their order in one report is fixed.
                            key={`${String(poolIndex)}:${String(meterIndex)}`}
                            label={[pool.label, meter.label].filter((part) => part !== undefined).join(" · ") || t`Plan usage`}
                            now={now}
                            resetsAt={meter.resetsAt}
                            // The agent knows best when its limit is reached, whatever the share it rounds to.
                            usedPercent={isReached && meter.usedPercent !== undefined ? 100 : meter.usedPercent}
                            value={isReached ? states.exceeded : used}
                        />
                    );
                }),
            )}
        </section>
    );
};

/**
 * Limits in Usage settings: today's allowance per kind of message, the credits the active organization gives, and in the desktop app the
 * plan of each coding agent's own account, each with the time it resets.
 */
const UsageLimits: FC = () => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";
    const { agents, balance, daily, hasAgentQuotas, limits, now, organization } = useUsageLimits();

    return (
        <SettingsCard description={t`What is left of your limits, and when each one resets`} title={t`Limits`}>
            <div className="space-y-6 py-3">
                {limits.isPending && <Skeleton className="h-28 w-full" />}
                {limits.isError && (
                    <p className="text-destructive text-sm" role="alert">
                        {t`Could not load your limits.`}
                    </p>
                )}
                {!limits.isPending && !limits.isError && limits.data === null && (
                    <p className="text-muted-foreground text-sm">{t`Your account has no daily limits.`}</p>
                )}
                {daily.length > 0 && (
                    <section aria-label={t`Daily limits`} className="space-y-3">
                        <Heading className="text-sm font-medium" fallbackLevel={3}>
                            {t`Daily limits`}
                        </Heading>
                        <div className="grid gap-x-8 gap-y-4 sm:grid-cols-2">
                            {daily.map(({ capacity, label, remaining, resetsAt }) => {
                                const used = formatNumber(capacity - remaining, locale);
                                const total = formatNumber(capacity, locale);

                                return (
                                    <LimitRow
                                        key={label}
                                        label={label}
                                        now={now}
                                        resetsAt={resetsAt}
                                        usedPercent={((capacity - remaining) / capacity) * 100}
                                        value={t`${used} of ${total} used`}
                                    />
                                );
                            })}
                        </div>
                        <p className="text-muted-foreground text-xs">{t`Daily limits reset once a day, at midnight UTC.`}</p>
                    </section>
                )}
                {balance && organization && (
                    <section aria-label={t`Credits from ${organization.name}`} className="space-y-3">
                        <Heading className="text-sm font-medium" fallbackLevel={3}>
                            {t`Credits from ${organization.name}`}
                        </Heading>
                        <LimitRow
                            label={t`Credits`}
                            now={now}
                            resetsAt={balance.resetAt ?? undefined}
                            usedPercent={balance.effectiveCredits > 0 ? Math.min(100, (balance.usedCredits / balance.effectiveCredits) * 100) : 100}
                            value={t`${formatNumber(balance.usedCredits, locale)} of ${formatNumber(balance.effectiveCredits, locale)} used`}
                        />
                    </section>
                )}
                {agents.isError && (
                    <p className="text-destructive text-sm" role="alert">
                        {t`Could not read the limits of your coding agents.`}
                    </p>
                )}
                {agents.data?.map((quota) => (
                    <AgentQuotaRows key={quota.id} now={now} quota={quota} />
                ))}
                {hasAgentQuotas && agents.data?.length === 0 && (
                    <p className="text-muted-foreground text-xs">
                        {t`A coding agent that reports its plan, such as Claude Code or Codex, shows here after its next reply.`}
                    </p>
                )}
            </div>
        </SettingsCard>
    );
};

export default UsageLimits;
