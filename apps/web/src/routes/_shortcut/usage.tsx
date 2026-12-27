import { ScrollArea } from "@neore/ui/components/scroll-area";
import { createFileRoute } from "@tanstack/react-router";

import RouteErrorBoundary from "@/components/error-boundaries/route-error-boundary";
import UsagePage from "@/features/usage/components/usage-page";

// No loader: opening the page, or hovering a link to it, fetches its code and nothing else; the page reads its own numbers.
export const Route = createFileRoute("/_shortcut/usage")({
    component: () => (
        <RouteErrorBoundary routeName="/usage">
            <ScrollArea className="h-full w-full p-4 md:p-6">
                <UsagePage />
            </ScrollArea>
        </RouteErrorBoundary>
    ),
});
