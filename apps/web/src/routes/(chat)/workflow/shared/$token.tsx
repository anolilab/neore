import { createFileRoute, useParams } from "@tanstack/react-router";

import SharedWorkflowView from "@/features/workflow/components/shared-workflow-view";
import { usePublicWorkflow } from "@/features/workflow/hooks/use-gallery";

const SharedWorkflowPage = () => {
    const route = "/(chat)/workflow/shared/$token";
    const { token } = useParams({ from: route });
    const { isLoading, workflow } = usePublicWorkflow(token);

    return <SharedWorkflowView isLoading={isLoading} route={route} workflow={workflow} />;
};

export const Route = createFileRoute("/(chat)/workflow/shared/$token")({
    component: SharedWorkflowPage,
    ssr: false,
});
