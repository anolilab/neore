import { ScrollArea } from "@neore/ui/components/scroll-area";
import { createFileRoute, useNavigate } from "@tanstack/react-router";

import RouteErrorBoundary from "@/components/error-boundaries/route-error-boundary";
import TasksPage from "@/features/tasks/components/tasks-page";
import { validateTasksSearch } from "@/features/tasks/lib/tasks-search";

const TasksRoute = () => {
    const { task } = Route.useSearch();
    const navigate = useNavigate({ from: Route.fullPath });

    return (
        <RouteErrorBoundary routeName="/tasks">
            <ScrollArea className="h-full w-full p-4 md:p-6">
                <TasksPage onOpenTask={(taskId) => navigate({ replace: true, search: { task: taskId } })} openTaskId={task} />
            </ScrollArea>
        </RouteErrorBoundary>
    );
};

export const Route = createFileRoute("/_shortcut/tasks")({
    component: TasksRoute,
    validateSearch: validateTasksSearch,
});
