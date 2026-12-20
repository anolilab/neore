import { anchorFromHash, settingsAnchorForPath, settingsLinkSearch, settingsTabForPath } from "@/features/settings/lib/settings-link";

type SearchUpdater = (previous: Record<string, unknown>) => Record<string, unknown>;

/**
 * A notification's stored link is an in-app path, optionally with a query (`/develop?repository=…&number=7`).
 * The router's `to` takes a path only: a query left in it is read as part of the path and matches no route, so the
 * query is handed over as `search` instead.
 *
 * A link to a settings page opens the settings modal over the current page instead (`settings-link.ts`).
 */
const linkTarget = (link: string): { search?: Record<string, string> | SearchUpdater; to: string } => {
    const url = new URL(link, "https://app.invalid");
    const settingsTab = settingsTabForPath(url.pathname);

    if (settingsTab) {
        return { search: settingsLinkSearch(settingsTab, anchorFromHash(url.hash) ?? settingsAnchorForPath(url.pathname)), to: "." };
    }

    const search: Record<string, string> = {};
    const entries = [...url.searchParams.entries()];

    for (const [key, value] of entries) {
        search[key] ??= value;
    }

    return entries.length === 0 ? { to: url.pathname } : { search, to: url.pathname };
};

/**
 * The stored link as props for the router's `<Link>` and options for its `navigate`: `<Link {...linkOptions(link)} />`,
 * `navigate(linkOptions(link))`.
 *
 * The router types `to` as the union of this app's route paths and `search` by the matched route, and a stored link is
 * only known at run time, so neither can be checked against it. That is the one cast, kept here so no caller has to make
 * it: an unknown path resolves to the router's not-found page, and a query the route does not declare is dropped by its
 * search validation.
 */
export const linkOptions = (link: string): { search: never; to: never } => linkTarget(link) as { search: never; to: never };

export default linkTarget;
