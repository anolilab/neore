/** A server for tests of the editor's save, and editors to put in front of it. It keeps the whole graph, as `updateWorkflowContent` does. */
import { vi } from "vitest";

import type { useWorkflowStore } from "../stores/workflow-store";
import type { WorkflowContent, WorkflowNode } from "../types";
import { forgetLefts } from "./left-save";
import type { Arrival, SyncOptions, SyncStatus } from "./sync-engine";
import { SyncEngine } from "./sync-engine";

export const step = (id: string, label: string, extra: Record<string, unknown> = {}): WorkflowNode =>
    ({ data: { label }, id, position: { x: 0, y: 0 }, type: "text", ...extra }) as unknown as WorkflowNode;

const failure = (code: string, message: string): Error => Object.assign(new Error(message), { code });

const clone = <T>(value: T): T => structuredClone(value);

/** A call that fails as the server's calls do: by rejecting. */
const attempt = async <T>(call: () => T): Promise<T> => {
    await Promise.resolve();

    return call();
};

export class FakeServer {
    content: Arrival;

    /** Saves that fail before they reach the server. */
    failures = 0;

    /** Saves that reach the server and whose answer is lost on the way back. */
    lostAnswers = 0;

    readonly saves: { at: number; content: WorkflowContent; projectId: string }[] = [];

    /** Runs once, right after a save is taken and before its answer: another tab's save landing in between. */
    afterNextSave: (() => void) | undefined;

    /** Saves the server refuses because the account saves too often, and how long it says to wait. */
    throttle = { retryAfterMs: 0, times: 0 };

    private held: Promise<void> | undefined;

    private readonly listeners = new Set<(arrival: Arrival) => void>();

    constructor(
        content: Arrival,
        readonly projectId = "p1",
    ) {
        this.content = content;
    }

    /** What a tab reads. */
    read(): Arrival {
        return clone(this.content);
    }

    /** Calls `listener` after every change. */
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

    /** `updateWorkflowContent`. */
    saveWhole(content: WorkflowContent): void {
        if (this.failures > 0) {
            this.failures -= 1;

            throw failure("CONFLICT", "The workflow changed while it was being saved; try again.");
        }

        if (this.throttle.times > 0) {
            this.throttle.times -= 1;

            throw Object.assign(failure("TOO_MANY_REQUESTS", "Too many saves"), { data: { retryAfterMs: this.throttle.retryAfterMs } });
        }

        this.content = clone({ edges: content.edges, nodes: content.nodes });
        this.saves.push({ at: Date.now(), content: clone(content), projectId: this.projectId });

        for (const listener of this.listeners) {
            listener(this.read());
        }

        const between = this.afterNextSave;

        this.afterNextSave = undefined;
        between?.();

        if (this.lostAnswers > 0) {
            this.lostAnswers -= 1;

            throw new TypeError("Failed to fetch");
        }
    }

    labelOf(id: string): unknown {
        return (this.content.nodes.find((node) => node.id === id)?.data as { label?: unknown } | undefined)?.label;
    }

    /** Somebody else's save, as if from another tab. */
    put(node: WorkflowNode): void {
        this.saveWhole({ edges: this.content.edges, nodes: this.content.nodes.map((other) => (other.id === node.id ? node : other)) });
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

/** An editor open on the server's workflow: its canvas loaded, its engine started and listening. */
export const openEditor = (
    server: FakeServer,
    store: typeof useWorkflowStore,
    options: Partial<Pick<SyncOptions, "debounceMs" | "isOnline" | "minIntervalMs" | "onLeftFailed" | "retryFirstMs" | "retryMaxMs">> = {},
): TestEditor => {
    const statuses: SyncStatus[] = [];
    const engine = new SyncEngine({
        onStatus: (status) => {
            statuses.push(status);
        },
        projectId: server.projectId,
        store,
        transport: {
            saveWhole: async (content) => {
                await server.arrive();

                return await attempt(() => server.saveWhole(content));
            },
        },
        ...options,
    });
    const arrival = server.read();

    store.getState().reset();
    store.getState().setProjectId(server.projectId);
    store.getState().loadContent(arrival);
    engine.start(arrival);

    const unsubscribe = server.subscribe((next) => {
        engine.receive(next);
    });

    open.push({ engine, unsubscribe });

    return { engine, statuses, store };
};

export const labelsOf = (store: typeof useWorkflowStore): unknown[] => store.getState().nodes.map((node) => (node.data as { label?: unknown }).label);

/** Changes what a step says, as typing in it does. */
export const typeInto = (store: typeof useWorkflowStore, id: string, label: string): void => {
    store.getState().updateNode(id, { label });
};

export { failure };
