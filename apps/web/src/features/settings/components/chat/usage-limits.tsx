"use client";

import { useLingui } from "@lingui/react/macro";
import { Heading } from "@neore/ui/components/heading";
import { Progress, ProgressIndicator, ProgressLabel, ProgressTrack, ProgressValue } from "@neore/ui/components/progress";
import { Skeleton } from "@neore/ui/components/skeleton";
import cn from "@neore/ui/utils/cn";
import { formatNumber } from "@neore/ui/utils/locale-format";
import type { FC } from "react";

import SettingsCard from "@/components/settings/settings-card";

import type { LimitGroup, LimitRow } from "../../hooks/use-usage-limits";
import { useUsageLimits } from "../../hooks/use-usage-limits";

const ALMOST_FULL = 80;

/** One limit: how much of it is used, as a bar and in words, and when it resets. */
const Limit: FC<{ row: LimitRow }> = ({ row: { detail, label, left, resets, state } }) => {
    const { i18n, t } = useLingui();
    const time = resets !== undefined && <p className="text-muted-foreground text-xs">{resets}</p>;

    // Nothing to draw a bar from: a bar with no value reads as one that is still loading.
    if (left === undefined) {
        return (
            <div className="flex flex-col gap-1.5">
                <div className="flex flex-wrap items-baseline justify-between gap-x-4">
                    <p className="text-sm font-medium">{label}</p>
                    <p className="text-muted-foreground text-xs">{state}</p>
                </div>
                {time}
            </div>
        );
    }

    const usedPercent = (1 - left) * 100;
    const percent = formatNumber(1 - left, i18n.locale || "en", { style: "percent" });
    const value = detail ?? state ?? t`${percent} used`;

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

const Group: FC<{ group: LimitGroup }> = ({ group }) => (
    <section aria-label={group.title} className="space-y-3">
        <div>
            <Heading className="text-sm font-medium" fallbackLevel={3}>
                {group.title}
            </Heading>
            {group.note !== undefined && <p className="text-muted-foreground text-xs">{group.note}</p>}
        </div>
        <div className={cn("grid gap-x-8 gap-y-4", group.agent === undefined && group.rows.length > 1 && "sm:grid-cols-2")}>
            {group.rows.map((row) => (
                <Limit key={row.key} row={row} />
            ))}
        </div>
    </section>
);

/** Limits in Usage settings: the same limits as on the usage page (`useUsageLimits`), counted as used. */
const UsageLimits: FC = () => {
    const { t } = useLingui();
    const { agentsFailed, creditsFailed, failed, groups, isUnlimited, noAgentReport, pending } = useUsageLimits();

    return (
        <SettingsCard description={t`What is left of your limits, and when each one resets`} title={t`Limits`}>
            <div className="space-y-6 py-3">
                {failed && (
                    <p className="text-destructive text-sm" role="alert">
                        {t`Could not load your limits.`}
                    </p>
                )}
                {creditsFailed && (
                    <p className="text-destructive text-sm" role="alert">
                        {t`Could not load your credits.`}
                    </p>
                )}
                {isUnlimited && <p className="text-muted-foreground text-sm">{t`Your account has no daily limits.`}</p>}
                {agentsFailed && (
                    <p className="text-destructive text-sm" role="alert">
                        {t`Could not read the limits of your coding agents.`}
                    </p>
                )}
                {groups.map((group) => (
                    <Group group={group} key={group.id} />
                ))}
                {pending && <Skeleton className="h-28 w-full" />}
                {noAgentReport && (
                    <p className="text-muted-foreground text-xs">
                        {t`A coding agent that reports its plan, such as Claude Code or Codex, shows here after its next reply.`}
                    </p>
                )}
            </div>
        </SettingsCard>
    );
};

export default UsageLimits;
