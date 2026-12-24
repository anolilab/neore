import { createFileRoute, useNavigate } from "@tanstack/react-router";

import RouteErrorBoundary from "@/components/error-boundaries/route-error-boundary";
import IssuesPage from "@/features/develop/components/issues-page";
import { validateIssuesSearch } from "@/features/develop/lib/issues-search";

const IssuesRoute = () => {
    const search = Route.useSearch();
    const navigate = useNavigate({ from: Route.fullPath });

    return (
        <RouteErrorBoundary routeName="/develop/issues">
            <IssuesPage onSearchChange={(next, options) => navigate({ replace: options?.replace, search: next })} search={search} />
        </RouteErrorBoundary>
    );
};

export const Route = createFileRoute("/_shortcut/develop/issues")({
    component: IssuesRoute,
    validateSearch: validateIssuesSearch,
});
