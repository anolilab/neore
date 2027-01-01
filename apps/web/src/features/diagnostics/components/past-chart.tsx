import { useLingui } from "@lingui/react/macro";
import type { Period, UsageBar } from "@neore/client-runtime/device-usage";
import { Chart } from "@tanstack/charts/react";
import type { FC } from "react";
import { useMemo, useState } from "react";

import { formatShare } from "../lib/format";
import { formatBarStart, pastChartDefinition } from "../lib/past-chart-definition";
import { OTHERS_COLOR } from "../lib/segments";
import { Swatch } from "./memory-bar";

/** The load of a period, a column per step; a table with every step follows for screen readers. */
const PastChart: FC<{ bars: ReadonlyArray<UsageBar>; period: Period }> = ({ bars, period }) => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";
    // By its place: the steps of the last hour move on with the clock.
    const [picked, setPicked] = useState(-1);
    const definition = useMemo(() => pastChartDefinition(bars, period, locale), [bars, period, locale]);
    const bar = bars[picked];
    const wordsOf = ({ slow, used }: UsageBar): string => {
        if (used === undefined) {
            return t`Not measured`;
        }

        const share = formatShare(used, locale);

        return slow === undefined ? share : t`${share}, slow`;
    };

    return (
        <div>
            {/* Time runs from left to right in every language. */}
            <div dir="ltr">
                <Chart
                    ariaDescription={t`Use the left and right arrow keys to move through the columns.`}
                    ariaLabel={t`Processor or memory in use, whichever was higher`}
                    className="[&_svg:focus-visible]:outline-ring touch-pan-y tabular-nums [&_svg]:rounded-sm [&_svg]:outline-offset-4 [&_svg:focus-visible]:outline-2 [&_svg:not(:focus-visible)]:outline-none"
                    definition={definition}
                    height={160}
                    initialWidth={640}
                    onFocusChange={(point) => setPicked(bars.findIndex(({ from }) => String(from) === point?.xValue))}
                />
            </div>
            <div className="text-muted-foreground mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
                <span className="flex items-center gap-1.5">
                    <Swatch color={OTHERS_COLOR} />
                    {t`Processor or memory, whichever was higher`}
                </span>
                <span className="flex items-center gap-1.5">
                    <Swatch color="var(--warning)" />
                    {t`Slow`}
                </span>
                <span className="ms-auto tabular-nums" role="status">
                    {bar !== undefined && `${formatBarStart(bar.from, period, locale)}: ${wordsOf(bar)}`}
                </span>
            </div>
            <table className="sr-only">
                <caption>{t`Processor or memory in use, whichever was higher`}</caption>
                <tbody>
                    {bars.map((one) => (
                        <tr key={one.from}>
                            <th scope="row">{formatBarStart(one.from, period, locale)}</th>
                            <td>{wordsOf(one)}</td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
};

export default PastChart;
