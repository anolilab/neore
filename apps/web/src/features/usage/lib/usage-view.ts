export const USAGE_VIEWS = ["cost", "tokens", "agents", "limits"] as const;

export type UsageView = (typeof USAGE_VIEWS)[number];

export interface UsageSearch {
    /** The open tab; absent for the first one. */
    view?: Exclude<UsageView, "cost">;
}

export const usageViewOf = (value: unknown): UsageView => USAGE_VIEWS.find((view) => view === value) ?? "cost";

/** The address of a tab; the first one has none of its own. */
export const usageSearchOf = (view: UsageView): UsageSearch => (view === "cost" ? {} : { view });

export const validateUsageSearch = (search: { view?: unknown }): UsageSearch => usageSearchOf(usageViewOf(search.view));

/**
 * The tab to show for the one an address names. The one of the coding agents is there only for a person with a computer that reports (`reports`), and
 * anybody else gets the first tab; `undefined` while that is not known yet.
 */
export const shownViewOf = (view: UsageView, reports: boolean | undefined): UsageView | undefined => {
    if (view !== "agents" || reports) {
        return view;
    }

    return reports === undefined ? undefined : "cost";
};
