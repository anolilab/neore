"use client";

import { useLingui } from "@lingui/react/macro";
import { Meter } from "@neore/ui/components/meter";
import { Skeleton } from "@neore/ui/components/skeleton";
import { formatDateTime, formatNumber } from "@neore/ui/utils/locale-format";
import formatTimeAgo from "@neore/ui/utils/relative-time";
import type { FC, ReactNode } from "react";
import { useId } from "react";

import { useUsageLimits } from "@/features/settings/hooks/use-usage-limits";

import { formatPercent } from "../lib/format";
import type { Pace } from "../lib/limit-pace";
import { paceOf } from "../lib/limit-pace";
import { MAKER_FILL } from "../lib/maker-fill";
import { agentToken } from "../lib/usage-series";

/** From this share left on, a bar of ink warns. A maker's colour stays: Anthropic's is too close to the warning's to tell them apart. */
const ALMOST_EMPTY = 0.2;

/** Daily limits run from midnight to midnight, UTC. */
const DAY_MS = 24 * 60 * 60 * 1000;

interface LimitProps {
    /** What the bar counts, in words: "12 of 20 used". */
    detail?: string;
    /** The class of the maker's colour; ink without one. */
    fill?: string;
    label: string;
    /** 0 to 1; absent when the source only says whether the limit is reached. */
    left?: number;
    now: number;
    /** Epoch ms; absent when nothing is used yet, or the agent did not say. */
    resetsAt?: number;
    /** What to say in place of a share. */
    state?: string;
    /** How long the window is that `resetsAt` ends; absent when the agent did not say. */
    windowMs?: number;
}

/** One limit: what is left of it in large, the same as a bar, and when it is full again. */
const Limit: FC<LimitProps> = ({ detail, fill, label, left, now, resetsAt, state, windowMs }) => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";
    const id = useId();
    const percent = formatPercent(left ?? 0, locale);
    const headline = state ?? (left === 0 ? t`Limit reached` : t`${percent} left`);
    const notes = detail === undefined ? [] : [detail];
    // A limit that is reached has no pace any more.
    const pace = left === undefined || left === 0 ? undefined : paceOf(left, now, resetsAt, windowMs);
    const paces: Record<Pace, string> = { ahead: t`Used faster than time passes`, on: t`Used as fast as time passes`, under: t`Used slower than time passes` };

    if (pace) {
        notes.push(paces[pace.pace]);
    }

    if (resetsAt !== undefined) {
        // The day is named only when it is not today.
        const isToday = new Date(resetsAt).toDateString() === new Date(now).toDateString();
        const at = formatDateTime(resetsAt, locale, isToday ? { timeStyle: "short" } : { dateStyle: "medium", timeStyle: "short" });

        notes.push(t`Resets ${at}`, formatTimeAgo(resetsAt, locale, now));
    }

    return (
        <li className="border-border grid items-center gap-x-6 gap-y-2.5 border-t py-4 md:grid-cols-[13rem_minmax(0,1fr)]">
            <div>
                <p className="text-muted-foreground text-sm" id={id}>
                    {label}
                </p>
                <p className="text-xl font-semibold tracking-tight tabular-nums">{headline}</p>
            </div>
            <div className="grid gap-2">
                {left !== undefined && (
                    <div className="relative">
                        <Meter
                            aria-labelledby={id}
                            aria-valuetext={headline}
                            indicatorClassName={fill ?? (left <= ALMOST_EMPTY ? "bg-warning" : "bg-foreground")}
                            value={Math.round(left * 100)}
                        />
                        {pace && (
                            <i
                                aria-hidden="true"
                                className="bg-foreground ring-surface-main pointer-events-none absolute -inset-y-1 -ms-px w-0.5 rounded-full ring-2"
                                data-slot="pace-mark"
                                style={{ insetInlineStart: `clamp(1px, ${String(pace.timeLeft * 100)}%, calc(100% - 1px))` }}
                            />
                        )}
                    </div>
                )}
                {notes.length > 0 && <p className="text-muted-foreground text-xs tabular-nums">{notes.join(" · ")}</p>}
            </div>
        </li>
    );
};

const Group: FC<{ children: ReactNode; note?: string; title: string }> = ({ children, note, title }) => {
    const id = useId();

    return (
        <section aria-labelledby={id}>
            <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-4">
                <h2 className="text-sm font-medium" id={id}>
                    {title}
                </h2>
                {note !== undefined && <p className="text-muted-foreground text-xs">{note}</p>}
            </div>
            <ul>{children}</ul>
        </section>
    );
};

/** What is left of every limit a person has: the plans of their coding agents, the messages of today, and an organization's credits. */
const UsageLimitsTab: FC = () => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";
    const { agents, balance, daily, hasAgentQuotas, limits, now, organization } = useUsageLimits();
    const states = { exceeded: t`Limit reached`, ok: t`Within the limit`, warning: t`Almost reached` };
    const hasMarks =
        daily.some((limit) => limit.resetsAt !== undefined && limit.remaining > 0) ||
        agents.data?.some((quota) => quota.pools.some((pool) => pool.meters.some((meter) => meter.resetsAt !== undefined && meter.windowMs !== undefined)));

    return (
        <div className="grid gap-8">
            {agents.isError && (
                <p className="text-destructive" role="alert">
                    {t`Could not read the limits of your coding agents.`}
                </p>
            )}
            {agents.data?.map((quota) => {
                const at = formatDateTime(quota.at, locale, { dateStyle: "medium", timeStyle: "short" });

                return (
                    <Group
                        key={quota.id}
                        note={t`As the agent said on ${at}`}
                        title={quota.place === undefined ? quota.agentLabel : t`${quota.agentLabel} on ${quota.place}`}
                    >
                        {quota.pools.flatMap((pool, poolIndex) =>
                            pool.meters.map((meter, meterIndex) => {
                                // The agent knows best when its limit is reached, whatever the share it rounds to.
                                const usedPercent = meter.status === "exceeded" ? 100 : meter.usedPercent;

                                return (
                                    <Limit
                                        fill={MAKER_FILL[agentToken(quota.agentLabel) ?? ""]}
                                        // A pool names its windows by label at most, which two can share; their order in one report is fixed.
                                        key={`${String(poolIndex)}:${String(meterIndex)}`}
                                        label={[pool.label, meter.label].filter((part) => part !== undefined).join(" · ") || t`Plan usage`}
                                        left={usedPercent === undefined ? undefined : 1 - usedPercent / 100}
                                        now={now}
                                        resetsAt={meter.resetsAt}
                                        state={usedPercent === undefined ? states[meter.status ?? "ok"] : undefined}
                                        windowMs={meter.windowMs}
                                    />
                                );
                            }),
                        )}
                    </Group>
                );
            })}

            {limits.isPending && <Skeleton className="h-64 w-full" />}
            {limits.isError && (
                <p className="text-destructive" role="alert">
                    {t`Could not load your limits.`}
                </p>
            )}
            {!limits.isPending && !limits.isError && limits.data === null && <p className="text-muted-foreground">{t`Your account has no daily limits.`}</p>}
            {daily.length > 0 && (
                <Group note={t`Daily limits reset once a day, at midnight UTC.`} title={t`Daily limits`}>
                    {daily.map(({ capacity, label, remaining, resetsAt }) => {
                        const used = formatNumber(capacity - remaining, locale);
                        const total = formatNumber(capacity, locale);

                        return (
                            <Limit
                                detail={t`${used} of ${total} used`}
                                key={label}
                                label={label}
                                left={remaining / capacity}
                                now={now}
                                resetsAt={resetsAt}
                                windowMs={DAY_MS}
                            />
                        );
                    })}
                </Group>
            )}
            {balance && organization && (
                <Group title={t`Credits from ${organization.name}`}>
                    <Limit
                        detail={t`${formatNumber(balance.usedCredits, locale)} of ${formatNumber(balance.effectiveCredits, locale)} used`}
                        label={t`Credits`}
                        left={balance.effectiveCredits > 0 ? Math.max(0, 1 - balance.usedCredits / balance.effectiveCredits) : 0}
                        now={now}
                        resetsAt={balance.resetAt ?? undefined}
                    />
                </Group>
            )}

            {hasMarks && <p className="text-muted-foreground text-xs">{t`The line on a bar is where even use would be by now.`}</p>}
            {hasAgentQuotas && agents.data?.length === 0 && (
                <p className="text-muted-foreground text-xs">
                    {t`A coding agent that reports its plan, such as Claude Code or Codex, shows here after its next reply.`}
                </p>
            )}
            {!hasAgentQuotas && <p className="text-muted-foreground text-xs">{t`In the desktop app, the plans of your coding agents show here too.`}</p>}
        </div>
    );
};

export default UsageLimitsTab;
