"use client";

import { Meter } from "@neore/ui/components/meter";
import cn from "@neore/ui/utils/cn";
import type { FC } from "react";

import type { LimitPace } from "../lib/limit-pace";

/** From this share left on, a bar of ink warns. A maker's colour stays: Anthropic's is too close to the warning's to tell them apart. */
const ALMOST_EMPTY = 0.2;

interface LimitBarProps {
    /** The class of a maker's colour; ink without one. */
    fill?: string;
    labelledBy: string;
    left: number;
    /** The ring that parts the mark from the bar has the colour of what the bar stands on. */
    markClassName?: string;
    pace?: LimitPace;
    valueText: string;
}

/** What is left of a limit as a bar, with a mark where even use would be by now. */
const LimitBar: FC<LimitBarProps> = ({ fill, labelledBy, left, markClassName, pace, valueText }) => (
    <div className="relative">
        <Meter
            aria-labelledby={labelledBy}
            aria-valuetext={valueText}
            indicatorClassName={fill ?? (left <= ALMOST_EMPTY ? "bg-warning" : "bg-foreground")}
            value={Math.round(left * 100)}
        />
        {pace && (
            <i
                aria-hidden="true"
                className={cn("bg-foreground ring-surface-main pointer-events-none absolute -inset-y-1 -ms-px w-0.5 rounded-full ring-2", markClassName)}
                data-slot="pace-mark"
                style={{ insetInlineStart: `clamp(1px, ${String(pace.timeLeft * 100)}%, calc(100% - 1px))` }}
            />
        )}
    </div>
);

export default LimitBar;
