/**
 * What a step carries on the canvas when it belongs to a group: the group it is in (`parentId`) and the size a group is drawn at
 * (`style`, and the `width` and `height` the editor writes when a group is resized). Pure, and shared with the editor
 * (`@neore/backend/workflow/group-shape`). A run never reads any of it (`graph.ts#runGraphOf`).
 */

/** A node id is a short string; a parent named by a longer one is refused. */
export const MAX_PARENT_ID_LENGTH = 128;

/** The largest side of a group, in canvas units: well past any graph a person draws, and small enough to be a size and not a way to stretch a page. */
export const MAX_NODE_SIDE = 100_000;

export const isNodeSide = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_NODE_SIDE;

interface GroupFields {
    height?: unknown;
    parentId?: unknown;
    style?: unknown;
    width?: unknown;
}

const without = <N extends object>(node: N, keys: ReadonlySet<string>): N => Object.fromEntries(Object.entries(node).filter(([key]) => !keys.has(key))) as N;

const PARENT_KEY: ReadonlySet<string> = new Set(["parentId"]);

const GROUP_KEYS: ReadonlySet<string> = new Set(["height", "parentId", "style", "width"]);

const sideOf = (value: unknown): number | undefined => (isNodeSide(value) ? value : undefined);

/** The width and height of a `style`, and nothing else in it; `undefined` when neither is a size. */
const sizeOf = (style: unknown): { height?: number; width?: number } | undefined => {
    if (typeof style !== "object" || style === null) {
        return undefined;
    }

    const { height, width } = style as { height?: unknown; width?: unknown };
    const size = { ...(sideOf(height) !== undefined && { height: height as number }), ...(sideOf(width) !== undefined && { width: width as number }) };

    return Object.keys(size).length === 0 ? undefined : size;
};

/**
 * The node with only a group's fields it may keep: a parent named by a bounded string, a size that is a finite, bounded number.
 * Used where a graph comes from outside (an imported file); a save refuses such a value instead (`agent/validators.ts`).
 */
export const cleanGroupFields = <N extends object>(node: N): N => {
    const { height, parentId, style, width, ...rest } = node as GroupFields & N;
    const cleanStyle = sizeOf(style);

    return {
        ...rest,
        ...(typeof parentId === "string" && parentId.length <= MAX_PARENT_ID_LENGTH && { parentId }),
        ...(sideOf(height) !== undefined && { height }),
        ...(cleanStyle && { style: cleanStyle }),
        ...(sideOf(width) !== undefined && { width }),
    } as N;
};

/** The node without the fields that only place it on the canvas. */
export const withoutGroupFields = <N extends object>(node: N): N => without(node, GROUP_KEYS);

interface Placed {
    id: string;
    parentId?: unknown;
    type: string;
}

/** Each node's parent that is a group among the nodes, is not the node itself and does not lead back to it. A link that would close a loop is not added. */
const parentLinks = (nodes: ReadonlyArray<Placed>): Map<string, string> => {
    const groups = new Set(nodes.flatMap((node) => (node.type === "group" ? [node.id] : [])));
    const parentOf = new Map<string, string>();

    for (const node of nodes) {
        const parent = typeof node.parentId === "string" && node.parentId !== node.id && groups.has(node.parentId) ? node.parentId : undefined;

        if (parent === undefined) {
            continue;
        }

        // `parentOf` holds no loop, so this walk ends.
        let ancestor: string | undefined = parent;

        while (ancestor !== undefined && ancestor !== node.id) {
            ancestor = parentOf.get(ancestor);
        }

        if (ancestor === undefined) {
            parentOf.set(node.id, parent);
        }
    }

    return parentOf;
};

/**
 * The nodes in an order where every group comes before its members, with a `parentId` kept only when it names a group among the nodes
 * that is not the node itself and does not lead back to it. The canvas library needs a parent before its children, and a parent it
 * cannot find or a loop of parents breaks it. Steps are never dropped; the rest keeps its order.
 */
export const normalizeGroups = <N extends Placed>(nodes: ReadonlyArray<N>): N[] => {
    const parentOf = parentLinks(nodes);
    const byId = new Map<string, N>();

    for (const node of nodes) {
        if (!byId.has(node.id)) {
            byId.set(node.id, node);
        }
    }

    const ordered: N[] = [];
    const placed = new Set<N>();

    for (const node of nodes) {
        const pending: N[] = [];

        for (let next: N | undefined = node; next && !placed.has(next); next = byId.get(parentOf.get(next.id) ?? "")) {
            pending.push(next);
            placed.add(next);
        }

        for (const item of pending.toReversed()) {
            const rest = without(item, PARENT_KEY);
            const parent = parentOf.get(item.id);

            ordered.push(parent === undefined ? rest : { ...rest, parentId: parent });
        }
    }

    return ordered;
};

/** A graph with its nodes through {@link normalizeGroups}. */
export const withNormalizedGroups = <C extends { nodes: ReadonlyArray<Placed> }>(content: C): C => {
    return { ...content, nodes: normalizeGroups(content.nodes) };
};
