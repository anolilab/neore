/** The parts of a run that are decided from its graph and its steps' states alone. Pure: `engine.ts` reads and writes the rows. */
import {
    executeBranchNode,
    executeFileNode,
    executeOutputNode,
    type ExecutionContext,
    getExecutionOrder,
    getLastOutput,
    getSourceNodes,
    type NodeExecutionResult,
    storeOutput,
    type WorkflowContent,
    type WorkflowEdge,
    type WorkflowNode,
} from "./core";
import { executeTextNode } from "./mention-targets";

export type RunGraph = Pick<WorkflowContent, "edges" | "nodes">;

/** Steps a run may have. Every step's row is read together, so this and the size of an output bound one transaction. */
export const MAX_RUN_NODES = 100;

/** Drawn on the canvas, never run. */
const CANVAS_ONLY_TYPES = new Set(["comment", "group"]);

/** The graph as it runs: no canvas-only nodes, and only edges between steps that are there. */
export const runGraphOf = (content: RunGraph): RunGraph => {
    const nodes = content.nodes.filter((node) => !CANVAS_ONLY_TYPES.has(node.type));
    const ids = new Set(nodes.map((node) => node.id));

    return { edges: content.edges.filter((edge) => ids.has(edge.source) && ids.has(edge.target)), nodes };
};

/** Why the graph cannot run at all, whoever runs it. */
export const graphErrors = (graph: RunGraph, knownTypes: ReadonlySet<string>): string[] => {
    if (graph.nodes.length === 0) {
        return ["The workflow has no steps"];
    }

    if (graph.nodes.length > MAX_RUN_NODES) {
        return [`A workflow can run at most ${String(MAX_RUN_NODES)} steps`];
    }

    if (new Set(graph.nodes.map((node) => node.id)).size !== graph.nodes.length) {
        return ["Two steps of the workflow have the same id"];
    }

    const unknown = graph.nodes.find((node) => !knownTypes.has(node.type));

    if (unknown) {
        return [`Unknown step type: ${unknown.type}`];
    }

    return getExecutionOrder(graph.nodes, graph.edges).length === graph.nodes.length ? [] : ["The workflow has a loop, so it could never finish"];
};

const ancestorsOf = (nodeId: string, edges: ReadonlyArray<WorkflowEdge>): Set<string> => {
    const ancestors = new Set<string>();
    const queue = [nodeId];

    while (queue.length > 0) {
        const current = queue.pop();

        for (const edge of edges) {
            if (edge.target !== current || ancestors.has(edge.source)) {
                continue;
            }

            ancestors.add(edge.source);
            queue.push(edge.source);
        }
    }

    return ancestors;
};

/** What a finished step left for the ones after it. */
export interface StepState {
    output?: unknown;
    status: string;
    variables?: Record<string, string>;
}

/**
 * What a step sees: the results of the steps before it, wherever in the graph other steps are by now. The steps wired straight into
 * it come last, so "the input" (`getLastOutput`) is a wired step's result and does not depend on which step finished when.
 */
export const contextOf = (
    run: { graph: RunGraph; orgId?: string; runId: string; variables?: Record<string, string> },
    states: ReadonlyMap<string, StepState>,
    nodeId: string,
): ExecutionContext => {
    const { graph } = run;
    const ancestors = ancestorsOf(nodeId, graph.edges);
    const direct = new Set(getSourceNodes(nodeId, graph.edges));
    const order = getExecutionOrder(graph.nodes, graph.edges).filter((id) => ancestors.has(id));
    const context: ExecutionContext = { data: {}, graph, nodeOutputs: {}, orgId: run.orgId, runId: run.runId, variables: { ...run.variables } };

    for (const id of [...order.filter((source) => !direct.has(source)), ...order.filter((source) => direct.has(source))]) {
        const state = states.get(id);

        if (state?.status !== "completed") {
            continue;
        }

        Object.assign(context.variables, state.variables);

        if (state.output !== undefined) {
            storeOutput(context, id, state.output, graph.nodes.find((node) => node.id === id)?.data.label as string | undefined);
        }
    }

    return context;
};

export type StepResult = NodeExecutionResult & { variables?: Record<string, string> };

/** The parameters an advanced-controls step sets for the generation steps after it; its input passes through. */
const executeAdvancedControlsNode = (node: WorkflowNode, input: unknown): StepResult => {
    const data = node.data as {
        cfgScale?: number;
        clipSkip?: number;
        sampler?: string;
        scheduler?: string;
        seed?: number;
        steps?: number;
        useRandomSeed?: boolean;
    };

    return {
        output: input,
        success: true,
        variables: {
            ...(data.cfgScale !== undefined && { cfg_scale: String(data.cfgScale) }),
            ...(data.clipSkip !== undefined && { clip_skip: String(data.clipSkip) }),
            ...(data.sampler && { sampler: data.sampler }),
            ...(data.scheduler && { scheduler: data.scheduler }),
            ...(data.steps !== undefined && { steps: String(data.steps) }),
            seed: String(data.useRandomSeed || data.seed === undefined ? Math.floor(Math.random() * 2_147_483_647) : data.seed),
        },
    };
};

export const INLINE_TYPES: ReadonlySet<string> = new Set(["advanced-controls", "branch", "file", "output", "text"]);

/** Whether a step only rearranges what is already there: it runs in the transaction that reaches it, with no job. */
export const runsInline = (node: WorkflowNode): boolean => INLINE_TYPES.has(node.type) || (node.type === "image" && node.data.mode === "input");

export const runInlineNode = (node: WorkflowNode, context: ExecutionContext): StepResult => {
    switch (node.type) {
        case "advanced-controls": {
            return executeAdvancedControlsNode(node, getLastOutput(context));
        }
        case "branch": {
            return executeBranchNode(node, context);
        }
        case "file": {
            return executeFileNode(node);
        }
        case "image": {
            // Under a URL field name, so a stored picture is kept as a reference and signed again whenever a later step reads it.
            return { output: { imageUrl: node.data.imageUrl ?? "" }, success: true };
        }
        case "output": {
            return executeOutputNode(node, context);
        }
        default: {
            return executeTextNode(node, context);
        }
    }
};

/** The run's result: each output step's value under its label, as a template variable is named; under its id when two share one. */
export const resultOf = (graph: RunGraph, states: ReadonlyMap<string, StepState>): Record<string, unknown> => {
    const result = new Map<string, unknown>();

    for (const node of graph.nodes) {
        const state = states.get(node.id);

        if (node.type !== "output" || state?.status !== "completed") {
            continue;
        }

        const label = typeof node.data.label === "string" ? node.data.label.trim().toLowerCase().replaceAll(/\s+/g, "_") : "";

        result.set(label === "" || result.has(label) ? node.id : label, state.output ?? null);
    }

    return Object.fromEntries(result);
};
