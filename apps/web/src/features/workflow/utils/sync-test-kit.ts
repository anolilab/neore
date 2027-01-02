/**
 * A server for tests of the editor's save, and editors to put in front of it. The server keeps a graph as the real one does: a save goes through
 * the real `mergePatch` (or `replaceGraph`, for a tab that sends whole graphs), with the checks `write-graph.ts` makes around it.
 */
/* eslint-disable no-param-reassign -- the kit's editors share one fake server that they tell who is saving and how many requests are out */
import { MAX_PATCH_ITEMS, MAX_PATCH_LAG, mergePatch, replaceGraph, withoutRevs } from "@neore/backend/workflow/graph-patch";
import { vi } from "vitest";

import type { useWorkflowStore } from "../stores/workflow-store";
import type { WorkflowContent, WorkflowNode } from "../types";
import type { SavedEdge, SavedNode, WorkflowPatch, WorkflowPatchResult } from "./graph-sync";
import { forgetLefts } from "./left-save";
import type { Arrival, FlushResult, SyncOptions, SyncStatus } from "./sync-engine";
import { SyncEngine } from "./sync-engine";

type SavedViewport = NonNullable<WorkflowPatch["viewport"]>;

export const step = (id: string, label: string, extra: Record<string, unknown> = {}): SavedNode =>
    ({ data: { label }, id, position: { x: 0, y: 0 }, type: "text", ...extra }) as unknown as SavedNode;

export const wire = (id: string, source: string, target: string): SavedEdge => {
    return { id, source, target };
};

const failure = (code: string, message: string): Error => Object.assign(new Error(message), { code });

const clone = <T>(value: T): T => structuredClone(value);

export class FakeServer {
    edges: SavedEdge[];

    nodes: SavedNode[];

    revision = 0;

    /** Saves that reach the server and whose answer is lost on the way back. */
    lostAnswers = 0;

    /** Saves that fail before they reach the server. */
    failures = 0;

    /** What each save that reached the server held, and how. */
    readonly saves: { at: number; by?: string; kind: "patch" | "whole"; patch?: WorkflowPatch; result?: WorkflowPatchResult }[] = [];

    /** Who is saving, for a failure to say. */
    by: string | undefined;

    /** Requests that are out: sent and not answered yet. */
    requests = 0;

    /** The view stored with the graph. */
    viewport: SavedViewport | undefined;

    /** Whether a link to a stored file is signed anew on every read, as the server does: `?exp=..&method=GET&bucket=..&sig=..`. */
    signLinks = false;

    /** Runs once, right after a save is taken and before its answer: another tab's save landing in between. */
    afterNextSave: (() => void) | undefined;

    /** Saves the server refuses because the account saves too often, and how long it says to wait. */
    throttle = { retryAfterMs: 0, times: 0 };

    private signatures = 0;

    private held: Promise<void> | undefined;

    private readonly listeners = new Set<(arrival: Arrival) => void>();

    constructor(graph: { edges?: SavedEdge[]; nodes: SavedNode[] }) {
        this.nodes = graph.nodes.map((node) => {
            return { ...node, rev: node.rev ?? 0 };
        });
        this.edges = graph.edges ?? [];
    }

    /** `getWorkflow` with revisions: what a tab reads. */
    read(): Arrival {
        const nodes = this.signLinks ? this.nodes.map((node) => this.signed(node)) : this.nodes;

        return clone({ edges: this.edges, nodes, revision: this.revision, viewport: this.viewport });
    }

    /** What a tab that asks for no revisions reads. */
    readWithoutRevs(): Arrival {
        const { edges, nodes, revision } = this.read();

        return { edges, nodes: withoutRevs({ nodes }).nodes, revision };
    }

    /** Calls `listener` with the graph now and after every change. */
    subscribe(listener: (arrival: Arrival) => void): () => void {
        this.listeners.add(listener);

        return () => this.listeners.delete(listener);
    }

    /** The next save is slow: it reaches the server only when the returned function is called. */
    hold(): () => void {
        let release = (): void => {};

        this.held = new Promise<void>((resolve) => {
            release = resolve;
        });

        return release;
    }

    /** Waits out a `hold`, once. */
    async arrive(): Promise<void> {
        const { held } = this;

        this.held = undefined;
        await held;
    }

    /** `saveWorkflowPatch`, with the checks of `writeGraph`. */
    savePatch(baseRevision: number, patch: WorkflowPatch): WorkflowPatchResult {
        this.enter();
        this.refuseWhenLimited();

        for (const items of [patch.moveNodes, patch.putEdges, patch.putNodes, patch.removeEdges, patch.removeNodes]) {
            if ((items?.length ?? 0) > MAX_PATCH_ITEMS) {
                throw failure("BAD_REQUEST", "Too many changes of a kind in one save");
            }
        }

        if ([...(patch.putNodes ?? []), ...(patch.removeNodes ?? [])].some((item) => item.rev !== undefined && item.rev > baseRevision)) {
            throw failure("BAD_REQUEST", "A step starts from a later revision than the save does");
        }

        const entry: (typeof this.saves)[number] = { at: Date.now(), by: this.by, kind: "patch", patch: clone(patch) };

        if (this.signLinks) {
            // The server keeps a reference to the file, not its signed address.
            const puts = patch.putNodes ?? [];

            for (const node of puts) {
                const data = node.data as { imageUrl?: unknown };

                if (typeof data.imageUrl === "string") {
                    const [bare] = data.imageUrl.split("?", 1);

                    data.imageUrl = bare;
                }
            }
        }

        this.saves.push(entry);

        let result: WorkflowPatchResult;

        if (baseRevision > this.revision || this.revision - baseRevision > MAX_PATCH_LAG) {
            result = { droppedEdges: [], keptEdges: [], refused: [], revision: this.revision, status: "behind" };
        } else {
            const merge = mergePatch({ edges: this.edges, nodes: this.nodes, viewport: this.viewport }, clone(patch), this.revision + 1);

            this.viewport = merge.content.viewport;

            if (merge.changed) {
                this.nodes = merge.content.nodes;
                this.edges = merge.content.edges;
                this.revision += 1;
            }

            result = { droppedEdges: merge.droppedEdges, keptEdges: merge.keptEdges, refused: clone(merge.refused), revision: this.revision, status: "merged" };
        }

        entry.result = result;

        if (result.status === "merged") {
            this.publish();
        }

        const between = this.afterNextSave;

        this.afterNextSave = undefined;
        between?.();
        this.leave();

        return clone(result);
    }

    /** `updateWorkflowContent`: the whole graph, as tabs before patches send it. */
    saveWhole(content: WorkflowContent): void {
        this.enter();

        const merge = replaceGraph(
            { edges: this.edges, nodes: this.nodes },
            clone(content) as unknown as { edges: SavedEdge[]; nodes: SavedNode[] },
            this.revision + 1,
        );

        this.saves.push({ at: Date.now(), kind: "whole" });

        if (merge.changed) {
            this.nodes = merge.content.nodes;
            this.edges = merge.content.edges;
            this.revision += 1;
            this.publish();
        }

        this.leave();
    }

    /** Somebody else's save, as if from another tab: one step put over what it was, with its current `rev`. */
    put(node: SavedNode): void {
        const held = this.nodes.find((other) => other.id === node.id);

        this.savePatch(this.revision, { putNodes: [held === undefined ? node : { ...node, rev: held.rev }] });
    }

    removeStep(id: string): void {
        const held = this.nodes.find((other) => other.id === id);

        this.savePatch(this.revision, { removeNodes: [{ id, rev: held?.rev }] });
    }

    /** A step with the links of its URL fields signed, each time with another signature. */
    private signed(node: SavedNode): SavedNode {
        const data = node.data as { imageUrl?: unknown };

        if (typeof data.imageUrl !== "string" || data.imageUrl.length === 0) {
            return node;
        }

        this.signatures += 1;

        return {
            ...node,
            data: {
                ...(node.data as { label?: unknown }),
                imageUrl: `${data.imageUrl.split("?", 1)[0]}?exp=${String(1_900_000_000 + this.signatures)}&method=GET&bucket=b&sig=s${String(this.signatures)}`,
            },
        };
    }

    private publish(): void {
        for (const listener of this.listeners) {
            listener(this.read());
        }
    }

    private refuseWhenLimited(): void {
        if (this.throttle.times <= 0) {
            return;
        }

        this.throttle.times -= 1;

        throw Object.assign(failure("TOO_MANY_REQUESTS", "Too many saves"), { data: { retryAfterMs: this.throttle.retryAfterMs } });
    }

    private enter(): void {
        if (this.failures <= 0) {
            return;
        }

        this.failures -= 1;

        throw failure("CONFLICT", "The workflow changed while it was being saved; try again.");
    }

    private leave(): void {
        if (this.lostAnswers <= 0) {
            return;
        }

        this.lostAnswers -= 1;

        throw new TypeError("Failed to fetch");
    }
}

export interface TestEditor {
    engine: SyncEngine;
    statuses: SyncStatus[];
    store: typeof useWorkflowStore;
}

const open: { engine: SyncEngine; unsubscribe: () => void }[] = [];

/** Ends every editor a test opened: none is left listening to a server or a store of a test that is over. */
export const closeEditors = (): void => {
    const editors = [...open];

    open.length = 0;

    for (const { engine, unsubscribe } of editors) {
        unsubscribe();
        engine.dispose();
    }

    forgetLefts();
};

/** A second copy of the store, for a second editor in one test. */
export const freshStore = async (): Promise<typeof useWorkflowStore> => {
    vi.resetModules();

    const fresh = await import("../stores/workflow-store");

    return fresh.useWorkflowStore;
};

const asNodes = (nodes: SavedNode[]): WorkflowNode[] => nodes.map(({ rev: _rev, ...node }) => node) as unknown as WorkflowNode[];

/** A call that fails as the server's calls do: by rejecting. */
const attempt = async <T>(call: () => T): Promise<T> => {
    await Promise.resolve();

    return call();
};

/** A second copy of the store and of its history, for a second editor that can undo. */
export const freshModules = async (): Promise<{ history: typeof import("../stores/history-store"); store: typeof useWorkflowStore }> => {
    vi.resetModules();

    const workflow = await import("../stores/workflow-store");
    const history = await import("../stores/history-store");

    return { history, store: workflow.useWorkflowStore };
};

/** An editor open on the server's workflow: its canvas loaded, its engine started and listening. */
export const openEditor = (
    server: FakeServer,
    store: typeof useWorkflowStore,
    options: Partial<
        Pick<
            SyncOptions,
            "debounceMs" | "isOnline" | "lefts" | "minIntervalMs" | "onHeld" | "onLeftFailed" | "projectId" | "quiet" | "retryFirstMs" | "retryMaxMs" | "userId"
        >
    > & {
        listen?: boolean;
        /** Who this editor is, for a failure to say. */
        name?: string;
    } = {},
): TestEditor => {
    const statuses: SyncStatus[] = [];
    const { listen = true, ...engineOptions } = options;
    const engine = new SyncEngine({
        onStatus: (status) => {
            statuses.push(status);
        },
        // The pacing of autosave is tested by the tests that ask for it; the rest of them save as soon as the pause is over.
        minIntervalMs: 0,
        projectId: "p1",
        store,
        transport: {
            reload: async () => await attempt(() => server.read()),
            savePatch: async (baseRevision, changes) => {
                server.requests += 1;

                try {
                    await server.arrive();

                    return await attempt(() => {
                        server.by = options.name;

                        return server.savePatch(baseRevision, changes);
                    });
                } finally {
                    server.requests -= 1;
                }
            },
        },
        ...engineOptions,
    });
    const arrival = server.read();

    store.getState().reset();
    store.getState().setProjectId(options.projectId ?? "p1");
    store.getState().loadContent({ edges: arrival.edges, nodes: asNodes(arrival.nodes) });
    engine.start(arrival);

    const unsubscribe = listen
        ? server.subscribe((next) => {
              engine.receive(next);
          })
        : () => undefined;

    open.push({ engine, unsubscribe });

    return { engine, statuses, store };
};

export const nodesOf = (store: typeof useWorkflowStore): { id: string; label: unknown; x: number }[] =>
    store.getState().nodes.map((node) => {
        return { id: node.id, label: (node.data as { label?: unknown }).label, x: node.position.x };
    });

/** Changes what a step says, as typing in it does. */
export const typeInto = (store: typeof useWorkflowStore, id: string, label: string): void => {
    store.getState().updateNode(id, { label });
};

export const settled = async (editor: TestEditor): Promise<FlushResult> => await editor.engine.flush();
