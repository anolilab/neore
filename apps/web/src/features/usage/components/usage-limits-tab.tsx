"use client";

import { useLingui } from "@lingui/react/macro";
import { Meter } from "@neore/ui/components/meter";
import { Skeleton } from "@neore/ui/components/skeleton";
import formatTimeAgo from "@neore/ui/utils/relative-time";
import type { FC } from "react";
import { useId } from "react";

import type { LimitGroup, LimitRow } from "@/features/settings/hooks/use-usage-limits";
import { useUsageLimits } from "@/features/settings/hooks/use-usage-limits";

import { agentFill } from "../lib/agent-fill";
import { formatPercent } from "../lib/format";
import type { LimitPace, Pace } from "../lib/limit-pace";
import { paceOf } from "../lib/limit-pace";
import AgentResets from "./agent-resets";
import OpenResets from "./open-resets";

/** From this share left on, a bar of ink warns. A maker's colour stays: Anthropic's is too close to the warning's to tell them apart. */
const ALMOST_EMPTY = 0.2;

interface PacedRow extends LimitRow {
    pace?: LimitPace;
}

/** One limit: what is left of it in large, the same as a bar, and when it is full again. `fill` is the class of a maker's colour; ink without one. */
const Limit: FC<{ fill?: string; now: number; row: PacedRow }> = ({ fill, now, row: { detail, label, left, pace, resets, resetsAt, state } }) => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";
    const id = useId();
    const percent = formatPercent(left ?? 0, locale);
    const headline = state ?? t`${percent} left`;
    const paces: Record<Pace, string> = { ahead: t`Used faster than time passes`, on: t`Used as fast as time passes`, under: t`Used slower than time passes` };
    const notes = [detail, pace && paces[pace.pace], resets, resetsAt === undefined ? undefined : formatTimeAgo(resetsAt, locale, now)].filter(Boolean);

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

const Group: FC<{ group: LimitGroup & { rows: PacedRow[] }; now: number }> = ({ group, now }) => {
    const id = useId();

    return (
        <section aria-labelledby={id}>
            <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-4">
                <h2 className="text-sm font-medium" id={id}>
                    {group.title}
                </h2>
                {group.note !== undefined && <p className="text-muted-foreground text-xs">{group.note}</p>}
            </div>
            <ul>
                {group.rows.map((row) => (
                    <Limit fill={group.agent && agentFill(group.agent)} key={row.key} now={now} row={row} />
                ))}
            </ul>
            {group.agent && <AgentResets id={group.id} />}
        </section>
    );
};

/** What is left of every limit a person has: the plans of their coding agents, the messages of today, and an organization's credits. */
const UsageLimitsTab: FC = () => {
    const { t } = useLingui();
    const { agentsFailed, creditsFailed, failed, groups, hasAgentQuotas, isUnlimited, noAgentReport, now, pending } = useUsageLimits();
    const paced = groups.map((group) => {
        return {
            ...group,
            rows: group.rows.map((row): PacedRow => {
                return { ...row, pace: paceOf(row.left, now, row.resetsAt, row.windowMs) };
            }),
        };
    });

    return (
        <div className="grid gap-8">
            {agentsFailed && (
                <p className="text-destructive" role="alert">
                    {t`Could not read the limits of your coding agents.`}
                </p>
            )}
            {/* Mounted before it says anything, or it is not announced. */}
            <p className="sr-only" role="status">
                {pending && t`Loading`}
            </p>
            {failed && (
                <p className="text-destructive" role="alert">
                    {t`Could not load your limits.`}
                </p>
            )}
            {creditsFailed && (
                <p className="text-destructive" role="alert">
                    {t`Could not load your credits.`}
                </p>
            )}
            {isUnlimited && <p className="text-muted-foreground">{t`Your account has no daily limits.`}</p>}
            {paced.map((group) => (
                <Group group={group} key={group.id} now={now} />
            ))}
            {!pending && <OpenResets shown={groups.map((group) => group.id)} />}
            {/* Below what is already there, which stays in place. */}
            {pending && <Skeleton className="h-64 w-full" />}

            {paced.some((group) => group.rows.some((row) => row.pace)) && (
                <p className="text-muted-foreground text-xs">{t`The line on a bar is where even use would be by now.`}</p>
            )}
            {noAgentReport && (
                <p className="text-muted-foreground text-xs">
                    {t`A coding agent that reports its plan, such as Claude Code or Codex, shows here after its next reply.`}
                </p>
            )}
            {!hasAgentQuotas && <p className="text-muted-foreground text-xs">{t`In the desktop app, the plans of your coding agents show here too.`}</p>}
        </div>
    );
};

export default UsageLimitsTab;
