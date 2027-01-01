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
import { withoutRev } from "./graph-patch";
import { withoutGroupFields } from "./group-shape";
import { executeTextNode } from "./mention-targets";
import { type Checked, checkValue, jsonInAnswer, type ObjectSchema, parseObjectSchema, parseValueSchema } from "./value-schema";
import { waitSetupProblem } from "./wait-shape";

export type RunGraph = Pick<WorkflowContent, "edges" | "nodes">;

/** Steps a run may have. Every step's row is read together, so this and the size of an output bound one transaction. */
export const MAX_RUN_NODES = 100;

/** Drawn on the canvas, never run. */
const CANVAS_ONLY_TYPES = new Set(["comment", "group"]);

/** The graph as it runs: no canvas-only nodes, none of what places a step on the canvas, and only edges between steps that are there. */
export const runGraphOf = (content: RunGraph): RunGraph => {
    const nodes = content.nodes.filter((node) => !CANVAS_ONLY_TYPES.has(node.type)).map((node) => withoutRev(withoutGroupFields(node)));
    const ids = new Set(nodes.map((node) => node.id));

    return { edges: content.edges.filter((edge) => ids.has(edge.source) && ids.has(edge.target)), nodes };
};

/** The fields a run of this workflow takes, from its input step; `undefined` when it has none. */
export const inputSchemaOf = (graph: RunGraph): Checked<ObjectSchema> | undefined => {
    const node = graph.nodes.find((candidate) => candidate.type === "input");

    return node && parseObjectSchema(node.data.schema ?? { properties: {}, type: "object" });
};

/** The steps that wait for a person or a time (`wait-shape.ts`): the run holds no worker meanwhile. */
export const WAITING_TYPES: ReadonlySet<string> = new Set(["ask", "wait"]);

const waitErrors = (graph: RunGraph): string[] =>
    graph.nodes.flatMap((node) => {
        const problem = WAITING_TYPES.has(node.type) ? waitSetupProblem(node.type, node.data) : undefined;

        return problem === undefined ? [] : [`"${String(node.data.label ?? node.id)}" cannot run: ${problem}`];
    });

/** Where a step declares its result's type. An agent step's is checked with its other settings (`agent-step.ts`). */
const RESULT_TYPE_FIELDS: Readonly<Record<string, string>> = { code: "outputSchema", output: "schema" };

/** Why the types a graph declares cannot be used. */
const typeErrors = (graph: RunGraph): string[] => {
    const inputs = inputSchemaOf(graph);
    const outputs = graph.nodes.flatMap((node) => {
        const raw = node.data[RESULT_TYPE_FIELDS[node.type] ?? ""];
        const schema = raw === undefined ? undefined : parseValueSchema(raw);

        return schema && !schema.ok ? [`The type of a result cannot be used: ${schema.error}`] : [];
    });

    return [
        ...(graph.nodes.filter((node) => node.type === "input").length > 1 ? ["A workflow can have only one input step"] : []),
        ...(inputs && !inputs.ok ? [`The workflow's inputs cannot be used: ${inputs.error}`] : []),
        ...outputs,
    ];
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

    return getExecutionOrder(graph.nodes, graph.edges).length === graph.nodes.length
        ? [...typeErrors(graph), ...waitErrors(graph)]
        : ["The workflow has a loop, so it could never finish"];
};

/** Every step that has finished before `nodeId` runs. */
export const ancestorsOf = (nodeId: string, edges: ReadonlyArray<WorkflowEdge>): Set<string> => {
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

/** The steps a run started again from `nodeId` does anew: that step and everything after it. */
export const stepsFrom = (nodeId: string, edges: ReadonlyArray<WorkflowEdge>): Set<string> =>
    ancestorsOf(
        nodeId,
        edges.map((edge) => {
            return { ...edge, source: edge.target, target: edge.source };
        }),
    ).add(nodeId);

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

export const INLINE_TYPES: ReadonlySet<string> = new Set(["advanced-controls", "branch", "file", "input", "output", "text"]);

/** Whether a step only rearranges what is already there: it runs in the transaction that reaches it, with no job. */
export const runsInline = (node: WorkflowNode): boolean => INLINE_TYPES.has(node.type) || (node.type === "image" && node.data.mode === "input");

/** An output step's value: what is wired into it, as the type the step declares when it declares one. */
const executeTypedOutputNode = (node: WorkflowNode, context: ExecutionContext): StepResult => {
    const result = executeOutputNode(node, context);
    const schema = node.data.schema === undefined ? undefined : parseValueSchema(node.data.schema);

    if (!schema) {
        return result;
    }

    if (!schema.ok) {
        return { error: `The type of a result cannot be used: ${schema.error}`, success: false };
    }

    // A model answers in text; the JSON it wrote is the value.
    const value = typeof result.output === "string" ? (jsonInAnswer(result.output) ?? result.output) : result.output;
    const checked = checkValue(schema.value, schema.value.type === "string" ? result.output : value, { extraFields: "drop" });

    return checked.ok ? { output: checked.value, success: true } : { error: `The result does not fit its type: ${checked.error}`, success: false };
};

export const runInlineNode = (node: WorkflowNode, context: ExecutionContext, inputs?: Readonly<Record<string, unknown>>): StepResult => {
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
        case "input": {
            return { output: inputs ?? {}, success: true };
        }
        case "output": {
            return executeTypedOutputNode(node, context);
        }
        default: {
            return executeTextNode(node, context);
        }
    }
};

/** What each output step's value is called: its label, as a template variable is named; its id when two share one or it has none. */
export const resultNamesOf = (graph: RunGraph): { name: string; node: WorkflowNode }[] => {
    const taken = new Set<string>();

    return graph.nodes
        .filter((node) => node.type === "output")
        .map((node) => {
            const label = typeof node.data.label === "string" ? node.data.label.trim().toLowerCase().replaceAll(/\s+/g, "_") : "";
            const name = label === "" || taken.has(label) ? node.id : label;

            taken.add(name);

            return { name, node };
        });
};

/** The run's result: the value of every output step the run reached, by name. */
export const resultOf = (graph: RunGraph, states: ReadonlyMap<string, StepState>): Record<string, unknown> =>
    Object.fromEntries(
        resultNamesOf(graph).flatMap(({ name, node }) => {
            const state = states.get(node.id);

            return state?.status === "completed" ? [[name, state.output ?? null]] : [];
        }),
    );
