"use client";

import { useLingui } from "@lingui/react/macro";
import { Meter } from "@neore/ui/components/meter";
import cn from "@neore/ui/utils/cn";
import type { FC, ReactNode } from "react";

import { useAmount } from "../hooks/use-amount";
import { formatPercent } from "../lib/format";
import { MAKER_FILL } from "../lib/maker-fill";
import type { ModelSummary, UsageMetric } from "../lib/usage-series";

/** Rows shown by name; the models past them are added up in one row, so the rows still sum to the total. */
const NAMED_MODELS = 10;

interface UsageModelsProps {
    metric: UsageMetric;
    models: ModelSummary[];
    /** A line under a model's name. With it every model has a row of its own: one row for the rest could not have the line. */
    noteOf?: (model: ModelSummary) => ReactNode;
    /** The picked days the figures are of, in words; the whole window without it. */
    period?: string;
}

/** One line of the list and of its headings. */
const COLUMNS = "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4";
const NAME_COLUMNS = "md:grid-cols-[minmax(0,10rem)_minmax(0,1fr)_5rem_4rem]";
const NOTE_COLUMNS = "md:grid-cols-[minmax(0,14rem)_minmax(0,1fr)_5rem_4rem]";

/** Each model's share, with the figure of the other metric beside it. */
const UsageModels: FC<UsageModelsProps> = ({ metric, models, noteOf, period }) => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";
    const amountOf = useAmount();
    const columns = cn(COLUMNS, noteOf ? NOTE_COLUMNS : NAME_COLUMNS);
    const named = models.filter((_model, position) => noteOf !== undefined || position < NAMED_MODELS);
    const rest = models.filter((_model, position) => position >= named.length);
    const rows: ModelSummary[] = [...named];

    if (rest.length > 0) {
        rows.push({
            cost: rest.reduce((sum, model) => sum + model.cost, 0),
            costMissing: rest.some((model) => model.costMissing),
            id: "__other_models__",
            name: t`Other models`,
            requests: rest.reduce((sum, model) => sum + model.requests, 0),
            share: rest.reduce((sum, model) => sum + model.share, 0),
            token: "--muted-foreground",
            tokens: rest.reduce((sum, model) => sum + model.tokens, 0),
            value: rest.reduce((sum, model) => sum + model.value, 0),
        });
    }

    return (
        <section aria-labelledby="usage-models-heading">
            <div className={cn(columns, "mb-2 text-xs")}>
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
                    <li className={cn(columns, "border-border gap-y-1.5 border-t py-2.5 text-sm")} key={model.id}>
                        <span className="min-w-0">
                            <span className="block truncate">{model.name}</span>
                            {noteOf && <span className="text-muted-foreground block text-xs tabular-nums">{noteOf(model)}</span>}
                        </span>
                        <span className="col-span-2 row-start-2 flex items-center gap-2 md:col-span-1 md:row-start-auto">
                            <Meter
                                aria-label={t`${model.name}: share of the total`}
                                className="max-w-[70%] min-w-0 flex-1"
                                indicatorClassName={MAKER_FILL[model.token] ?? "bg-muted-foreground"}
                                value={Math.round(model.share * 100)}
                            />
                            <span className="text-muted-foreground w-9 shrink-0 text-xs tabular-nums">{formatPercent(model.share, locale)}</span>
                        </span>
                        <span className="text-end font-medium tabular-nums md:col-start-3 md:row-start-1">
                            {amountOf(model.value, metric, model.costMissing)}
                        </span>
                        <span className="text-muted-foreground hidden text-end text-xs tabular-nums md:block">
                            {metric === "cost" ? amountOf(model.tokens, "tokens") : amountOf(model.cost, "cost", model.costMissing)}
                            {metric === "cost" && <span className="sr-only"> {t`Tokens`}</span>}
                        </span>
                    </li>
                ))}
            </ul>
        </section>
    );
};

export default UsageModels;
