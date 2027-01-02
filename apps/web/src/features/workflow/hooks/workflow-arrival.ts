import type { Arrival } from "../utils/sync-engine";

/** What `getWorkflow` answers, as far as saving needs it. The graph is a JSON column: its steps are the editor's own. */
export interface WorkflowRead {
    workflowContent?: unknown;
    workflowRevision?: number;
}

/** The graph and the revision it is at, from an answer of `getWorkflow` that was asked for revisions. */
export const arrivalOf = (workflow: WorkflowRead): Arrival => {
    const content = (workflow.workflowContent ?? {}) as Partial<Pick<Arrival, "edges" | "nodes">>;

    return { edges: content.edges ?? [], nodes: content.nodes ?? [], revision: workflow.workflowRevision ?? 0 };
};
