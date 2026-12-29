"use client";

import { useLingui } from "@lingui/react/macro";
import formatTimeAgo from "@neore/ui/utils/relative-time";
import type { FC } from "react";

import type { useUsageLimits } from "@/features/settings/hooks/use-usage-limits";

import { agentFill } from "../lib/agent-fill";
import { formatPercent } from "../lib/format";
import CompactLimit from "./compact-limit";

/** The Limits tab in small, for the window beside the usage box: what is left of every limit, and when an agent's resets. */
const LimitsWindow: FC<Pick<ReturnType<typeof useUsageLimits>, "errors" | "groups" | "now">> = ({ errors, groups, now }) => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";

    return (
        <div className="divide-border grid divide-y text-[13px] *:py-3 *:first:pt-0 *:last:pb-0">
            {errors.length > 0 && (
                <div className="text-destructive">
                    {errors.map((error) => (
                        <p key={error}>{error}</p>
                    ))}
                </div>
            )}
            {groups.map((group) => {
                const isDaily = group.id === "daily";
                const title = isDaily ? t`Today` : group.title;

                return (
                    <section aria-label={title} key={group.id}>
                        <p className="text-muted-foreground mb-2 text-xs font-medium">{title}</p>
                        <ul className="grid gap-2.5">
                            {group.rows.map((row) => {
                                const percent = formatPercent(row.left ?? 0, locale);
                                const when = isDaily || row.resetsAt === undefined ? undefined : formatTimeAgo(row.resetsAt, locale, now);

                                return (
                                    <CompactLimit
                                        fill={group.agent && agentFill(group.agent)}
                                        key={row.key}
                                        markClassName="ring-popover"
                                        note={when && t`Resets ${when}`}
                                        now={now}
                                        row={row}
                                        value={row.state ?? row.remaining ?? t`${percent} left`}
                                    />
                                );
                            })}
                        </ul>
                    </section>
                );
            })}
        </div>
    );
};

export default LimitsWindow;
