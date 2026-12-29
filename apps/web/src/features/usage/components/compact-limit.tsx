"use client";

import cn from "@neore/ui/utils/cn";
import type { FC } from "react";
import { useId } from "react";

import type { LimitRow } from "@/features/settings/hooks/use-usage-limits";

import { paceOf } from "../lib/limit-pace";
import LimitBar from "./limit-bar";

interface CompactLimitProps {
    /** The class of a maker's colour; ink without one. */
    fill?: string;
    markClassName?: string;
    note?: string;
    now: number;
    row: LimitRow;
    /** What is left, in words. */
    value: string;
}

/** One limit in little room: its name and what is left on one line, the bar under it. */
const CompactLimit: FC<CompactLimitProps> = ({ fill, markClassName, note, now, row, value }) => {
    const id = useId();

    return (
        <li className="grid gap-1.5">
            <p className="flex items-baseline justify-between gap-3">
                <span id={id}>{row.label}</span>
                <span className={cn("shrink-0 font-medium tabular-nums", row.left === 0 && "text-destructive")}>{value}</span>
            </p>
            {row.left !== undefined && (
                <LimitBar fill={fill} labelledBy={id} left={row.left} markClassName={markClassName} pace={paceOf(row, now)} valueText={value} />
            )}
            {note !== undefined && <p className="text-muted-foreground text-xs tabular-nums">{note}</p>}
        </li>
    );
};

export default CompactLimit;
