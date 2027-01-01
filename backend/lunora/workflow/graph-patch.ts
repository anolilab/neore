/**
 * Merging one save into the graph as it stands (pure; `write-graph.ts` reads and writes the row).
 *
 * A graph has a revision that moves each time its steps or wires change, and a step has a `rev`: the revision at which its content
 * last changed. A save says which `rev` of a step it started from. A step that has since moved on is refused, with the step as it stands;
 * everything else in the save is kept. Moves, and wires, have no `rev`: the last one wins.
 */
import type { WorkflowContent, WorkflowEdge, WorkflowNode, WorkflowPatch, WorkflowRefusal } from "../agent/validators";
import { normalizeGroups } from "./group-shape";

/** Changes of one kind in one save. Far past what a person changes at once; a save that needs more is a whole graph. */
export const MAX_PATCH_ITEMS = 1000;

/** A save that started this many revisions back, or after the one now stored, is not merged: the graph is loaded again. */
export const MAX_PATCH_LAG = 100;

export const isRevision = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

const isPlain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The value as text with every object's keys in order, so two values that mean the same compare equal. */
const canonical = (value: unknown): string =>
    JSON.stringify(value, (_key, inner: unknown) =>
        isPlain(inner) ? Object.fromEntries(Object.entries(inner).toSorted(([a], [b]) => a.localeCompare(b))) : inner,
    );

const without = <N extends object>(node: N, keys: ReadonlySet<string>): N => Object.fromEntries(Object.entries(node).filter(([key]) => !keys.has(key))) as N;

const REV: ReadonlySet<string> = new Set(["rev"]);
const REV_AND_POSITION: ReadonlySet<string> = new Set(["position", "rev"]);

/** The same step, wherever it sits. */
const sameStep = (a: WorkflowNode, b: WorkflowNode): boolean => canonical(without(a, REV)) === canonical(without(b, REV));
/** The same step's content: a move is not a change to it. */
const sameContent = (a: WorkflowNode, b: WorkflowNode): boolean => canonical(without(a, REV_AND_POSITION)) === canonical(without(b, REV_AND_POSITION));

const revOf = (node: { rev?: number }): number => node.rev ?? 0;

export interface GraphMerge {
    /** Whether the steps or wires differ from what was stored; a view that only moved is not one. */
    changed: boolean;
    /** The graph to store: groups before their members, and no wire to a step that is gone. */
    content: WorkflowContent;
    /** Ids of the wires left out because a step they join is gone. */
    droppedEdges: string[];
    refused: WorkflowRefusal[];
}

const finish = (
    stored: WorkflowContent,
    nodes: ReadonlyArray<WorkflowNode>,
    edges: ReadonlyArray<WorkflowEdge>,
    viewport: WorkflowContent["viewport"],
): Omit<GraphMerge, "refused"> => {
    const ordered = normalizeGroups(nodes);
    const ids = new Set(ordered.map((node) => node.id));
    const joined = (edge: WorkflowEdge): boolean => ids.has(edge.source) && ids.has(edge.target);
    const kept = edges.filter((edge) => joined(edge));
    const droppedEdges = edges.filter((edge) => !joined(edge)).map((edge) => edge.id);

    return {
        changed: canonical({ edges: kept, nodes: ordered }) !== canonical({ edges: stored.edges, nodes: stored.nodes }),
        content: { edges: kept, nodes: ordered, ...(viewport && { viewport }) },
        droppedEdges,
    };
};

/** Whether the put is the stored step once its group is settled: a parent that is no group is dropped on a save, so the same save sent again still says it. */
const sameAfterGroups = (nodes: ReadonlyMap<string, WorkflowNode>, held: WorkflowNode, put: WorkflowNode): boolean => {
    const settled = normalizeGroups([...nodes.values()].map((node) => (node.id === put.id ? put : node))).find((node) => node.id === put.id);

    return settled !== undefined && sameStep(held, settled);
};

/**
 * The graph with a patch's changes taken in, as of `revision`, the one this write will have. A step taken in carries it as its `rev`.
 * A step put with a `rev` that is not newer than the stored one is taken; one the stored graph has already, just so, is done; a new step
 * (no `rev`) is added; a step put or removed against a newer one, or put against one that is gone, is refused.
 */
export const mergePatch = (stored: WorkflowContent, patch: WorkflowPatch, revision: number): GraphMerge => {
    const nodes = new Map(stored.nodes.map((node) => [node.id, node] as const));
    const edges = new Map(stored.edges.map((edge) => [edge.id, edge] as const));
    const refused: WorkflowRefusal[] = [];
    const { moveNodes = [], putEdges = [], putNodes = [], removeEdges = [], removeNodes = [] } = patch;

    // A step named twice in one save is taken, or refused, once: the answer carries each refused step once.
    const handled = new Set<string>();

    for (const put of putNodes) {
        if (handled.has(put.id)) {
            continue;
        }

        handled.add(put.id);

        const held = nodes.get(put.id);

        if (held === undefined) {
            if (put.rev === undefined) {
                nodes.set(put.id, { ...put, rev: revision });
            } else {
                refused.push({ current: null, id: put.id, reason: "removed" });
            }
        } else if (!sameStep(held, put) && !sameAfterGroups(nodes, held, put)) {
            if (revOf(held) > (put.rev ?? 0)) {
                refused.push({ current: held, id: put.id, reason: "changed" });
            } else {
                nodes.set(put.id, { ...put, rev: revision });
            }
        }
    }

    for (const { id, position } of moveNodes) {
        const held = nodes.get(id);

        if (held !== undefined && (held.position.x !== position.x || held.position.y !== position.y)) {
            nodes.set(id, { ...held, position });
        }
    }

    for (const { id, rev } of removeNodes) {
        const held = nodes.get(id);

        if (held === undefined || handled.has(id)) {
            continue;
        }

        handled.add(id);

        if (revOf(held) > (rev ?? 0)) {
            refused.push({ current: held, id, reason: "changed" });
        } else {
            nodes.delete(id);
        }
    }

    for (const id of removeEdges) {
        edges.delete(id);
    }

    for (const edge of putEdges) {
        edges.set(edge.id, edge);
    }

    return { ...finish(stored, [...nodes.values()], [...edges.values()], stored.viewport), refused };
};

/**
 * A whole graph put in place of the stored one, as tabs opened before patches send it. The server stamps the `rev`s: a step whose content
 * is what was stored keeps its `rev`, so an old tab that saves after every change does not make every step look changed to a new one.
 */
export const replaceGraph = (stored: WorkflowContent, incoming: WorkflowContent, revision: number): GraphMerge & { viewportChanged: boolean } => {
    const held = new Map(stored.nodes.map((node) => [node.id, node] as const));
    const nodes = incoming.nodes.map((node) => {
        const before = held.get(node.id);
        const bare = without(node, REV);

        if (before === undefined || !sameContent(before, node)) {
            return { ...bare, rev: revision };
        }

        return before.rev === undefined ? bare : { ...bare, rev: before.rev };
    });

    return {
        ...finish(stored, nodes, incoming.edges, incoming.viewport),
        refused: [],
        viewportChanged: canonical(incoming.viewport) !== canonical(stored.viewport),
    };
};

/** A graph without the `rev`s its steps carried: a copy starts again from none. */
export const withoutRevs = <C extends { nodes: ReadonlyArray<object> }>(content: C): C => {
    return {
        ...content,
        nodes: content.nodes.map((node) => without(node, REV)),
    };
};
