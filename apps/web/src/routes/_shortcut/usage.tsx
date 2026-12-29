import { ScrollArea } from "@neore/ui/components/scroll-area";
import { createFileRoute, useNavigate } from "@tanstack/react-router";

import RouteErrorBoundary from "@/components/error-boundaries/route-error-boundary";
import UsagePage from "@/features/usage/components/usage-page";
import { usageSearchOf, usageViewOf, validateUsageSearch } from "@/features/usage/lib/usage-view";

const UsageRoute = () => {
    const { view } = Route.useSearch();
    const navigate = useNavigate({ from: Route.fullPath });

    return (
        <RouteErrorBoundary routeName="/usage">
            <ScrollArea className="h-full w-full p-4 md:p-6">
                <UsagePage onViewChange={(next) => navigate({ replace: true, search: usageSearchOf(next) })} view={usageViewOf(view)} />
            </ScrollArea>
        </RouteErrorBoundary>
    );
};

// No loader: opening the page, or hovering a link to it, fetches its code and nothing else; the page reads its own numbers.
export const Route = createFileRoute("/_shortcut/usage")({
    component: UsageRoute,
    validateSearch: validateUsageSearch,
});
