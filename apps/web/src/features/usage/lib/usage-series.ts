import { addDays } from "@/features/settings/lib/usage-activity";

import { filled } from "./filled";

export type UsageMetric = "cost" | "tokens";

/** One day of one model's usage, as `getMyUsageByDay` answers it. */
export interface UsageDayModel {
    completionTokens: number;
    costMicrodollars: number;
    /** Some of it has no price: the cost is what is known, and the real one is higher. */
    costMissing?: boolean;
    date: string;
    modelId: string;
    promptTokens: number;
    requestCount: number;
}

export interface ModelInfo {
    /** The maker's display name, when the catalogue knows the model. */
    maker?: string;
    /** The model's display name, when the catalogue knows it. */
    name?: string;
}

export type ResolveModel = (modelId: string) => ModelInfo;

/**
 * The makers that have a colour of their own, in the order their bands are stacked (first at the foot). A maker keeps
 * its colour whatever the period or the person's other usage; every other maker is grouped as "other", in grey.
 */
export const MAKERS = [
    { key: "anthropic", label: "Anthropic", token: "--chart-2" },
    { key: "openai", label: "OpenAI", token: "--chart-1" },
    { key: "google", label: "Google", token: "--chart-3" },
    { key: "xai", label: "xAI", token: "--chart-4" },
] as const;

export const OTHER_KEY = "other";
export const OTHER_TOKEN = "--muted-foreground";

export type MakerKey = (typeof MAKERS)[number]["key"] | typeof OTHER_KEY;

export interface MakerSummary {
    costMissing: boolean;
    key: MakerKey;
    /** `undefined` for "other", which the page names in the person's language. */
    label: string | undefined;
    token: string;
    value: number;
}

export interface ModelSummary {
    cost: number;
    costMissing: boolean;
    id: string;
    name: string;
    requests: number;
    share: number;
    token: string;
    tokens: number;
    value: number;
}

export interface StackBand {
    /** Per day of `days`, whether a part of its cost is not known. */
    costMissing: boolean[];
    key: MakerKey;
    token: string;
    /** One value per day of `days`. */
    values: number[];
}

export interface UsageSeries {
    costMissing: boolean;
    /** Every day from the first to the last, oldest first, including days without usage. */
    days: string[];
    empty: boolean;
    makers: MakerSummary[];
    models: ModelSummary[];
    requests: number;
    /** The bands in stacking order, foot first; only makers with usage in the window. */
    stack: StackBand[];
    total: number;
    /** The sum of every maker's value, per day. */
    totals: number[];
}

const valueOf = (row: UsageDayModel, metric: UsageMetric): number => (metric === "cost" ? row.costMicrodollars : row.promptTokens + row.completionTokens);

/** What some rows add up to, and whether a part of their cost is not known. */
export const totalOf = (rows: UsageDayModel[], metric: UsageMetric): { costMissing: boolean; value: number } => {
    return { costMissing: rows.some((row) => row.costMissing), value: rows.reduce((sum, row) => sum + valueOf(row, metric), 0) };
};

const byText = (a: string, b: string): number => a.localeCompare(b);

const normalise = (value: string): string => value.toLowerCase().replaceAll(/[^a-z0-9]/g, "");

/** The maker a model belongs to: its catalogue entry's, else the part of its id before the first slash. */
export const makerKeyOf = (modelId: string, info: ModelInfo): MakerKey => {
    const key = normalise(info.maker ?? modelId.split("/", 1)[0] ?? "");

    return MAKERS.find((maker) => maker.key === key)?.key ?? OTHER_KEY;
};

export const makerMeta = (key: MakerKey): { label: string | undefined; token: string } => {
    const maker = MAKERS.find((entry) => entry.key === key);

    return { label: maker?.label, token: maker?.token ?? OTHER_TOKEN };
};

const STACK_ORDER: MakerKey[] = [...MAKERS.map((maker) => maker.key), OTHER_KEY];

/**
 * Every day of the chart: the `days` days that end with `today`. A date outside them (the day turned between the answer and
 * its drawing) widens the axis rather than being left out of the total.
 */
const axisOf = (rows: UsageDayModel[], today: string, days: number): string[] => {
    const dates = rows.map((row) => row.date).toSorted(byText);
    const first = [addDays(today, -(days - 1)), dates[0] ?? today].toSorted(byText)[0] ?? today;
    const last = [today, dates.at(-1) ?? today].toSorted(byText).at(-1) ?? today;
    const axis: string[] = [];

    for (let day = first; day <= last; day = addDays(day, 1)) {
        axis.push(day);
    }

    return axis;
};

/** The models behind some rows, most used first, each with its share of them. */
const modelsOf = (rows: UsageDayModel[], metric: UsageMetric, resolve: ResolveModel): ModelSummary[] => {
    const perModel = new Map<string, { cost: number; costMissing: boolean; requests: number; tokens: number; value: number }>();

    for (const row of rows) {
        const model = perModel.get(row.modelId) ?? { cost: 0, costMissing: false, requests: 0, tokens: 0, value: 0 };

        model.cost += row.costMicrodollars;
        model.costMissing ||= row.costMissing === true;
        model.requests += row.requestCount;
        model.tokens += row.promptTokens + row.completionTokens;
        model.value += valueOf(row, metric);
        perModel.set(row.modelId, model);
    }

    const total = totalOf(rows, metric).value;

    return [...perModel]
        .map(([id, stats]) => {
            const info = resolve(id);

            return { ...stats, id, name: info.name ?? id, share: total > 0 ? stats.value / total : 0, token: makerMeta(makerKeyOf(id, info)).token };
        })
        .toSorted((a, b) => b.value - a.value || a.id.localeCompare(b.id));
};

/**
 * The same models with their figures from `start` to `end` only. All of them stay, in the same order: the list must not
 * move under a pointer that goes along the columns.
 */
export const modelsWithin = (
    models: ModelSummary[],
    rows: UsageDayModel[],
    { end, metric, resolve, start }: { end: string; metric: UsageMetric; resolve: ResolveModel; start: string },
): ModelSummary[] => {
    const within = modelsOf(
        rows.filter((row) => row.date >= start && row.date <= end),
        metric,
        resolve,
    );
    const byId = new Map(within.map((model) => [model.id, model]));

    return models.map((model) => byId.get(model.id) ?? { ...model, cost: 0, costMissing: false, requests: 0, share: 0, tokens: 0, value: 0 });
};

/** Everything the page draws, from the gateway's rows. Every row is counted once, so the total equals the sum of the rows. */
export const buildSeries = (rows: UsageDayModel[], options: { days: number; metric: UsageMetric; resolve: ResolveModel; today: string }): UsageSeries => {
    const { days, metric, resolve, today } = options;
    const axis = axisOf(rows, today, days);
    const index = new Map(axis.map((day, position) => [day, position]));
    const perMaker = new Map<MakerKey, Pick<StackBand, "costMissing" | "values">>();

    for (const row of rows) {
        const key = makerKeyOf(row.modelId, resolve(row.modelId));
        const maker = perMaker.get(key) ?? { costMissing: filled(axis.length, false), values: filled(axis.length, 0) };
        const position = index.get(row.date) ?? 0;

        maker.values[position] = (maker.values[position] ?? 0) + valueOf(row, metric);
        maker.costMissing[position] ||= row.costMissing === true;
        perMaker.set(key, maker);
    }

    const stack: StackBand[] = STACK_ORDER.flatMap((key) => {
        const maker = perMaker.get(key);

        return maker ? [{ ...maker, key, token: makerMeta(key).token }] : [];
    });
    const totals = axis.map((_day, position) => stack.reduce((sum, band) => sum + (band.values[position] ?? 0), 0));
    const total = totals.reduce((sum, value) => sum + value, 0);
    const makers: MakerSummary[] = stack
        .map((band) => {
            const value = band.values.reduce((sum, entry) => sum + entry, 0);

            return { ...makerMeta(band.key), costMissing: band.costMissing.includes(true), key: band.key, value };
        })
        .toSorted((a, b) => b.value - a.value);

    return {
        costMissing: totalOf(rows, metric).costMissing,
        days: axis,
        empty: rows.length === 0,
        makers,
        models: modelsOf(rows, metric, resolve),
        requests: rows.reduce((sum, row) => sum + row.requestCount, 0),
        stack,
        total,
        totals,
    };
};

/** One column of the chart: a day, or a few in a row. */
export interface UsageBucket {
    costMissing: boolean;
    end: string;
    parts: { costMissing: boolean; key: MakerKey; token: string; value: number }[];
    start: string;
    total: number;
}

/** The days of a series in groups of `size`, counted back from the last day, so only the oldest group can be shorter. */
export const bucketsOf = (series: UsageSeries, size: number): UsageBucket[] => {
    const buckets: UsageBucket[] = [];

    for (let to = series.days.length; to > 0; to -= size) {
        const from = Math.max(0, to - size);
        const sum = (values: number[]): number => values.slice(from, to).reduce((total, value) => total + value, 0);

        const parts = series.stack.map((band) => {
            return { costMissing: band.costMissing.slice(from, to).includes(true), key: band.key, token: band.token, value: sum(band.values) };
        });

        buckets.push({
            costMissing: parts.some((part) => part.costMissing),
            end: series.days[to - 1] ?? "",
            parts,
            start: series.days[from] ?? "",
            total: sum(series.totals),
        });
    }

    return buckets.toReversed();
};

/** The smallest 1, 2, 4, 6 or 8 times a power of ten that is at least `value`: a top for an axis whose half reads cleanly too. */
export const niceCeiling = (value: number): number => {
    if (value <= 0) {
        return 1;
    }

    const magnitude = 10 ** Math.floor(Math.log10(value));
    const step = [1, 2, 4, 6, 8, 10].find((candidate) => candidate * magnitude >= value) ?? 10;

    return step * magnitude;
};
