"use client";

import { useLingui } from "@lingui/react/macro";
import { Meter } from "@neore/ui/components/meter";
import type { FC } from "react";

import { formatPercent, formatValue } from "../lib/format";
import type { ModelSummary, UsageMetric, UsageSeries } from "../lib/usage-series";

/** Tailwind needs the class names written out, so each chart colour has its own line. */
const FILL: Record<string, string> = {
    "--chart-1": "bg-chart-1",
    "--chart-2": "bg-chart-2",
    "--chart-3": "bg-chart-3",
    "--chart-4": "bg-chart-4",
    "--muted-foreground": "bg-muted-foreground",
};

/** Rows shown by name; the models past them are added up in one row, so the rows still sum to the total. */
const NAMED_MODELS = 10;

interface UsageModelsProps {
    metric: UsageMetric;
    series: UsageSeries;
}

/** Each model's share of the window, with the figure of the other metric beside it. */
const UsageModels: FC<UsageModelsProps> = ({ metric, series }) => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";
    const named = series.models.filter((_model, position) => position < NAMED_MODELS);
    const rest = series.models.filter((_model, position) => position >= NAMED_MODELS);
    const rows: (Pick<ModelSummary, "cost" | "name" | "share" | "token" | "tokens" | "value"> & { id: string })[] = [...named];

    if (rest.length > 0) {
        rows.push({
            cost: rest.reduce((sum, model) => sum + model.cost, 0),
            id: "__other_models__",
            name: t`Other models`,
            share: rest.reduce((sum, model) => sum + model.share, 0),
            token: "--muted-foreground",
            tokens: rest.reduce((sum, model) => sum + model.tokens, 0),
            value: rest.reduce((sum, model) => sum + model.value, 0),
        });
    }

    return (
        <section aria-labelledby="usage-models-heading">
            <h2 className="mb-2 text-sm font-medium" id="usage-models-heading">
                {t`Models`}
            </h2>
            <ul>
                {rows.map((model) => (
                    <li
                        className="border-border grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 gap-y-1.5 border-t py-2.5 text-sm md:grid-cols-[minmax(0,10rem)_minmax(0,1fr)_5rem_4rem]"
                        key={model.id}
                    >
                        <span className="truncate">{model.name}</span>
                        <span className="col-span-2 row-start-2 flex items-center gap-2 md:col-span-1 md:row-start-auto">
                            <Meter
                                aria-label={t`${model.name}: share of the total`}
                                className="max-w-[70%] min-w-0 flex-1"
                                indicatorClassName={FILL[model.token] ?? "bg-muted-foreground"}
                                value={Math.round(model.share * 100)}
                            />
                            <span className="text-muted-foreground w-9 shrink-0 text-xs tabular-nums">{formatPercent(model.share, locale)}</span>
                        </span>
                        <span className="text-end font-medium tabular-nums md:col-start-3 md:row-start-1">{formatValue(model.value, metric, locale)}</span>
                        <span className="text-muted-foreground hidden text-end text-xs tabular-nums md:block">
                            {formatValue(metric === "cost" ? model.tokens : model.cost, metric === "cost" ? "tokens" : "cost", locale)}
                        </span>
                    </li>
                ))}
            </ul>
        </section>
    );
};

export default UsageModels;
