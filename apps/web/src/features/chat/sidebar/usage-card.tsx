"use client";

import { useLingui } from "@lingui/react/macro";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@neore/ui/components/hover-card";
import { Link } from "@tanstack/react-router";
import { clsx } from "clsx";
import type { FC } from "react";

import { useUsageLimits } from "@/features/settings/hooks/use-usage-limits";
import LimitsWindow from "@/features/usage/components/limits-window";
import useAfterFirstPaint from "@/hooks/use-after-first-paint";

const getColor = (percentage: number): string => {
    if (percentage > 50) {
        return "bg-success";
    }

    if (percentage > 20) {
        return "bg-warning";
    }

    return "bg-destructive";
};

const getDots = (percentage: number): string => {
    if (percentage > 50) {
        return "bg-[radial-gradient(#10b98166_1px,transparent_1px)]";
    }

    if (percentage > 20) {
        return "bg-[radial-gradient(#f59e0b66_1px,transparent_1px)]";
    }

    return "bg-[radial-gradient(#f43f5e66_1px,transparent_1px)]";
};

/** What is left of the limit that runs out first. The box leads to the Limits tab of the usage page; hovering it shows every limit. */
const UsageCard: FC<{ className?: string }> = ({ className }) => {
    const { t } = useLingui();
    // Not something first paint has to draw.
    const enabled = useAfterFirstPaint();
    const { errors, groups, now, pending } = useUsageLimits({ enabled });
    const shares = groups.flatMap((group) => group.rows.flatMap((row) => row.left ?? []));

    // Not before every source has answered: the number would jump to a tighter limit that came later.
    if (pending || shares.length === 0) {
        return null;
    }

    const percentage = Math.round(Math.min(...shares) * 100);

    return (
        <HoverCard>
            <HoverCardTrigger
                className={clsx(
                    "group border-surface-edge relative flex w-10 shrink-0 rail-names:w-15 cursor-pointer flex-col items-center overflow-hidden rounded-lg border",
                    className,
                )}
                render={<Link search={{ view: "limits" }} to="/usage" />}
            >
                <div className="z-1 flex w-full flex-col items-center gap-2.5 rounded-xl px-1.5 py-3 transition-colors [@media(max-height:700px)]:py-2">
                    <span className="text-foreground text-xs tracking-tight tabular-nums">{percentage}%</span>
                    <div className="bg-foreground/13 relative h-12 w-2 overflow-hidden rounded-[2px] [@media(max-height:700px)]:hidden">
                        <div
                            className={clsx("absolute bottom-0 w-full transition-[height] duration-700 ease-out", getColor(percentage))}
                            style={{ height: `${percentage}%` }}
                        />
                    </div>
                    <span className="text-muted-foreground text-xs leading-none font-medium [@media(max-height:700px)]:sr-only">{t`Usage`}</span>
                </div>
                <div
                    className={clsx(
                        "absolute inset-0 z-0 h-full w-full mask-[radial-gradient(ellipse_60%_50%_at_50%_25%,#000_20%,transparent_100%)] bg-size-[4px_4px] opacity-60",
                        getDots(percentage),
                    )}
                />
            </HoverCardTrigger>
            <HoverCardContent align="end" className="max-h-(--available-height) w-66 overflow-y-auto p-3.5" side="right" sideOffset={12}>
                <LimitsWindow errors={errors} groups={groups} now={now} />
            </HoverCardContent>
        </HoverCard>
    );
};

export default UsageCard;
