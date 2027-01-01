import { ScrollArea } from "@neore/ui/components/scroll-area";
import { createFileRoute, useNavigate } from "@tanstack/react-router";

import RouteErrorBoundary from "@/components/error-boundaries/route-error-boundary";
import DevelopPage from "@/features/develop/components/develop-page";
import { validateDevelopSearch } from "@/features/develop/lib/search";

const DevelopRoute = () => {
    const search = Route.useSearch();
    const navigate = useNavigate({ from: Route.fullPath });

    return (
        <RouteErrorBoundary routeName="/develop">
            {/* The space around the page scrolls with it, so that the bar of an open one reaches the edges. */}
            <ScrollArea className="h-full w-full">
                <div className="flex min-h-full flex-col p-4 md:p-6">
                    <DevelopPage onSearchChange={(next) => navigate({ search: next })} search={search} />
                </div>
            </ScrollArea>
        </RouteErrorBoundary>
    );
};

export const Route = createFileRoute("/_shortcut/develop/")({
    component: DevelopRoute,
    validateSearch: validateDevelopSearch,
});
