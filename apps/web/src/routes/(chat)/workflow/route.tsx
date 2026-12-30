import { createFileRoute, Outlet, redirect, useParams } from "@tanstack/react-router";

import RailFrame from "@/features/layout/components/rail-frame";

const WorkflowLayout = () => {
    // One workflow, a run of it or a shared one fills the panel: no row of tabs above it.
    const isOneWorkflow = useParams({ select: (parameters) => "workflowId" in parameters || "token" in parameters, strict: false });

    return (
        <RailFrame hasTabs={!isOneWorkflow}>
            <Outlet />
        </RailFrame>
    );
};

export const Route = createFileRoute("/(chat)/workflow")({
    component: WorkflowLayout,
    ssr: false,
    staleTime: 30_000,
    preloadStaleTime: 30_000,
    gcTime: 10 * 60 * 1000,
    beforeLoad: ({ context }) => {
        const flags = (context as { posthog?: { flags: Record<string, boolean | string> } }).posthog?.flags ?? {};

        if (!flags["workflow"]) {
            throw redirect({ to: "/" });
        }
    },
});
