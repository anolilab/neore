import { isLunoraId } from "@neore/client-runtime";
import { createFileRoute, redirect } from "@tanstack/react-router";

import RouteErrorBoundary from "@/components/error-boundaries/route-error-boundary";
import RunPage from "@/features/workflow/components/run/run-page";

const WorkflowRunRoute = () => {
    const { runId, workflowId } = Route.useParams();

    return (
        <RouteErrorBoundary routeName="/(chat)/workflow/$workflowId/runs/$runId">
            {/* Keyed by the run: what was opened or typed belongs to it, not to the one started from it. */}
            <RunPage key={runId} runId={runId} workflowId={workflowId} />
        </RouteErrorBoundary>
    );
};

export const Route = createFileRoute("/(chat)/workflow/$workflowId_/runs/$runId")({
    beforeLoad: ({ params }) => {
        if (!isLunoraId(params.workflowId) || !isLunoraId(params.runId)) {
            throw redirect({ replace: true, to: "/workflow" });
        }
    },
    component: WorkflowRunRoute,
    ssr: false,
});
