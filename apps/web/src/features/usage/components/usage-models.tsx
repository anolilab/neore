"use client";

import { useLingui } from "@lingui/react/macro";
import { Meter } from "@neore/ui/components/meter";
import cn from "@neore/ui/utils/cn";
import type { FC } from "react";

import { formatPercent, formatValue } from "../lib/format";
import { MAKER_FILL } from "../lib/maker-fill";
import type { ModelSummary, UsageMetric } from "../lib/usage-series";

/** Rows shown by name; the models past them are added up in one row, so the rows still sum to the total. */
const NAMED_MODELS = 10;

interface UsageModelsProps {
    metric: UsageMetric;
    models: ModelSummary[];
    /** The picked days the figures are of, in words; the whole window without it. */
    period?: string;
}

/** One line of the list and of its headings. */
const COLUMNS = "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 md:grid-cols-[minmax(0,10rem)_minmax(0,1fr)_5rem_4rem]";

/** Each model's share, with the figure of the other metric beside it. */
const UsageModels: FC<UsageModelsProps> = ({ metric, models, period }) => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";
    const named = models.filter((_model, position) => position < NAMED_MODELS);
    const rest = models.filter((_model, position) => position >= NAMED_MODELS);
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
            <div className={cn(COLUMNS, "mb-2 text-xs")}>
                <h2 className="text-sm font-medium" id="usage-models-heading">
                    {t`Models`}
                </h2>
                <span className="text-muted-foreground">{period}</span>
                {/* Each row says it for a screen reader. */}
                <span aria-hidden="true" className="text-muted-foreground hidden text-end md:block">
                    {metric === "cost" ? t`Cost` : t`Tokens`}
                </span>
                <span aria-hidden="true" className="text-muted-foreground hidden text-end md:block">
                    {metric === "cost" ? t`Tokens` : t`Cost`}
                </span>
            </div>
            <ul>
                {rows.map((model) => (
                    <li className={cn(COLUMNS, "border-border gap-y-1.5 border-t py-2.5 text-sm")} key={model.id}>
                        <span className="truncate">{model.name}</span>
                        <span className="col-span-2 row-start-2 flex items-center gap-2 md:col-span-1 md:row-start-auto">
                            <Meter
                                aria-label={t`${model.name}: share of the total`}
                                className="max-w-[70%] min-w-0 flex-1"
                                indicatorClassName={MAKER_FILL[model.token] ?? "bg-muted-foreground"}
                                value={Math.round(model.share * 100)}
                            />
                            <span className="text-muted-foreground w-9 shrink-0 text-xs tabular-nums">{formatPercent(model.share, locale)}</span>
                        </span>
                        <span className="text-end font-medium tabular-nums md:col-start-3 md:row-start-1">{formatValue(model.value, metric, locale)}</span>
                        <span className="text-muted-foreground hidden text-end text-xs tabular-nums md:block">
                            {formatValue(metric === "cost" ? model.tokens : model.cost, metric === "cost" ? "tokens" : "cost", locale)}
                            {metric === "cost" && <span className="sr-only"> {t`Tokens`}</span>}
                        </span>
                    </li>
                ))}
            </ul>
        </section>
    );
};

export default UsageModels;
