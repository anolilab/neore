/**
 * Workflow Core Module
 *
 * Shared types, utilities, and node executors used by both
 * the action executor and SSE streaming endpoint.
 */
import { type BranchRules, branchRuleOf, evaluatePredicate, INPUT_REFERENCE, UNSUPPORTED_CONDITION_MESSAGE } from "./predicates";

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

const OUTPUT_HANDLE = /^output-(\d+)$/;

/**
 * The branch id an edge out of a branch node carries. The editor draws one handle per branch, `output-<index>`;
 * a handle named after a branch id is read the same way. An edge with neither (a graph from before handles
 * were named) carries no branch and is followed whichever branch was chosen.
 */
const edgeBranchId = (edge: WorkflowEdge, node: WorkflowNode): string | undefined => {
    const { branches } = node.data as Partial<BranchRules>;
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
 * Execute a branch node: branches are tried in order and the first whose rule holds is taken (`predicates.ts`). A branch with
 * no rule is the else branch: it is taken when it is reached. When every branch has a rule and none holds, the first is taken.
 */
export const executeBranchNode = (node: WorkflowNode, context: ExecutionContext): NodeExecutionResult => {
    const data = node.data as unknown as BranchRules;
    const input = getLastOutput(context);
    // A node named `input` keeps its own output under that name.
    const values = { [INPUT_REFERENCE]: input, ...context.nodeOutputs };

    for (const [index, branch] of data.branches.entries()) {
        const { predicate, unsupported } = branchRuleOf(data, index);

        if (unsupported !== undefined) {
            return { error: UNSUPPORTED_CONDITION_MESSAGE, success: false };
        }

        if (!predicate || evaluatePredicate(predicate, values)) {
            return { branchId: branch.id, output: input, success: true };
        }
    }

    return { branchId: data.branches[0]?.id ?? "false", output: input, success: true };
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
