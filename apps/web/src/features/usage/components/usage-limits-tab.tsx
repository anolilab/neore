"use client";

import { useLingui } from "@lingui/react/macro";
import { Skeleton } from "@neore/ui/components/skeleton";
import formatTimeAgo from "@neore/ui/utils/relative-time";
import type { FC } from "react";
import { useId } from "react";

import type { LimitGroup, LimitRow } from "@/features/settings/hooks/use-usage-limits";
import { useUsageLimits } from "@/features/settings/hooks/use-usage-limits";
import { formatLimitTime } from "@/features/settings/lib/limit-time";

import { agentFill } from "../lib/agent-fill";
import { formatPercent } from "../lib/format";
import { paceOf } from "../lib/limit-pace";
import AgentResets from "./agent-resets";
import CompactLimit from "./compact-limit";
import LimitBar from "./limit-bar";
import OpenResets from "./open-resets";

/** Whether a limit lasts until its reset if it is used on as it was so far. Nothing for one that is not used yet. */
const usePaceWords = (row: LimitRow, now: number): string | undefined => {
    const { i18n, t } = useLingui();
    const pace = paceOf(row, now);

    if (pace === undefined || row.left === 1) {
        return undefined;
    }

    if (pace.emptyAt === undefined) {
        return t`At this pace, it lasts until the reset`;
    }

    const at = formatLimitTime(pace.emptyAt, now, i18n.locale || "en");

    return t`At this pace, empty by ${at}`;
};

/** One limit: what is left of it in large, the same as a bar, and when it is full again. `fill` is the class of a maker's colour; ink without one. */
const Limit: FC<{ fill?: string; now: number; row: LimitRow }> = ({ fill, now, row }) => {
    const { detail, label, left, resets, resetsAt, state } = row;
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";
    const id = useId();
    const percent = formatPercent(left ?? 0, locale);
    const headline = state ?? t`${percent} left`;
    const paceWords = usePaceWords(row, now);
    const notes = [detail, paceWords, resets, resetsAt === undefined ? undefined : formatTimeAgo(resetsAt, locale, now)].filter(Boolean);

    return (
        <li className="border-border grid items-center gap-x-6 gap-y-2.5 border-t py-4 md:grid-cols-[13rem_minmax(0,1fr)]">
            <div>
                <p className="text-muted-foreground text-sm" id={id}>
                    {label}
                </p>
                <p className="text-xl font-semibold tracking-tight tabular-nums">{headline}</p>
            </div>
            <div className="grid gap-2">
                {left !== undefined && <LimitBar fill={fill} labelledBy={id} left={left} pace={paceOf(row, now)} valueText={headline} />}
                {notes.length > 0 && <p className="text-muted-foreground text-xs tabular-nums">{notes.join(" · ")}</p>}
            </div>
        </li>
    );
};

/** One of today's limits, which seldom run out: in half the room, and with a word on its pace only when it would. */
const DailyLimit: FC<{ now: number; row: LimitRow }> = ({ now, row }) => {
    const { i18n, t } = useLingui();
    const percent = formatPercent(row.left ?? 0, i18n.locale || "en");
    const paceWords = usePaceWords(row, now);
    const isShort = paceOf(row, now)?.emptyAt !== undefined;

    return <CompactLimit note={[row.detail, isShort && paceWords].filter(Boolean).join(" · ")} now={now} row={row} value={row.state ?? t`${percent} left`} />;
};

const Group: FC<{ group: LimitGroup; now: number }> = ({ group, now }) => {
    const id = useId();

    return (
        <section aria-labelledby={id}>
            <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-4">
                <h2 className="text-sm font-medium" id={id}>
                    {group.title}
                </h2>
                {group.note !== undefined && <p className="text-muted-foreground text-xs">{group.note}</p>}
            </div>
            {group.id === "daily" ? (
                <ul className="border-border grid gap-x-10 gap-y-5 border-t pt-4 sm:grid-cols-2">
                    {group.rows.map((row) => (
                        <DailyLimit key={row.key} now={now} row={row} />
                    ))}
                </ul>
            ) : (
                <ul>
                    {group.rows.map((row) => (
                        <Limit fill={group.agent && agentFill(group.agent)} key={row.key} now={now} row={row} />
                    ))}
                </ul>
            )}
            {group.agent && <AgentResets id={group.id} />}
        </section>
    );
};

/** What is left of every limit a person has: the plans of their coding agents, the messages of today, and an organization's credits. */
const UsageLimitsTab: FC = () => {
    const { t } = useLingui();
    const { errors, groups, hasAgentQuotas, isUnlimited, noAgentReport, now, pending } = useUsageLimits();

    return (
        <div className="grid gap-8">
            {errors.map((error) => (
                <p className="text-destructive" key={error} role="alert">
                    {error}
                </p>
            ))}
            {/* Mounted before it says anything, or it is not announced. */}
            <p className="sr-only" role="status">
                {pending && t`Loading`}
            </p>
            {isUnlimited && <p className="text-muted-foreground">{t`Your account has no daily limits.`}</p>}
            {groups.map((group) => (
                <Group group={group} key={group.id} now={now} />
            ))}
            {!pending && <OpenResets shown={groups.map((group) => group.id)} />}
            {/* Below what is already there, which stays in place. */}
            {pending && <Skeleton className="h-64 w-full" />}

            {groups.some((group) => group.rows.some((row) => paceOf(row, now))) && (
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
