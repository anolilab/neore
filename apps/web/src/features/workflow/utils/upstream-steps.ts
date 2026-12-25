import type { WorkflowEdge, WorkflowNode } from "../types";

export interface UpstreamStep {
    id: string;
    label: string;
}

/** Every step that has finished before `nodeId` runs, nearest first: the ones whose results it may read. */
export const upstreamStepsOf = (nodes: ReadonlyArray<WorkflowNode>, edges: ReadonlyArray<WorkflowEdge>, nodeId: string): UpstreamStep[] => {
    const seen = new Set([nodeId]);
    const queue = [nodeId];
    const steps: UpstreamStep[] = [];

    while (queue.length > 0) {
        const current = queue.shift();

        for (const edge of edges) {
            if (edge.target !== current || seen.has(edge.source)) {
                continue;
            }

            const source = nodes.find((node) => node.id === edge.source);

            seen.add(edge.source);
            queue.push(edge.source);

            if (source) {
                steps.push({ id: source.id, label: source.data.label || (source.type ?? source.id) });
            }
        }
    }

    return steps;
};
