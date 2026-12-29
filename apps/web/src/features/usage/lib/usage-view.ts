export const USAGE_VIEWS = ["cost", "tokens", "limits"] as const;

export type UsageView = (typeof USAGE_VIEWS)[number];

export interface UsageSearch {
    /** The open tab; absent for the first one. */
    view?: Exclude<UsageView, "cost">;
}

export const usageViewOf = (value: unknown): UsageView => USAGE_VIEWS.find((view) => view === value) ?? "cost";

/** The address of a tab; the first one has none of its own. */
export const usageSearchOf = (view: UsageView): UsageSearch => (view === "cost" ? {} : { view });

export const validateUsageSearch = (search: { view?: unknown }): UsageSearch => usageSearchOf(usageViewOf(search.view));
