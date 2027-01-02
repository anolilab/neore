/**
 * What the editor saves and takes in, apart from React and the store (pure).
 *
 * The editor keeps a `Base`: the graph as the server last had it, with each step's `rev`. What a person has not saved is the difference
 * between the base and the canvas, so nothing is tracked per edit. A save sends that difference as a patch; the server's answer is applied to
 * the base; a graph that arrives (another tab's save, or the echo of this one) is merged three ways: base, canvas, arrival. A step changed on
 * one side only is taken over; a step changed on both sides, differently, is a `Conflict` and stays as the person has it until they choose.
 * A step is the unit of a conflict, as it is of the server's merge (`@neore/backend/workflow/graph-patch`, whose functions this reuses).
 */
import type { WorkflowEdge as SavedEdge, WorkflowNode as SavedNode, WorkflowPatch, WorkflowPatchResult } from "@neore/backend/agent/validators";
import { MAX_PATCH_ITEMS, mergePatch, sameContent, withoutRev } from "@neore/backend/workflow/graph-patch";

export interface SyncGraph {
    edges: SavedEdge[];
    nodes: SavedNode[];
}

/** The graph as the server has it: steps with their `rev`, and the revision it is at. */
export interface Base extends SyncGraph {
    /** Wires the last save put and the server dropped (a step of them is gone there): not put again until something arrives that changes the base. */
    dropped?: ReadonlySet<string>;
    revision: number;
    /** The view the server has: this tab sends its own when it differs, and never takes one in. */
    viewport?: { x: number; y: number; zoom: number };
}

/** What I did to a step that somebody else also changed: `edited` it, `removed` it, or put it `group`ed into a group that is gone. */
export type ConflictKind = "edited" | "group" | "removed";

/** A step changed on both sides. `theirs` is the step as the server has it, `null` once it is gone. The step stays as the person has it. */
export interface Conflict {
    id: string;
    kind: ConflictKind;
    /** Wires of this step that they removed while the step waits for a choice: the person's copy keeps them, and "use theirs" drops them. */
    removedEdges?: string[];
    theirs: SavedNode | null;
}

/** What to do to the canvas to take an arrival in: steps to set (with the place to put them), ids to remove, wires to set and remove. */
export interface Changes {
    edges: SavedEdge[];
    nodes: SavedNode[];
    removeEdgeIds: string[];
    removeNodeIds: string[];
}

export interface Reconciled {
    base: Base;
    changes: Changes;
    conflicts: Map<string, Conflict>;
}

/** Changes of one kind in a save are at most this many (the server's limit); a whole graph is sent as several saves. */
export const MAX_ITEMS = MAX_PATCH_ITEMS;

/** The size of one save, counted in characters of its JSON: well under the server's limit of 2,000,000 bytes at three bytes a character. */
export const MAX_CHUNK_CHARACTERS = 600_000;

const EMPTY: ReadonlySet<string> = new Set();

const revOf = (node: { rev?: number }): number => node.rev ?? 0;

const isPlain = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The value as text with every object's keys in order and a key that holds nothing left out: two values that mean the same give the same text. */
export const stable = (value: unknown): string =>
    JSON.stringify(value, (_key, inner: unknown) =>
        isPlain(inner)
            ? Object.fromEntries(
                  Object.entries(inner)
                      .filter(([, entry]) => entry !== null && entry !== undefined)
                      .toSorted(([a], [b]) => (a < b ? -1 : 1)),
              )
            : inner,
    );

const contentMemo = new WeakMap<object, WeakMap<object, boolean>>();

/** The same step's content, as the server compares it. Remembered per pair of objects: a canvas with hundreds of steps compares only those that changed. */
export const sameStep = (a: SavedNode, b: SavedNode): boolean => {
    if (a === b) {
        return true;
    }

    const known = contentMemo.get(a)?.get(b);

    if (known !== undefined) {
        return known;
    }

    const same = sameContent(a, b);

    if (!contentMemo.has(a)) {
        contentMemo.set(a, new WeakMap());
    }

    contentMemo.get(a)?.set(b, same);

    return same;
};

/** A field that holds a link to a stored file (`url`, `imageUrl`, `imageUrls`, …): the only place a signed address is written. */
const URL_FIELD_NAME = /urls?$/iu;

const SIGNATURE_PARAMETERS = ["bucket", "exp", "method", "sig"] as const;

const WEB_ADDRESS = /^https?:\/\//iu;

/** An address our storage signed (`?exp=…&method=GET&bucket=…&sig=…`) without those four parameters; anything else, and every other parameter, stays. */
const withoutSignature = (text: string): string => {
    if (!WEB_ADDRESS.test(text) || !text.includes("?")) {
        return text;
    }

    try {
        const url = new URL(text);

        if (SIGNATURE_PARAMETERS.some((name) => !url.searchParams.has(name))) {
            return text;
        }

        for (const name of SIGNATURE_PARAMETERS) {
            url.searchParams.delete(name);
        }

        return url.href;
    } catch {
        return text;
    }
};

/** The value with the signature taken off every stored-file link in it: a link is signed anew on every read, so two reads of one step never agree on it. Text that only looks like an address is left as it is. */
const withoutSignatures = (value: unknown, inUrlField = false): unknown => {
    if (typeof value === "string") {
        return inUrlField ? withoutSignature(value) : value;
    }

    if (Array.isArray(value)) {
        return value.map((item) => withoutSignatures(item, inUrlField));
    }

    return isPlain(value) ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, withoutSignatures(inner, URL_FIELD_NAME.test(key))])) : value;
};

const likenessMemo = new WeakMap<object, WeakMap<object, boolean>>();

/** The same step, or the same but for the signature of its links: what a tab sent and what came back of it, read with newly signed links. */
export const alike = (a: SavedNode, b: SavedNode): boolean => {
    if (sameStep(a, b)) {
        return true;
    }

    const known = likenessMemo.get(a)?.get(b);

    if (known !== undefined) {
        return known;
    }

    const same = sameContent(withoutSignatures(a) as SavedNode, withoutSignatures(b) as SavedNode);

    if (!likenessMemo.has(a)) {
        likenessMemo.set(a, new WeakMap());
    }

    likenessMemo.get(a)?.set(b, same);

    return same;
};

/** A save that went out and whose answer never came back to this tab. */
export interface Sent {
    /** When it was sent, in milliseconds since 1970. */
    at: number;
    baseRevision: number;
    changes: WorkflowPatch;
}

const samePlace = (a: SavedNode, b: SavedNode): boolean => a.position.x === b.position.x && a.position.y === b.position.y;

const edgeMemo = new WeakMap<object, string>();

const edgeKey = (edge: SavedEdge): string => {
    let key = edgeMemo.get(edge);

    if (key === undefined) {
        key = stable(edge);
        edgeMemo.set(edge, key);
    }

    return key;
};

export const sameEdge = (a: SavedEdge, b: SavedEdge): boolean => a === b || edgeKey(a) === edgeKey(b);

const byId = <T extends { id: string }>(items: ReadonlyArray<T>): Map<string, T> => new Map(items.map((item) => [item.id, item] as const));

/** A base from a graph the server sent: a step with no `rev` reads as `0`. */
export const baseOf = (graph: SyncGraph, revision: number, viewport?: Base["viewport"]): Base => {
    return { edges: graph.edges, nodes: graph.nodes.map((node) => (node.rev === undefined ? { ...node, rev: 0 } : node)), revision, viewport };
};

/** How deep a step is in groups, so a group is put before what is in it. */
const depthOf = (id: string, parentOf: ReadonlyMap<string, string | undefined>): number => {
    let depth = 0;
    const seen = new Set([id]);

    for (let parent = parentOf.get(id); parent !== undefined && !seen.has(parent); parent = parentOf.get(parent)) {
        seen.add(parent);
        depth += 1;
    }

    return depth;
};

const moveOf = (node: SavedNode): NonNullable<WorkflowPatch["moveNodes"]>[number] => {
    return { id: node.id, ...(node.parentId !== undefined && { parentId: node.parentId }), position: node.position };
};

/**
 * What the canvas has that the base has not, as a patch. A step put carries the `rev` it started from (a new one none); a step only moved is a
 * move, naming the group it was moved under; a wire is put or removed. Steps in `held` (a conflict waiting for a choice) and the wires to them
 * are left out, so the rest goes on being saved.
 */
export const diffGraphs = (base: Base, local: SyncGraph, held: ReadonlySet<string> = EMPTY): WorkflowPatch => {
    const baseNodes = byId(base.nodes);
    const baseEdges = byId(base.edges);
    const localIds = new Set<string>();
    const parentOf = new Map(local.nodes.map((node) => [node.id, node.parentId] as const));
    const putNodes: SavedNode[] = [];
    const moveNodes: NonNullable<WorkflowPatch["moveNodes"]> = [];
    const removeNodes: NonNullable<WorkflowPatch["removeNodes"]> = [];
    const putEdges: SavedEdge[] = [];
    const removeEdges: string[] = [];

    for (const node of local.nodes) {
        localIds.add(node.id);

        if (held.has(node.id)) {
            continue;
        }

        const before = baseNodes.get(node.id);

        if (before === undefined) {
            putNodes.push(withoutRev(node));
        } else if (sameStep(before, node)) {
            if (!samePlace(before, node)) {
                moveNodes.push(moveOf(node));
            }
        } else {
            putNodes.push({ ...withoutRev(node), rev: revOf(before) });

            // A step put into another group brings its place; in the same group the save never moves it, so a move carries the place.
            if (node.parentId === before.parentId && !samePlace(before, node)) {
                moveNodes.push(moveOf(node));
            }
        }
    }

    for (const before of base.nodes) {
        if (!localIds.has(before.id) && !held.has(before.id)) {
            removeNodes.push({ id: before.id, rev: revOf(before) });
        }
    }

    const localEdgeIds = new Set<string>();
    const nodeIds = new Set(local.nodes.map((node) => node.id));

    for (const edge of local.edges) {
        localEdgeIds.add(edge.id);

        const before = baseEdges.get(edge.id);
        // A wire to a step that is not on the canvas is not drawn and cannot be saved: the server would drop it at every try.
        const joins = nodeIds.has(edge.source) && nodeIds.has(edge.target);

        if (
            joins &&
            (before === undefined || !sameEdge(before, edge)) &&
            !held.has(edge.source) &&
            !held.has(edge.target) &&
            base.dropped?.has(edge.id) !== true
        ) {
            putEdges.push(edge);
        }
    }

    for (const before of base.edges) {
        if (!localEdgeIds.has(before.id) && !held.has(before.source) && !held.has(before.target)) {
            removeEdges.push(before.id);
        }
    }

    return {
        ...(moveNodes.length > 0 && { moveNodes }),
        ...(putEdges.length > 0 && { putEdges }),
        ...(putNodes.length > 0 && { putNodes: putNodes.toSorted((a, b) => depthOf(a.id, parentOf) - depthOf(b.id, parentOf)) }),
        ...(removeEdges.length > 0 && { removeEdges }),
        ...(removeNodes.length > 0 && { removeNodes }),
    };
};

export const isEmptyPatch = (patch: WorkflowPatch): boolean =>
    [patch.moveNodes, patch.putEdges, patch.putNodes, patch.removeEdges, patch.removeNodes].every((items) => items === undefined || items.length === 0);

/**
 * The first part of a patch that one save may hold: at most {@link MAX_ITEMS} changes of a kind and {@link MAX_CHUNK_CHARACTERS} in all, in
 * the order steps, moves, removals, wires. A wire goes only when both its steps are in the base or in this part (else the server drops it, and it
 * would be sent again). What is left is found again by the next {@link diffGraphs}, against the base the answer changed.
 */
export const firstChunk = (patch: WorkflowPatch, base: Base): WorkflowPatch => {
    let room = MAX_CHUNK_CHARACTERS;
    const take = <T>(items: ReadonlyArray<T> | undefined, accept: (item: T) => boolean = () => true): T[] => {
        const taken: T[] = [];

        const candidates = items ?? [];

        for (const item of candidates) {
            if (taken.length >= MAX_ITEMS) {
                break;
            }

            if (!accept(item)) {
                continue;
            }

            const cost = JSON.stringify(item).length;

            // A step past the room still goes when it is the first of the save: the server says so if it is too large.
            if (cost > room && room < MAX_CHUNK_CHARACTERS) {
                break;
            }

            room -= cost;
            taken.push(item);
        }

        return taken;
    };
    const putNodes = take(patch.putNodes);
    const known = new Set([...base.nodes.map((node) => node.id), ...putNodes.map((node) => node.id)]);
    const moveNodes = take(patch.moveNodes);
    const removeNodes = take(patch.removeNodes);
    const removeEdges = take(patch.removeEdges);
    const putEdges = take(patch.putEdges, (edge) => known.has(edge.source) && known.has(edge.target));

    return {
        ...(moveNodes.length > 0 && { moveNodes }),
        ...(putEdges.length > 0 && { putEdges }),
        ...(putNodes.length > 0 && { putNodes }),
        ...(removeEdges.length > 0 && { removeEdges }),
        ...(removeNodes.length > 0 && { removeNodes }),
    };
};

/** The step out of its group, where it is drawn: for "keep mine" on a step put into a group that is gone. */
export const outOfGroup = (node: SavedNode, nodes: ReadonlyArray<SavedNode>): SavedNode => {
    const rest = Object.fromEntries(Object.entries(node).filter(([key]) => key !== "parentId")) as SavedNode;
    const all = byId(nodes);
    let { x, y } = node.position;
    const seen = new Set([node.id]);

    for (let parent = node.parentId === undefined ? undefined : all.get(node.parentId); parent !== undefined && !seen.has(parent.id);) {
        seen.add(parent.id);
        x += parent.position.x;
        y += parent.position.y;
        parent = parent.parentId === undefined ? undefined : all.get(parent.parentId);
    }

    return { ...rest, position: { x, y } };
};

interface Arrival extends SyncGraph {
    revision: number;
}

/**
 * The base with what this tab sent and got no answer for, where the arrival shows the server has it: a step, a removal or a wire that came back
 * as this tab sent it is the person's own, not news from elsewhere. Without this, a step added and deleted again before the push arrives comes
 * back, and one typed over meanwhile is a conflict with oneself.
 */
const adoptSent = (base: Base, arrival: Arrival, unanswered: ReadonlyArray<Sent>): Base => {
    if (unanswered.length === 0) {
        return base;
    }

    const puts = new Map<string, SavedNode>();
    const gone = new Set<string>();
    const wires = new Map<string, SavedEdge>();
    const wiresGone = new Set<string>();

    for (const { changes } of unanswered) {
        const { putEdges = [], putNodes = [], removeEdges = [], removeNodes = [] } = changes;

        for (const node of putNodes) {
            puts.set(node.id, node);
            gone.delete(node.id);
        }

        for (const { id } of removeNodes) {
            gone.add(id);
            puts.delete(id);
        }

        for (const edge of putEdges) {
            wires.set(edge.id, edge);
            wiresGone.delete(edge.id);
        }

        for (const id of removeEdges) {
            wiresGone.add(id);
            wires.delete(id);
        }
    }

    const remote = byId(arrival.nodes);
    const remoteEdges = byId(arrival.edges);
    const known = new Set(base.nodes.map((node) => node.id));
    const adopts = (id: string, before: SavedNode | undefined): SavedNode | undefined => {
        const theirs = remote.get(id);
        const put = puts.get(id);

        return theirs !== undefined && put !== undefined && (before === undefined || revOf(theirs) > revOf(before)) && alike(put, theirs) ? theirs : undefined;
    };
    const nodes = base.nodes.flatMap((node) => {
        if (gone.has(node.id) && !remote.has(node.id)) {
            return [];
        }

        return [adopts(node.id, node) ?? node];
    });

    for (const id of puts.keys()) {
        const adopted = known.has(id) ? undefined : adopts(id, undefined);

        if (adopted !== undefined) {
            nodes.push(adopted);
        }
    }

    const baseEdges = new Map(base.edges.map((edge) => [edge.id, edge] as const));

    for (const [id, edge] of wires) {
        const theirs = remoteEdges.get(id);

        if (theirs !== undefined && sameEdge(edge, theirs)) {
            baseEdges.set(id, theirs);
        }
    }

    for (const id of wiresGone) {
        if (!remoteEdges.has(id)) {
            baseEdges.delete(id);
        }
    }

    return { ...base, edges: [...baseEdges.values()], nodes };
};

/**
 * Takes an arrival into the canvas, three ways against the base. A step is changed remotely when its `rev` is newer than the base's (a graph sent
 * back as it was is not a change, whatever its links' signatures say); with `compare` (a graph taken anew, when the revisions no longer line up) when its `rev` is another one, not only newer.
 * - changed remotely, not here: taken over (a place this side moved stays);
 * - changed here, not remotely: kept, and saved by the next patch;
 * - both, alike: nothing; both, differently, or removed on one side: a conflict.
 * A step in `held` stays as it is, its `theirs` updated. A step I removed that they changed is shown again as theirs until the person chooses.
 */
export const reconcile = (
    earlier: Base,
    local: SyncGraph,
    arrival: Arrival,
    held: ReadonlyMap<string, Conflict> = new Map(),
    compare = false,
    unanswered: ReadonlyArray<Sent> = [],
): Reconciled => {
    const base = adoptSent(earlier, arrival, unanswered);
    const baseNodes = byId(base.nodes);
    const localNodes = byId(local.nodes);
    const remoteNodes = byId(arrival.nodes);
    const conflicts = new Map(held);
    const upserts = new Map<string, SavedNode>();
    const removedIds = new Set<string>();
    const restored = new Set<string>();
    const nextNodes = new Map<string, SavedNode>();
    const conflict = (id: string, kind: ConflictKind, theirs: SavedNode | null): void => {
        const removedEdges = held.get(id)?.removedEdges;

        conflicts.set(id, { id, kind, theirs, ...(removedEdges !== undefined && { removedEdges }) });
    };

    for (const remote of arrival.nodes) {
        const { id } = remote;
        const before = baseNodes.get(id);
        const mine = localNodes.get(id);

        if (held.has(id)) {
            conflict(id, held.get(id)?.kind ?? "edited", remote);
            nextNodes.set(id, remote);
        } else if (before === undefined) {
            nextNodes.set(id, remote);

            if (mine === undefined) {
                upserts.set(id, remote);
            } else if (!alike(mine, remote)) {
                conflict(id, "edited", remote);
            }
        } else if (compare ? revOf(remote) !== revOf(before) : revOf(remote) > revOf(before)) {
            nextNodes.set(id, remote);

            if (mine === undefined) {
                conflict(id, "removed", remote);
                upserts.set(id, remote);
                restored.add(id);
            } else if (sameStep(before, mine)) {
                const moved = !samePlace(before, mine) && mine.parentId === before.parentId && remote.parentId === before.parentId;

                upserts.set(id, moved ? { ...remote, position: mine.position } : remote);
            } else if (!alike(mine, remote)) {
                conflict(id, "edited", remote);
            }
        } else if (!samePlace(before, remote) && remote.parentId === before.parentId) {
            nextNodes.set(id, { ...before, position: remote.position });

            if (mine !== undefined && samePlace(before, mine)) {
                upserts.set(id, { ...mine, position: remote.position });
            }
        } else {
            nextNodes.set(id, before);
        }
    }

    for (const before of base.nodes) {
        if (remoteNodes.has(before.id)) {
            continue;
        }

        const mine = localNodes.get(before.id);

        if (held.has(before.id)) {
            conflict(before.id, held.get(before.id)?.kind ?? "edited", null);
        } else if (mine !== undefined) {
            if (sameStep(before, mine)) {
                removedIds.add(before.id);
            } else {
                conflict(before.id, "edited", null);
            }
        }
    }

    // A member of a group that leaves the canvas stays where it is drawn, not where the group's place made it: its own place is made absolute first.
    for (const member of local.nodes) {
        if (member.parentId !== undefined && removedIds.has(member.parentId) && !removedIds.has(member.id) && !upserts.has(member.id)) {
            upserts.set(member.id, outOfGroup(member, local.nodes));
        }
    }

    const present = (id: string): boolean => (localNodes.has(id) && !removedIds.has(id)) || upserts.has(id);
    // A step in a conflict stays on the canvas as the person has it, with its wires: "keep mine" sends them again.
    const staying = new Set([...conflicts.keys()].filter((id) => localNodes.has(id) || upserts.has(id)));
    const touchesStaying = (edge: SavedEdge): boolean => staying.has(edge.source) || staying.has(edge.target);
    const localEdges = byId(local.edges);
    const baseEdges = byId(base.edges);
    const remoteEdges = byId(arrival.edges);
    const edgeUpserts = new Map<string, SavedEdge>();
    const removeEdgeIds = new Set<string>();

    for (const remote of arrival.edges) {
        const before = baseEdges.get(remote.id);
        const mine = localEdges.get(remote.id);

        if (!present(remote.source) || !present(remote.target)) {
            continue;
        }

        // New there and not here; back with a step that is shown again; or changed there and not here. What I changed or removed stays as I have it.
        if (mine === undefined) {
            if (before === undefined || restored.has(remote.source) || restored.has(remote.target)) {
                edgeUpserts.set(remote.id, remote);
            }
        } else if (before !== undefined && sameEdge(mine, before) && !sameEdge(before, remote)) {
            edgeUpserts.set(remote.id, remote);
        }
    }

    for (const before of base.edges) {
        const mine = localEdges.get(before.id);

        if (!remoteEdges.has(before.id) && mine !== undefined && sameEdge(mine, before)) {
            if (touchesStaying(before)) {
                // The wire stays on the person's canvas with its step, and is remembered as removed there.
                for (const end of [before.source, before.target]) {
                    const waiting = conflicts.get(end);

                    if (waiting !== undefined && !(waiting.removedEdges ?? []).includes(before.id)) {
                        conflicts.set(end, { ...waiting, removedEdges: [...(waiting.removedEdges ?? []), before.id] });
                    }
                }
            } else {
                removeEdgeIds.add(before.id);
            }
        }
    }

    for (const edge of local.edges) {
        if ((removedIds.has(edge.source) || removedIds.has(edge.target)) && !touchesStaying(edge)) {
            removeEdgeIds.add(edge.id);
        }
    }

    return {
        base: {
            edges: arrival.edges,
            nodes: arrival.nodes.flatMap((node) => {
                const next = nextNodes.get(node.id);

                return next === undefined ? [] : [next];
            }),
            revision: compare ? arrival.revision : Math.max(base.revision, arrival.revision),
            viewport: base.viewport,
        },
        changes: { edges: [...edgeUpserts.values()], nodes: [...upserts.values()], removeEdgeIds: [...removeEdgeIds], removeNodeIds: [...removedIds] },
        conflicts,
    };
};

/** Whether a step of the graph is in a group the graph does not have: a refusal names a step as it is now, and its group may be one this tab never saw. */
export const hasDanglingParent = (graph: SyncGraph): boolean => {
    const ids = new Set(graph.nodes.map((node) => node.id));

    return graph.nodes.some((node) => node.parentId !== undefined && !ids.has(node.parentId));
};

export const isEmptyChange = (changes: Changes): boolean =>
    changes.nodes.length === 0 && changes.edges.length === 0 && changes.removeNodeIds.length === 0 && changes.removeEdgeIds.length === 0;

const sameFields = (a: SavedNode, b: SavedNode): boolean => {
    const keys = Object.keys(a);

    return keys.length === Object.keys(b).length && keys.every((key) => (a as Record<string, unknown>)[key] === (b as Record<string, unknown>)[key]);
};

/** The merge copies every step it returns; a step it did not change stays the object it was, so what was compared once is not compared again. */
const keepingObjects = (before: ReadonlyArray<SavedNode>, after: ReadonlyArray<SavedNode>): SavedNode[] => {
    const held = byId(before);

    return after.map((node) => {
        const was = held.get(node.id);

        return was !== undefined && sameFields(was, node) ? was : node;
    });
};

const without = <T extends { id: string }>(items: ReadonlyArray<T> | undefined, ids: ReadonlySet<string>): T[] | undefined =>
    items?.filter((item) => !ids.has(item.id));

/**
 * What a save's answer does: what the server took goes into the base as the server took it (the same function, at the revision it answered with),
 * and what it refused is taken as an arrival of the step as it now stands, so it is merged or becomes a conflict as any other. Wires the
 * server kept because it kept a step stay in the base. A step put into a group that is gone is a conflict of its own: nothing newer says why.
 */
export const acknowledge = (
    base: Base,
    sent: WorkflowPatch,
    result: WorkflowPatchResult,
    local: SyncGraph,
    held: ReadonlyMap<string, Conflict> = new Map(),
    unanswered: ReadonlyArray<Sent> = [],
): Reconciled => {
    const refusedIds = new Set(result.refused.map((refusal) => refusal.id));
    const kept = new Set(result.keptEdges);
    const taken = mergePatch(
        { edges: base.edges, nodes: base.nodes },
        {
            moveNodes: without(sent.moveNodes, refusedIds),
            putEdges: sent.putEdges,
            putNodes: without(sent.putNodes, refusedIds),
            removeEdges: sent.removeEdges?.filter((id) => !kept.has(id)),
            removeNodes: without(sent.removeNodes, refusedIds),
        },
        result.revision,
    );
    // A wire the server dropped (a step of it is gone there) is not in the graph it has, and is not sent again at once: the next thing that arrives says why.
    const dropped = new Set((sent.putEdges ?? []).filter((edge) => result.droppedEdges.includes(edge.id)).map((edge) => edge.id));
    // A step the server refused stays as this tab last knew it, whatever the merge did to it on the way: the step as it now stands is taken in as an arrival below, and is newer.
    const original = byId(base.nodes);
    // The merge also changes steps the save did not name (a member of a removed group is drawn out of it and takes the new `rev`): what this tab knows of those is
    // the old step, not the old text under the new `rev`, so what the server now has of them is news when it arrives.
    const named = new Set([...(sent.putNodes ?? []), ...(sent.moveNodes ?? []), ...(sent.removeNodes ?? [])].map((item) => item.id));
    const next: Base = {
        viewport: sent.viewport ?? base.viewport,
        edges: taken.content.edges.filter((edge) => !dropped.has(edge.id)),
        nodes: keepingObjects(base.nodes, taken.content.nodes).map((node) =>
            refusedIds.has(node.id) || !named.has(node.id) ? (original.get(node.id) ?? node) : node,
        ),
        revision: Math.max(base.revision, result.revision),
    };
    const current = new Map(result.refused.map((refusal) => [refusal.id, refusal.current] as const));
    const nodes = next.nodes.flatMap((node) => {
        const now = current.get(node.id);

        return now === null ? [] : [now === undefined ? node : { ...now, rev: revOf(now) }];
    });

    for (const [id, now] of current) {
        if (now !== null && nodes.every((node) => node.id !== id)) {
            nodes.push({ ...now, rev: revOf(now) });
        }
    }

    const merged = reconcile(next, local, { edges: next.edges, nodes, revision: next.revision }, held, false, unanswered);

    for (const refusal of result.refused) {
        if (refusal.reason === "group" && sent.putNodes?.some((node) => node.id === refusal.id) === true && !merged.conflicts.has(refusal.id)) {
            merged.conflicts.set(refusal.id, { id: refusal.id, kind: "group", theirs: refusal.current });
        }
    }

    return dropped.size === 0 ? merged : { ...merged, base: { ...merged.base, dropped } };
};

export { type WorkflowEdge as SavedEdge, type WorkflowNode as SavedNode, type WorkflowPatch, type WorkflowPatchResult } from "@neore/backend/agent/validators";
