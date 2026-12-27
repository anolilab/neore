"use client";

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { ToggleGroup, ToggleGroupItem } from "@neore/ui/components/toggle-group";
import type { FC, KeyboardEvent, PointerEvent } from "react";
import { useId, useMemo, useRef, useState } from "react";

import { useDrawDots } from "../hooks/use-draw-dots";
import { formatAxis, formatDay, formatDayLong, formatPercent, formatValue } from "../lib/format";
import type { MakerKey, UsageMetric, UsageSeries } from "../lib/usage-series";
import { niceCeiling, stackHeights } from "../lib/usage-series";

type Mode = "amount" | "share";

interface UsageChartProps {
    /** The name of a maker in the reader's language; `undefined` is "other". */
    makerName: (key: MakerKey, label: string | undefined) => string;
    metric: UsageMetric;
    series: UsageSeries;
}

/** The days labelled under the chart: about five, evenly spread, the first and last always. */
const labelledDays = (count: number): number[] => {
    const wanted = Math.min(5, count);

    return Array.from({ length: wanted }, (_, position) => (wanted === 1 ? 0 : Math.round((position * (count - 1)) / (wanted - 1))));
};

/** Four cents, in microdollars: the lowest scale whose quarters are whole cents. */
const LOWEST_COST_CEILING = 40_000;

const TICKS = [1, 0.75, 0.5, 0.25, 0];

/** Steps of the keyboard: a day, a week. */
const KEY_STEPS: Record<string, number> = { ArrowLeft: -1, ArrowRight: 1, PageDown: -7, PageUp: 7 };

/** The day a key moves to from `current`, or `undefined` for a key that does not move. */
export const dayAfterKey = (key: string, current: number, count: number): number | undefined => {
    if (key === "Home") {
        return 0;
    }

    if (key === "End") {
        return count - 1;
    }

    const step = KEY_STEPS[key];

    return step === undefined ? undefined : Math.max(0, Math.min(count - 1, current + step));
};

/**
 * The dotted area of how each day splits between makers, with the day's total as bars under it. A pointer or the arrow keys
 * pick a day; a table with the same numbers follows for screen readers.
 */
const UsageChart: FC<UsageChartProps> = ({ makerName, metric, series }) => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";
    const [mode, setMode] = useState<Mode>("share");
    const [active, setActive] = useState<number | undefined>();
    const areaRef = useRef<HTMLCanvasElement>(null);
    const barsRef = useRef<HTMLCanvasElement>(null);
    const hintId = useId();
    const count = series.days.length;
    const ceiling = useMemo(() => niceCeiling(Math.max(metric === "cost" ? LOWEST_COST_CEILING : 0, ...series.totals)), [metric, series.totals]);

    const areaSpec = useMemo(() => {
        return { bands: stackHeights(series, mode, ceiling), mode: "area" as const };
    }, [series, mode, ceiling]);
    const barsSpec = useMemo(() => {
        return {
            bands: [{ lower: series.totals.map(() => 0), token: "--muted-foreground", upper: series.totals.map((total) => total / ceiling) }],
            mode: "bars" as const,
        };
    }, [series.totals, ceiling]);

    useDrawDots(areaRef, areaSpec);
    useDrawDots(barsRef, barsSpec);

    const move = (event: PointerEvent<HTMLDivElement>): void => {
        const box = event.currentTarget.getBoundingClientRect();

        const day = Math.floor(((event.clientX - box.left) / box.width) * count);

        setActive(Math.max(0, Math.min(count - 1, day)));
    };
    const dismiss = (event: PointerEvent<HTMLDivElement>): void => {
        if (event.currentTarget !== document.activeElement) {
            setActive(undefined);
        }
    };
    const onKey = (event: KeyboardEvent<HTMLDivElement>): void => {
        const target = dayAfterKey(event.key, active ?? count - 1, count);

        if (target !== undefined) {
            event.preventDefault();
            setActive(target);
        }
    };

    const makers = series.stack.map((band) => {
        return { ...band, name: makerName(band.key, series.makers.find((maker) => maker.key === band.key)?.label) };
    });
    const dayText = (day: number): string => {
        const total = series.totals[day] ?? 0;
        const parts = makers.map((band) => `${band.name} ${formatValue(band.values[day] ?? 0, metric, locale)}`).join(", ");

        return `${formatDayLong(series.days[day] ?? "", locale)}: ${formatValue(total, metric, locale)}${parts && total > 0 ? ` (${parts})` : ""}`;
    };
    const shown = active ?? count - 1;
    const left = ((shown + 0.5) / count) * 100;

    return (
        <div className="min-w-0" dir="ltr">
            <div className="mb-2 flex min-h-8 items-center justify-between gap-2">
                <h2 className="text-muted-foreground text-sm font-medium">{t`How each day splits between makers`}</h2>
                <ToggleGroup
                    aria-label={t`Show the split as`}
                    onValueChange={(value) => {
                        const next = value?.[0];

                        if (next === "amount" || next === "share") {
                            setMode(next);
                        }
                    }}
                    size="sm"
                    value={[mode]}
                    variant="outline"
                >
                    <ToggleGroupItem value="share">{t`Share`}</ToggleGroupItem>
                    <ToggleGroupItem value="amount">{t`Amount`}</ToggleGroupItem>
                </ToggleGroup>
            </div>

            <div className="relative ms-15">
                {TICKS.map((tick) => (
                    <span
                        aria-hidden="true"
                        className="text-muted-foreground absolute end-full -translate-y-1/2 pe-2 font-mono text-xs whitespace-nowrap tabular-nums"
                        key={tick}
                        style={{ top: `${(1 - tick) * 210}px` }}
                    >
                        {mode === "share" ? formatPercent(tick, locale) : formatAxis(ceiling * tick, metric, locale)}
                    </span>
                ))}
                <span
                    aria-hidden="true"
                    className="text-muted-foreground absolute end-full pe-2 font-mono text-xs whitespace-nowrap tabular-nums"
                    style={{ top: `${210 + 10}px` }}
                >
                    {formatAxis(ceiling, metric, locale)}
                </span>

                {/* One slider over both drawings: the arrow keys and the pointer move through the days. */}
                <div
                    aria-describedby={hintId}
                    aria-label={t`Day`}
                    aria-orientation="horizontal"
                    aria-valuemax={Math.max(0, count - 1)}
                    aria-valuemin={0}
                    aria-valuenow={shown}
                    aria-valuetext={dayText(shown)}
                    className="focus-visible:ring-ring relative cursor-crosshair touch-pan-y rounded-sm outline-none focus-visible:ring-2"
                    onBlur={() => setActive(undefined)}
                    onFocus={() => setActive((current) => current ?? count - 1)}
                    onKeyDown={onKey}
                    onPointerCancel={dismiss}
                    onPointerDown={move}
                    onPointerLeave={(event) => {
                        // A finger always leaves when it lifts: the day it tapped stays.
                        if (event.pointerType !== "touch") {
                            dismiss(event);
                        }
                    }}
                    onPointerMove={move}
                    role="slider"
                    tabIndex={0}
                >
                    <canvas aria-hidden="true" className="block h-[210px] w-full" ref={areaRef} />
                    <canvas aria-hidden="true" className="mt-2.5 block h-[52px] w-full" ref={barsRef} />
                    {active !== undefined && (
                        <>
                            <div
                                aria-hidden="true"
                                className="bg-foreground/50 pointer-events-none absolute top-0 bottom-0 w-px"
                                style={{ left: `${left}%` }}
                            />
                            <div
                                aria-hidden="true"
                                className="bg-popover text-popover-foreground border-border pointer-events-none absolute top-2 z-10 min-w-40 rounded-lg border px-2.5 py-2 text-xs shadow-sm"
                                style={left > 50 ? { right: `${100 - left + 2}%` } : { left: `${left + 2}%` }}
                            >
                                <div className="mb-1 flex justify-between gap-3 font-medium">
                                    <span>{formatDay(series.days[active] ?? "", locale)}</span>
                                    <span className="font-mono whitespace-nowrap tabular-nums">{formatValue(series.totals[active] ?? 0, metric, locale)}</span>
                                </div>
                                {makers
                                    .toReversed()
                                    .filter((band) => (band.values[active] ?? 0) > 0)
                                    .map((band) => {
                                        const value = band.values[active] ?? 0;

                                        return (
                                            <div className="flex justify-between gap-3" key={band.key}>
                                                <span className="flex items-center gap-1.5">
                                                    <i className="inline-block size-2 rounded-xs" style={{ background: `var(${band.token})` }} />
                                                    {band.name}
                                                </span>
                                                <span className="font-mono whitespace-nowrap tabular-nums">
                                                    {formatValue(value, metric, locale)} · {formatPercent(value / (series.totals[active] || 1), locale)}
                                                </span>
                                            </div>
                                        );
                                    })}
                            </div>
                        </>
                    )}
                </div>
            </div>

            <div aria-hidden="true" className="text-muted-foreground ms-15 mt-2 flex justify-between font-mono text-xs">
                {labelledDays(count).map((day) => (
                    <span key={day}>{formatDay(series.days[day] ?? "", locale)}</span>
                ))}
            </div>

            <p className="sr-only" id={hintId}>
                {t`Use the left and right arrow keys to move between days.`}
            </p>
            <table className="sr-only">
                <caption>
                    {metric === "cost"
                        ? t`Cost per day by maker, ${plural(count, { one: "# day", other: "# days" })}`
                        : t`Tokens per day by maker, ${plural(count, { one: "# day", other: "# days" })}`}
                </caption>
                <thead>
                    <tr>
                        <th scope="col">{t`Day`}</th>
                        {makers.map((band) => (
                            <th key={band.key} scope="col">
                                {band.name}
                            </th>
                        ))}
                        <th scope="col">{t`Total`}</th>
                    </tr>
                </thead>
                <tbody>
                    {series.days.map((day, position) => (
                        <tr key={day}>
                            <th scope="row">{formatDayLong(day, locale)}</th>
                            {makers.map((band) => (
                                <td key={band.key}>{formatValue(band.values[position] ?? 0, metric, locale)}</td>
                            ))}
                            <td>{formatValue(series.totals[position] ?? 0, metric, locale)}</td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
};

export default UsageChart;
