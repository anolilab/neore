/**
 * Merging one save into the graph as it stands (pure; `write-graph.ts` reads and writes the row).
 *
 * A graph has a revision that moves each time its steps or wires change, and a step has a `rev`: the revision at which its content
 * last changed. A save says which `rev` of a step it started from. A step that has since moved on is refused, with the step as it stands;
 * everything else in the save is kept. Where a step is on the canvas is not its content: a put never moves a step (only a move does,
 * and the last one wins), except into another group, whose place it names. Wires have no `rev`: the last one wins.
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
const PARENT: ReadonlySet<string> = new Set(["parentId"]);

/** The same step's content: where it is on the canvas is not part of it. */
export const sameContent = (a: WorkflowNode, b: WorkflowNode): boolean => canonical(without(a, REV_AND_POSITION)) === canonical(without(b, REV_AND_POSITION));

const revOf = (node: { rev?: number }): number => node.rev ?? 0;

/** A step without the `rev` it carried. */
export const withoutRev = <N extends object>(node: N): N => without(node, REV);

/** A graph without the `rev`s its steps carried: a copy starts again from none. */
export const withoutRevs = <C extends { nodes: ReadonlyArray<object> }>(content: C): C => {
    return { ...content, nodes: content.nodes.map((node) => withoutRev(node)) };
};

/** Steps are stored with the handles a wire has, never with an empty one: the column takes a string or none. */
const cleanEdge = (edge: WorkflowEdge): WorkflowEdge =>
    edge.sourceHandle === null || edge.targetHandle === null
        ? (Object.fromEntries(Object.entries(edge).filter(([, value]) => value !== null)) as WorkflowEdge)
        : edge;

export interface GraphMerge {
    /** Whether the steps or wires differ from what was stored; a view that only moved is not one. */
    changed: boolean;
    /** The graph to store: groups before their members, and no wire to a step that is gone. */
    content: WorkflowContent;
    /** Ids of the wires left out: one that joins a step that is gone, or repeats the id of another. */
    droppedEdges: string[];
    /** Ids of the wires a save meant to remove and that stay, because a step they join was not removed. */
    keptEdges: string[];
    refused: WorkflowRefusal[];
}

const finish = (
    stored: WorkflowContent,
    nodes: ReadonlyArray<WorkflowNode>,
    edges: ReadonlyArray<WorkflowEdge>,
    viewport: WorkflowContent["viewport"],
    repeated: ReadonlyArray<string> = [],
): Omit<GraphMerge, "keptEdges" | "refused"> => {
    const ordered = normalizeGroups(nodes);
    const ids = new Set(ordered.map((node) => node.id));
    const joined = (edge: WorkflowEdge): boolean => ids.has(edge.source) && ids.has(edge.target);
    const kept = edges.filter((edge) => joined(edge)).map((edge) => cleanEdge(edge));

    return {
        changed: canonical({ edges: kept, nodes: ordered }) !== canonical({ edges: stored.edges, nodes: stored.nodes }),
        content: { edges: kept, nodes: ordered, ...(viewport && { viewport }) },
        droppedEdges: [...repeated, ...edges.filter((edge) => !joined(edge)).map((edge) => edge.id)],
    };
};

/** Where a step is on the canvas, not relative to its group: its own place and those of the groups above it, as far as they are known. */
const absolutePosition = (node: WorkflowNode, known: (id: string) => WorkflowNode | undefined): { x: number; y: number } => {
    const seen = new Set([node.id]);
    let { x, y } = node.position;
    let parent = node.parentId;

    while (parent !== undefined && !seen.has(parent)) {
        const group = known(parent);

        if (group === undefined) {
            break;
        }

        seen.add(parent);
        x += group.position.x;
        y += group.position.y;
        parent = group.parentId;
    }

    return { x, y };
};

/**
 * A member whose group was a group as stored and no longer is one (removed, or put as another kind of step) is left where it is drawn: its
 * place becomes absolute and it takes the new `rev`, since leaving its group is a change to it.
 */
const detachFromGone = (nodes: Map<string, WorkflowNode>, was: ReadonlyMap<string, WorkflowNode>, revision: number): void => {
    const known = (id: string): WorkflowNode | undefined => nodes.get(id) ?? was.get(id);

    for (const [id, node] of nodes) {
        if (node.parentId !== undefined && was.get(node.parentId)?.type === "group" && nodes.get(node.parentId)?.type !== "group") {
            nodes.set(id, { ...without(node, PARENT), position: absolutePosition(node, known), rev: revision });
        }
    }
};

/**
 * The graph with a patch's changes taken in, as of `revision`, the one this write will have. A step taken in carries it as its `rev`.
 * A step put with a `rev` that is not newer than the stored one is taken; one the stored graph has already, just so, is done; a new step
 * (no `rev`) is added; a step put or removed against a newer one, or put against one that is gone, is refused. So is a step put into a group
 * that is gone, is none or would close a loop (a group still there as stored takes it, whatever became of the put of the group itself), and a
 * move made under another parent than the step has. A step whose group is removed, or put as another kind of step, stays where it is drawn.
 * Limit: a new step (no `rev`) sent again after another tab removed it is added back; nothing stored tells a resend from a new step.
 */
export const mergePatch = (stored: WorkflowContent, patch: WorkflowPatch, revision: number): GraphMerge & { viewportChanged: boolean } => {
    const was = new Map(stored.nodes.map((node) => [node.id, node] as const));
    const nodes = new Map(was);
    const edges = new Map<string, WorkflowEdge>();
    const repeated: string[] = [];
    const refused: WorkflowRefusal[] = [];
    const refusedIds = new Set<string>();
    const { moveNodes = [], putEdges = [], putNodes = [], removeEdges = [], removeNodes = [] } = patch;
    const putsById = new Map<string, WorkflowNode>();

    for (const edge of stored.edges) {
        if (edges.has(edge.id)) {
            repeated.push(edge.id);
        } else {
            edges.set(edge.id, edge);
        }
    }

    for (const put of putNodes) {
        if (!putsById.has(put.id)) {
            putsById.set(put.id, put);
        }
    }

    // The answer carries each refused step once, however often the save names it.
    const refuse = (id: string, reason: WorkflowRefusal["reason"], current: WorkflowNode | null): void => {
        if (refusedIds.has(id)) {
            return;
        }

        refusedIds.add(id);
        refused.push({ current, id, reason });
    };
    const isGroup = (id: string): boolean => nodes.get(id)?.type === "group";
    // A step may go into a group that is there, as stored or as this save took it, and is not in the step itself.
    const intoNoGroup = (put: WorkflowNode, held: WorkflowNode | undefined): boolean => {
        if (put.parentId === undefined || put.parentId === held?.parentId) {
            return false;
        }

        const seen = new Set<string>();

        for (let above: string | undefined = put.parentId; above !== undefined && !seen.has(above); above = nodes.get(above)?.parentId) {
            if (above === put.id) {
                return true;
            }

            seen.add(above);
        }

        return !isGroup(put.parentId);
    };
    const handled = new Set<string>();
    const keptSteps = new Set<string>();
    const take = (put: WorkflowNode): void => {
        if (handled.has(put.id)) {
            return;
        }

        handled.add(put.id);

        const held = nodes.get(put.id);

        if (held !== undefined && sameContent(held, put)) {
            return;
        }

        if (held === undefined ? put.rev !== undefined : revOf(held) > (put.rev ?? 0)) {
            refuse(put.id, held === undefined ? "removed" : "changed", held ?? null);
        } else if (intoNoGroup(put, held)) {
            refuse(put.id, "group", held ?? null);
        } else {
            nodes.set(put.id, { ...put, position: held !== undefined && put.parentId === held.parentId ? held.position : put.position, rev: revision });
        }
    };

    // Groups first, each after the group it is put into: a step is put only into a group that was taken, never into one that was refused.
    let waiting = [...putsById.values()].filter((put) => put.type === "group");

    while (waiting.length > 0) {
        const waitingIds = new Set(waiting.map((put) => put.id));
        const ready = waiting.filter((put) => put.parentId === undefined || !waitingIds.has(put.parentId));
        const now = new Set((ready.length > 0 ? ready : waiting).map((put) => put.id));

        const due = waiting.filter((candidate) => now.has(candidate.id));

        for (const put of due) {
            take(put);
        }

        waiting = waiting.filter((put) => !now.has(put.id));
    }

    for (const put of putsById.values()) {
        take(put);
    }

    for (const { id, parentId, position } of moveNodes) {
        const held = nodes.get(id);

        if (held === undefined) {
            continue;
        }

        if (held.parentId !== parentId) {
            refuse(id, "changed", held);
        } else if (held.position.x !== position.x || held.position.y !== position.y) {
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
            refuse(id, "changed", held);
            keptSteps.add(id);
        } else {
            nodes.delete(id);
        }
    }

    detachFromGone(nodes, was, revision);

    const keptEdges = new Set<string>();

    for (const id of removeEdges) {
        const edge = edges.get(id);

        if (edge !== undefined && (keptSteps.has(edge.source) || keptSteps.has(edge.target))) {
            keptEdges.add(id);
        } else {
            edges.delete(id);
        }
    }

    const putEdgeIds = new Set<string>();

    for (const edge of putEdges) {
        if (putEdgeIds.has(edge.id)) {
            repeated.push(edge.id);
        } else {
            putEdgeIds.add(edge.id);
            edges.set(edge.id, edge);
        }
    }

    const viewport = patch.viewport ?? stored.viewport;
    const merged = finish(stored, [...nodes.values()], [...edges.values()], viewport, repeated);
    const saved = new Map(merged.content.nodes.map((node) => [node.id, node] as const));
    const stays = new Set(merged.content.edges.map((edge) => edge.id));

    // What the answer says is of the graph that is saved: a step as it is in it, and a wire kept only if it is there and is not named dropped.
    return {
        ...merged,
        viewportChanged: canonical(viewport) !== canonical(stored.viewport),
        keptEdges: [...keptEdges].filter((id) => stays.has(id) && !merged.droppedEdges.includes(id)),
        refused: refused.map((refusal) => {
            return { ...refusal, current: refusal.current === null ? null : (saved.get(refusal.id) ?? null) };
        }),
    };
};

/**
 * A whole graph put in place of the stored one, as tabs opened before patches send it. The server stamps the `rev`s: a step whose content
 * is what was stored keeps its `rev`, so an old tab that saves after every change does not make every step look changed to a new one.
 */
export const replaceGraph = (stored: WorkflowContent, incoming: WorkflowContent, revision: number): GraphMerge & { viewportChanged: boolean } => {
    const held = new Map(stored.nodes.map((node) => [node.id, node] as const));
    const stamped = new Map(
        incoming.nodes.map((node) => {
            const before = held.get(node.id);
            const bare = withoutRev(node);

            if (before === undefined || !sameContent(before, node)) {
                return [node.id, { ...bare, rev: revision }] as const;
            }

            return [node.id, before.rev === undefined ? bare : { ...bare, rev: before.rev }] as const;
        }),
    );

    detachFromGone(stamped, held, revision);

    return {
        ...finish(stored, [...stamped.values()], incoming.edges, incoming.viewport),
        keptEdges: [],
        refused: [],
        viewportChanged: canonical(incoming.viewport) !== canonical(stored.viewport),
    };
};
