import type { Arrival } from "../utils/sync-engine";

/** What `getWorkflow` answers, as far as saving needs it. The graph is a JSON column: its steps are the editor's own. */
export interface WorkflowRead {
    workflowContent?: unknown;
    workflowRevision?: number;
}

/** What the canvas was loaded from, and for which workflow. */
export interface LoadedFrom {
    projectId: string;
    read: WorkflowRead;
    /** Whose it was read for: what an account loaded is not started from by the next one. */
    userId: string | undefined;
}

/** The graph, the revision it is at and the view saved with it, from an answer of `getWorkflow` that was asked for revisions. */
export const arrivalOf = (workflow: WorkflowRead): Arrival => {
    const content = (workflow.workflowContent ?? {}) as Partial<Pick<Arrival, "edges" | "nodes" | "viewport">>;

    return { edges: content.edges ?? [], nodes: content.nodes ?? [], revision: workflow.workflowRevision ?? 0, viewport: content.viewport };
};
