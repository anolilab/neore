/**
 * Workflow Core Module
 *
 * Shared types, utilities, and node executors used by both
 * the action executor and SSE streaming endpoint.
 */

// ============================================================================
// Types
// ============================================================================

/** Node types supported by the workflow executor */
export type WorkflowNodeType =
    | "text"
    | "ai"
    | "image"
    | "img2img"
    | "upscale"
    | "inpaint"
    | "outpaint"
    | "background-removal"
    | "object-editor"
    | "character-ref"
    | "style-ref"
    | "parallel-compare"
    | "video"
    | "image-to-video"
    | "controlnet"
    | "advanced-controls"
    | "audio"
    | "transcription"
    | "code"
    | "file"
    | "output"
    | "branch";

/** Workflow node as stored in the database */
export interface WorkflowNode {
    data: Record<string, unknown>;
    id: string;
    position: { x: number; y: number };
    type: WorkflowNodeType | string;
}

/** Workflow edge connecting nodes */
export interface WorkflowEdge {
    id: string;
    source: string;
    sourceHandle?: string;
    target: string;
    targetHandle?: string;
}

/** Workflow content structure */
export interface WorkflowContent {
    edges: WorkflowEdge[];
    nodes: WorkflowNode[];
    viewport?: { x: number; y: number; zoom: number };
}

/** Execution context passed between nodes */
export interface ExecutionContext {
    /** Current data being passed through the workflow */
    data?: Record<string, unknown>;
    /**
     * The frame extractions of this run, keyed by `<source node id>:<frame kind>`, each the stored
     * file id. A frame wired into two nodes is extracted once, so it is billed once.
     */
    frames?: Map<string, Promise<string>>;
    /** The workflow graph, for inputs that are wired by handle (`resolveVideoInputs`) */
    graph: { edges: WorkflowEdge[]; nodes: WorkflowNode[] };
    /** Outputs from each node, keyed by node ID */
    nodeOutputs: Record<string, unknown>;
    /** The organization whose credits a run's paid clips draw on (`auth/billing.ts`); absent when the user has none. */
    orgId?: string;
    /** This execution's id: a node's charge is keyed on it, so a retried node is charged once. */
    runId: string;
    /** Variables available for template substitution */
    variables: Record<string, string>;
}

/** Result from executing a single node */
export interface NodeExecutionResult {
    /** For branch nodes: which branch to take */
    branchId?: string;
    error?: string;
    output?: unknown;
    success: boolean;
    usage?: {
        completionTokens: number;
        promptTokens: number;
        totalTokens: number;
    };
}

/** Token usage tracking */
export interface TokenUsage {
    completionTokens: number;
    promptTokens: number;
    totalTokens: number;
}

// ============================================================================
// Utilities
// ============================================================================

/**
 * Get the last output from previous nodes (most common input pattern).
 */
export const getLastOutput = (context: ExecutionContext): unknown => {
    const values = Object.values(context.nodeOutputs);

    return values.length > 0 ? values[values.length - 1] : "";
};

/**
 * Get the last output as a string.
 */
export const getLastOutputAsString = (context: ExecutionContext): string => {
    const input = getLastOutput(context);

    return typeof input === "string" ? input : JSON.stringify(input);
};

/**
 * Extract a URL from an input value: a string, or an object's `url` or one of `keys`.
 *
 * Generation nodes answer `{ assets: [{ imageUrl, mimeType }], modelId, prompt }`, so when the
 * object itself carries no URL the first asset is read the same way.
 */
export const extractUrl = (value: unknown, ...keys: string[]): string | undefined => {
    if (typeof value === "string") {
        return value;
    }

    if (typeof value === "object" && value !== null) {
        const object = value as Record<string, unknown>;

        for (const key of ["url", ...keys]) {
            if (typeof object[key] === "string") {
                return object[key] as string;
            }
        }

        const [first] = Array.isArray(object.assets) ? (object.assets as unknown[]) : [];

        if (first !== undefined) {
            return extractUrl(first, ...keys);
        }
    }

    return undefined;
};

/**
 * Store node output in execution context.
 */
export const storeOutput = (context: ExecutionContext, nodeId: string, output: unknown, label?: string): void => {
    context.nodeOutputs[nodeId] = output;

    if (label) {
        context.variables[label.toLowerCase().replaceAll(/\s+/g, "_")] = typeof output === "string" ? output : JSON.stringify(output);
    }
};

/**
 * Accumulate token usage.
 */
export const accumulateUsage = (total: TokenUsage, usage: TokenUsage | undefined): void => {
    if (!usage) {
        return;
    }

    total.promptTokens += usage.promptTokens;
    total.completionTokens += usage.completionTokens;
    total.totalTokens += usage.totalTokens;
};

/**
 * Create initial token usage.
 */
export const createEmptyUsage = (): TokenUsage => {
    return { completionTokens: 0, promptTokens: 0, totalTokens: 0 };
};

// ============================================================================
// Topological Sort
// ============================================================================

/**
 * Get execution order using Kahn's algorithm (topological sort).
 */
export const getExecutionOrder = (nodes: WorkflowNode[], edges: WorkflowEdge[]): string[] => {
    const inDegree = new Map<string, number>();
    const adjacency = new Map<string, string[]>();

    // Initialize
    for (const node of nodes) {
        inDegree.set(node.id, 0);
        adjacency.set(node.id, []);
    }

    // Build adjacency and in-degree
    for (const edge of edges) {
        const targets = adjacency.get(edge.source) ?? [];

        targets.push(edge.target);
        adjacency.set(edge.source, targets);
        inDegree.set(edge.target, (inDegree.get(edge.target) ?? 0) + 1);
    }

    // Kahn's algorithm
    const queue: string[] = [];
    const result: string[] = [];

    // Start with nodes that have no dependencies
    for (const [nodeId, degree] of inDegree) {
        if (degree === 0) {
            queue.push(nodeId);
        }
    }

    while (queue.length > 0) {
        const nodeId = queue.shift()!;

        result.push(nodeId);

        const targets = adjacency.get(nodeId) ?? [];

        for (const target of targets) {
            const newDegree = (inDegree.get(target) ?? 1) - 1;

            inDegree.set(target, newDegree);

            if (newDegree === 0) {
                queue.push(target);
            }
        }
    }

    return result;
};

/**
 * Get the source nodes for a target node (nodes that feed into it).
 */
export const getSourceNodes = (nodeId: string, edges: WorkflowEdge[]): string[] => edges.filter((edge) => edge.target === nodeId).map((edge) => edge.source);

/**
 * Get input for a node from its source nodes.
 */
export const getNodeInput = (nodeId: string, context: ExecutionContext): unknown => {
    const sourceIds = getSourceNodes(nodeId, context.graph.edges);

    if (sourceIds.length === 0) {
        return undefined;
    }

    if (sourceIds.length === 1) {
        return context.nodeOutputs[sourceIds[0]!];
    }

    // Multiple inputs - combine into array
    return sourceIds.map((id) => context.nodeOutputs[id]);
};

/**
 * The upstream node of each edge that feeds `node`, in edge order. The edge is kept because
 * a frame handle is a property of the edge, not of its source node.
 */
export const sourceNodesOf = (node: WorkflowNode, context: ExecutionContext): { edge: WorkflowEdge; node: WorkflowNode }[] => {
    const pairs: { edge: WorkflowEdge; node: WorkflowNode }[] = [];

    for (const edge of context.graph.edges) {
        const source = edge.target === node.id ? context.graph.nodes.find((candidate) => candidate.id === edge.source) : undefined;

        if (source) {
            pairs.push({ edge, node: source });
        }
    }

    return pairs;
};

// ============================================================================
// Synchronous Node Executors
// ============================================================================

/**
 * Execute a code node asynchronously.
 */
export const executeCodeNode = async (node: WorkflowNode, context: ExecutionContext): Promise<NodeExecutionResult> => {
    const data = node.data as {
        code: string;
        language?: "javascript" | "typescript" | "python";
    };

    if (data.language === "python") {
        return { error: "Python execution is not yet supported", success: false };
    }

    const input = getLastOutput(context);

    try {
        // Create a sandboxed function with limited scope

        const sandboxed = new Function(
            "input",
            "context",
            "nodeOutputs",
            "variables",
            `
            "use strict";
            return (async () => {
                ${data.code}
            })();
            `,
        );

        // Execute with timeout protection
        const timeout = new Promise((_resolve, reject) => {
            setTimeout(() => reject(new Error("Code execution timed out (10s limit)")), 10_000);
        });
        const execution = sandboxed(input, context.data ?? {}, context.nodeOutputs, context.variables);
        const result = await Promise.race([execution, timeout]);

        return { output: result, success: true };
    } catch (error) {
        return {
            error: error instanceof Error ? error.message : "Code execution failed",
            success: false,
        };
    }
};

/**
 * Execute an output node - formats and returns the final result.
 */
export const executeOutputNode = (node: WorkflowNode, context: ExecutionContext): NodeExecutionResult => {
    const data = node.data as {
        outputType?: "text" | "image" | "video" | "audio" | "json" | "markdown";
    };

    const input = getLastOutput(context);
    let output: unknown;

    if (data.outputType === "json") {
        try {
            output = typeof input === "string" ? JSON.parse(input) : input;
        } catch {
            output = input;
        }
    } else {
        output = input;
    }

    return { output, success: true };
};

/** A branch condition that is data, not code: `left` is `<node id>.<path>` into the outputs of the nodes that ran. */
export interface BranchPredicate {
    left: string;
    op: "contains" | "eq" | "exists" | "gt" | "lt" | "ne";
    right?: boolean | number | string;
}

/** The value at `<node id>.<path>` in the node outputs, or `undefined` when any step of the path is missing. */
const resolveOutputPath = (nodeOutputs: Record<string, unknown>, reference: string): unknown => {
    const dot = reference.indexOf(".");
    const nodeId = dot === -1 ? reference : reference.slice(0, dot);

    if (!Object.hasOwn(nodeOutputs, nodeId)) {
        return undefined;
    }

    const keys = dot === -1 ? [] : reference.slice(dot + 1).split(".");
    let value: unknown = nodeOutputs[nodeId];

    for (const key of keys) {
        if (typeof value !== "object" || value === null || !Object.hasOwn(value, key)) {
            return undefined;
        }

        value = (value as Record<string, unknown>)[key];
    }

    return value;
};

/** The order of two numbers or two strings; `undefined` for any other pair. */
const compareOrdered = (left: unknown, right: unknown): number | undefined => {
    if ((typeof left === "number" && typeof right === "number") || (typeof left === "string" && typeof right === "string")) {
        return left < right ? -1 : Number(left > right);
    }

    return undefined;
};

/**
 * Evaluate a predicate in plain code. A path that does not resolve makes every operator false (never an
 * exception), and the ordering operators compare two numbers or two strings only.
 */
export const evaluatePredicate = (predicate: BranchPredicate, nodeOutputs: Record<string, unknown>): boolean => {
    const left = resolveOutputPath(nodeOutputs, predicate.left);

    if (left === undefined) {
        return false;
    }

    const { right } = predicate;

    switch (predicate.op) {
        case "contains": {
            if (typeof left === "string") {
                return typeof right === "string" && left.includes(right);
            }

            return Array.isArray(left) && left.includes(right);
        }
        case "eq": {
            return left === right;
        }
        case "exists": {
            return true;
        }
        case "gt": {
            return (compareOrdered(left, right) ?? 0) > 0;
        }
        case "lt": {
            return (compareOrdered(left, right) ?? 0) < 0;
        }
        case "ne": {
            return left !== right;
        }
        default: {
            return false;
        }
    }
};

interface BranchNodeData {
    branches: { condition?: string; id: string; label?: string; predicate?: BranchPredicate }[];
    condition?: string;
}

const OUTPUT_HANDLE = /^output-(\d+)$/;

/**
 * The branch id an edge out of a branch node carries. The editor draws one handle per branch, `output-<index>`;
 * a handle named after a branch id is read the same way. An edge with neither (a graph from before handles
 * were named) carries no branch and is followed whichever branch was chosen.
 */
const edgeBranchId = (edge: WorkflowEdge, node: WorkflowNode): string | undefined => {
    const { branches } = node.data as Partial<BranchNodeData>;
    const handle = edge.sourceHandle ?? "";
    const indexed = OUTPUT_HANDLE.exec(handle);

    if (indexed) {
        return branches?.[Number(indexed[1])]?.id;
    }

    return branches?.find((branch) => branch.id === handle)?.id;
};

/**
 * Decides which nodes a run skips because only an unchosen branch reaches them. Feed it each branch node's
 * `branchId` as the node completes; ask `isSkipped` before running each later node, in execution order.
 * A node is skipped when it has incoming edges and every one is dead: its source was skipped, or its source
 * is a branch node that chose another branch. A node with no incoming edge is never skipped, and a join that
 * one live path still reaches runs.
 */
export const createBranchRouter = (graph: { edges: WorkflowEdge[]; nodes: WorkflowNode[] }) => {
    const nodesById = new Map(graph.nodes.map((node) => [node.id, node]));
    const chosen = new Map<string, string>();
    const skipped = new Set<string>();

    const isDeadEdge = (edge: WorkflowEdge): boolean => {
        if (skipped.has(edge.source)) {
            return true;
        }

        const source = nodesById.get(edge.source);
        const taken = chosen.get(edge.source);

        if (source === undefined || taken === undefined) {
            return false;
        }

        const carried = edgeBranchId(edge, source);

        return carried !== undefined && carried !== taken;
    };

    return {
        choose: (nodeId: string, branchId: string): void => {
            chosen.set(nodeId, branchId);
        },
        isSkipped: (nodeId: string): boolean => {
            const incoming = graph.edges.filter((edge) => edge.target === nodeId);

            if (incoming.length > 0 && incoming.every((edge) => isDeadEdge(edge))) {
                skipped.add(nodeId);

                return true;
            }

            return false;
        },
    };
};

/**
 * Execute a branch node - evaluates conditions to determine which branch to take.
 *
 * Branches are tried in order and the first whose rule holds is taken. A rule is the branch's own `predicate`
 * (data, evaluated in plain code) or `condition` (expression text, kept for graphs that already carry it);
 * the node-level `condition` is the first branch's rule. A branch with no rule is the else branch: it is
 * taken when it is reached, which is how the false side of a one-condition branch node is routed.
 * When every branch has a rule and none holds, the first branch is taken.
 */
export const executeBranchNode = (node: WorkflowNode, context: ExecutionContext): NodeExecutionResult => {
    const data = node.data as unknown as BranchNodeData;

    const input = getLastOutput(context);

    try {
        for (const [index, branch] of data.branches.entries()) {
            if (branch.predicate) {
                if (evaluatePredicate(branch.predicate, context.nodeOutputs)) {
                    return { branchId: branch.id, output: input, success: true };
                }

                continue;
            }

            const condition = branch.condition || (index === 0 ? data.condition : undefined);

            if (!condition) {
                return { branchId: branch.id, output: input, success: true };
            }

            const evalFunction = new Function("input", "context", "nodeOutputs", "variables", `"use strict"; return Boolean(${condition});`);

            const result = evalFunction(input, context.data ?? {}, context.nodeOutputs, context.variables);

            if (result) {
                return { branchId: branch.id, output: input, success: true };
            }
        }

        return { branchId: data.branches[0]?.id ?? "false", output: input, success: true };
    } catch (error) {
        return {
            error: error instanceof Error ? error.message : "Branch evaluation failed",
            success: false,
        };
    }
};

/**
 * Execute a file node - retrieves file content from storage.
 */
export const executeFileNode = (node: WorkflowNode): NodeExecutionResult => {
    const data = node.data as {
        fileId?: string;
        fileName?: string;
        fileType?: string;
        fileUrl?: string;
    };

    if (data.fileUrl) {
        // The stored url is signed and expires; keep the file id beside it so a later run signs the file again
        // (`mediaOf` prefers the id) instead of sending an expired link.
        return {
            output: { ...(data.fileId && { fileId: data.fileId }), name: data.fileName, type: data.fileType, url: data.fileUrl },
            success: true,
        };
    }

    if (!data.fileId) {
        return { error: "No file configured", success: false };
    }

    return {
        output: { fileId: data.fileId, name: data.fileName, type: data.fileType },
        success: true,
    };
};
