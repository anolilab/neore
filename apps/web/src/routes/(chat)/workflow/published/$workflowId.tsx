import { createFileRoute, useParams } from "@tanstack/react-router";

import SharedWorkflowView from "@/features/workflow/components/shared-workflow-view";
import { usePublishedWorkflow } from "@/features/workflow/hooks/use-gallery";

const PublishedWorkflowPage = () => {
    const route = "/(chat)/workflow/published/$workflowId";
    const { workflowId } = useParams({ from: route });
    const { isLoading, workflow } = usePublishedWorkflow(workflowId);

    return <SharedWorkflowView isLoading={isLoading} route={route} workflow={workflow} />;
};

export const Route = createFileRoute("/(chat)/workflow/published/$workflowId")({
    component: PublishedWorkflowPage,
    ssr: false,
});
