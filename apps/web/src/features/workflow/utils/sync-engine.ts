/**
 * The one way an open workflow is saved, and the one way a change made elsewhere is taken in (no React: the hook binds it to the page).
 *
 * Autosave, Ctrl+S, Run, leaving the page and opening another workflow all call into one loop: find what the canvas has that the server has not
 * (`diffGraphs`), send the first part of it, apply the answer, and go on until nothing is left. A failed save is tried again with a growing delay and
 * says so; the canvas stays as it is, and what arrives from elsewhere is merged into it, never over it (`reconcile`). A step changed on both
 * sides waits for the person's choice and is left out of the saves, so everything else goes on being saved.
 */
import { getErrorCode } from "@lunora/react";

import type { useWorkflowStore } from "../stores/workflow-store";
import type { WorkflowContent } from "../types";
import type { Base, Changes, Conflict, SavedEdge, SavedNode, SyncGraph, WorkflowPatch, WorkflowPatchResult } from "./graph-sync";
import { acknowledge, baseOf, diffGraphs, firstChunk, isEmptyChange, isEmptyPatch, outOfGroup, reconcile, stable } from "./graph-sync";
import { stripResolvedImageUrl } from "./resolved-image";

/** What the server has: the graph and the revision it is at (`0` for a workflow saved before revisions). */
export interface Arrival extends SyncGraph {
    revision: number;
}

export interface SyncTransport {
    /** The graph as the server has it now, read again (for a save that found the tab too far behind). */
    reload: () => Promise<Arrival>;
    savePatch: (baseRevision: number, changes: WorkflowPatch) => Promise<WorkflowPatchResult>;
    /** For a tab that has not switched to patches: the whole graph, as tabs did before. */
    saveWhole: (content: WorkflowContent) => Promise<unknown>;
}

/** Where the save stands, for the person. `retrying` carries when the next try is; `failed` is a save that no retry will mend. */
export type SyncPhase = "failed" | "pending" | "retrying" | "saved" | "saving";

export interface SyncStatus {
    attempt: number;
    conflicts: Conflict[];
    phase: SyncPhase;
    /** When the next try is, in milliseconds since 1970. */
    retryAt: number | null;
}

export type FlushResult = { ok: true } | { ok: false; reason: "conflict" | "failed" | "stopped" };

export interface SyncOptions {
    debounceMs?: number;
    /** `patch` sends what changed; `whole` is the save of tabs before patches, kept while the switch is off. */
    mode: "patch" | "whole";
    now?: () => number;
    onStatus?: (status: SyncStatus) => void;
    projectId: string;
    /** Runs a store write that must not become an undo step. */
    quiet?: (apply: () => void) => void;
    retryFirstMs?: number;
    retryMaxMs?: number;
    store: typeof useWorkflowStore;
    transport: SyncTransport;
}

const DEFAULT_DEBOUNCE_MS = 1500;
const DEFAULT_RETRY_FIRST_MS = 1000;
const DEFAULT_RETRY_MAX_MS = 30_000;
/** A save of a workflow that was left is tried again this often before it is given up. */
const LEFT_BEHIND_ATTEMPTS = 6;
const MAX_LOOPS = 200;
const MAX_RELOADS = 3;

/** Codes of a save that no later try mends: the same request gets the same answer. */
const FINAL_CODES: ReadonlySet<string> = new Set(["FORBIDDEN", "NOT_FOUND", "PAYLOAD_TOO_LARGE", "UNAUTHORIZED"]);

const noop = (apply: () => void): void => {
    apply();
};

/** The steps of an arrival as this tab compares them: a resolved display address is not part of a step, and a step with no `rev` has `0`. */
const normalized = (arrival: Arrival): Arrival => {
    return {
        ...arrival,
        nodes: arrival.nodes.map((node) => {
            const bare = stripResolvedImageUrl(node as never) as unknown as SavedNode;

            return bare.rev === undefined ? { ...bare, rev: 0 } : bare;
        }),
    };
};

/** A graph as text for telling whether it changed: without `rev`s, which the canvas never has. */
const keyOf = (graph: SyncGraph): string =>
    stable({
        edges: graph.edges,
        nodes: graph.nodes.map((node) => ((node as { rev?: number }).rev === undefined ? node : { ...node, rev: undefined })),
    });

export class SyncEngine {
    private base: Base | undefined;

    private closed = false;

    private frozen: SyncGraph | undefined;

    private held = new Map<string, Conflict>();

    private lastKey: string | undefined;

    private loop: Promise<FlushResult> | undefined;

    private readonly options: Required<Pick<SyncOptions, "debounceMs" | "now" | "quiet" | "retryFirstMs" | "retryMaxMs">> & SyncOptions;

    private phase: SyncPhase = "saved";

    private attempt = 0;

    /** Set while a graph taken in is written to the canvas: that write is not an edit, and does not start a save. */
    private applying = false;

    private retryAt: number | null = null;

    private retryTimer: ReturnType<typeof setTimeout> | undefined;

    private saveTimer: ReturnType<typeof setTimeout> | undefined;

    private stashed: Arrival | undefined;

    private stop: (() => void) | undefined;

    constructor(options: SyncOptions) {
        this.options = {
            debounceMs: DEFAULT_DEBOUNCE_MS,
            now: Date.now,
            quiet: noop,
            retryFirstMs: DEFAULT_RETRY_FIRST_MS,
            retryMaxMs: DEFAULT_RETRY_MAX_MS,
            ...options,
        };
    }

    get projectId(): string {
        return this.options.projectId;
    }

    /** Begins with the graph the canvas was loaded from. Changes made on the canvas since are found by the first save. */
    start(arrival: Arrival): void {
        const { store, mode } = this.options;

        if (mode === "patch") {
            this.base = baseOf(normalized(arrival), arrival.revision);
        } else {
            this.lastKey = keyOf(arrival);
        }

        this.stop = store.subscribe(
            (state) => [state.nodes, state.edges] as const,
            () => {
                this.touch();
            },
            { equalityFn: (a, b) => a[0] === b[0] && a[1] === b[1] },
        );

        if (store.getState().isDirty) {
            this.touch();
        }
    }

    /** Something changed on the canvas: saves after the pause. Not while a try is waiting its turn, which sends everything then. */
    touch(): void {
        if (this.closed || this.applying || this.retryTimer !== undefined || (this.base === undefined && this.options.mode === "patch")) {
            return;
        }

        clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => {
            this.saveTimer = undefined;
            void this.run();
        }, this.options.debounceMs);

        if (this.phase === "saved") {
            this.report("pending");
        }
    }

    /** Takes in the graph the server has now: another tab's save, or the answer to this one coming back. */
    receive(arrival: Arrival): void {
        if (this.closed) {
            return;
        }

        if (this.options.mode === "whole") {
            this.receiveWhole(arrival);

            return;
        }

        if (this.base === undefined) {
            this.start(arrival);

            return;
        }

        if (this.loop !== undefined) {
            // A save is on its way: what arrives now may or may not hold it, so it waits for the answer.
            if (this.stashed === undefined || arrival.revision >= this.stashed.revision) {
                this.stashed = arrival;
            }

            return;
        }

        this.take(arrival, false);
    }

    /** Saves everything now, and says whether it all got there. Every way of saving goes through here. */
    async flush(): Promise<FlushResult> {
        if (this.closed && this.frozen === undefined) {
            return { ok: false, reason: "stopped" };
        }

        clearTimeout(this.saveTimer);
        this.saveTimer = undefined;

        return await this.run(true);
    }

    /** The person's choice for a step that was changed on both sides. */
    resolve(id: string, choice: "mine" | "theirs"): void {
        const { base } = this;
        const conflict = this.held.get(id);

        if (base === undefined || conflict === undefined || this.closed) {
            return;
        }

        const held = new Map(this.held);
        const nothing: Changes = { edges: [], nodes: [], removeEdgeIds: [], removeNodeIds: [] };

        held.delete(id);
        this.held = held;

        if (choice === "theirs") {
            this.applyToCanvas(conflict.theirs === null ? { ...nothing, removeNodeIds: [id] } : { ...nothing, nodes: [conflict.theirs] });
        } else if (conflict.kind === "removed") {
            this.applyToCanvas({ ...nothing, removeNodeIds: [id] });
        } else if (conflict.kind === "group") {
            const mine = this.local().nodes.find((node) => node.id === id);

            if (mine) {
                this.applyToCanvas({ ...nothing, nodes: [outOfGroup(mine, base.nodes)] });
            }
        }

        this.settle();
        this.report();
        void this.run(true);
    }

    /** The page is left, or another workflow opened: what is unsaved is sent from a copy, and the canvas is no longer touched. */
    dispose(): void {
        if (this.closed) {
            return;
        }

        const { mode, store, transport } = this.options;

        this.stop?.();
        clearTimeout(this.saveTimer);
        this.saveTimer = undefined;

        if (mode === "whole") {
            // The canvas is the next workflow's from here on: what is unsaved goes from a copy, after any save that is on its way.
            const content = store.getState().getContent();
            const unsaved = store.getState().isDirty;
            const ahead = this.loop ?? Promise.resolve({ ok: true });
            const sendAfter = async (): Promise<void> => {
                await ahead.catch(() => undefined);
                this.sendLeft(async () => await transport.saveWhole(content), 0);
            };

            clearTimeout(this.retryTimer);
            this.retryTimer = undefined;
            this.closed = true;

            if (unsaved || this.loop !== undefined) {
                void sendAfter();
            }

            return;
        }

        const graph = this.local();

        this.frozen = graph;

        const unsaved = this.base !== undefined && !isEmptyPatch(this.unsent(this.base));

        this.closed = true;

        if (unsaved || this.loop !== undefined) {
            void this.run(true);
        }
    }

    /** The graph as the canvas has it, or as it was when the page was left. */
    private local(): SyncGraph {
        if (this.frozen) {
            return this.frozen;
        }

        const { edges, nodes } = this.options.store.getState().getContent();

        return { edges: edges as unknown as SavedEdge[], nodes: nodes as unknown as SavedNode[] };
    }

    private report(phase: SyncPhase = this.phase): void {
        this.phase = phase;

        if (!this.closed) {
            this.options.onStatus?.({ attempt: this.attempt, conflicts: [...this.held.values()], phase, retryAt: this.retryAt });
        }
    }

    private receiveWhole(arrival: Arrival): void {
        const { store, quiet } = this.options;
        const bare = {
            edges: arrival.edges,
            nodes: arrival.nodes.map((node) => {
                return { ...node, rev: undefined };
            }),
        } as unknown as WorkflowContent;
        const key = keyOf(normalized({ ...arrival, nodes: bare.nodes as unknown as SavedNode[] }));

        // A tab that sends whole graphs takes nothing in while it has unsaved changes or a save on its way: its next save replaces the graph.
        if (this.lastKey === undefined || key === this.lastKey || store.getState().isDirty || this.loop !== undefined) {
            this.lastKey ??= key;

            return;
        }

        quiet(() => {
            store.getState().loadContent({ ...bare, viewport: store.getState().viewport });
        });
        this.lastKey = key;
    }

    /** Merges an arrival into the canvas and the base. */
    private take(arrival: Arrival, compare: boolean): void {
        const { base } = this;

        if (base === undefined || (!compare && arrival.revision < base.revision)) {
            return;
        }

        const merged = reconcile(base, this.local(), normalized(arrival), this.held, compare);

        this.commit(merged.base, merged.changes, merged.conflicts);
    }

    private commit(base: Base, changes: Changes, conflicts: Map<string, Conflict>): void {
        this.base = base;
        this.held = conflicts;

        if (!this.frozen && !isEmptyChange(changes)) {
            this.applyToCanvas(changes);
        }

        this.settle();
        this.report();
    }

    /** What the canvas has that `base` has not, leaving out the steps that wait for a choice. */
    private unsent(base: Base): WorkflowPatch {
        const waiting = new Set(this.held.keys());

        return diffGraphs(base, this.local(), waiting);
    }

    private applyToCanvas(changes: Changes): void {
        this.applying = true;

        try {
            this.options.quiet(() => {
                this.options.store.getState().applyRemote(changes);
            });
        } finally {
            this.applying = false;
        }
    }

    /** The workflow counts as saved only when nothing is left to send and nothing waits for a choice. */
    private settle(): void {
        const { base } = this;

        if (base === undefined || this.closed) {
            return;
        }

        const saved = this.held.size === 0 && isEmptyPatch(this.unsent(base));

        this.options.store.getState().setDirty(!saved);

        if (saved && this.loop === undefined && this.retryTimer === undefined && this.phase !== "failed") {
            this.report("saved");
        } else if (!saved && this.phase === "saved") {
            this.report("pending");
        }
    }

    private run(now = false): Promise<FlushResult> {
        if (this.loop !== undefined) {
            // A save is under way: it goes on until nothing is left, so this waits for it and then looks again.
            const running = this.loop;

            return running.then(async (result) => (result.ok && now ? await this.run(true) : result));
        }

        if (now) {
            clearTimeout(this.retryTimer);
            this.retryTimer = undefined;
        } else if (this.retryTimer !== undefined) {
            return Promise.resolve({ ok: false, reason: "failed" });
        }

        const work = this.options.mode === "patch" ? this.savePatches() : this.saveWhole();
        const running = work.finally(() => {
            this.loop = undefined;

            if (this.phase === "saving") {
                this.phase = "pending";
            }

            this.drain();
        });

        this.loop = running;

        return running;
    }

    /** What arrived while a save was on its way is taken in once it is over. */
    private drain(): void {
        const arrival = this.stashed;

        this.stashed = undefined;

        if (arrival !== undefined && this.options.mode === "patch") {
            this.take(arrival, false);
        } else {
            this.settle();
        }
    }

    private failed(error: unknown): FlushResult {
        if (this.closed && this.options.mode === "whole") {
            return { ok: false, reason: "stopped" };
        }

        const code = getErrorCode(error);

        if (code !== undefined && FINAL_CODES.has(code)) {
            this.retryAt = null;
            this.report("failed");

            return { ok: false, reason: "failed" };
        }

        this.attempt += 1;

        if (this.closed && this.attempt > LEFT_BEHIND_ATTEMPTS) {
            return { ok: false, reason: "failed" };
        }

        const wait = Math.min(this.options.retryMaxMs, this.options.retryFirstMs * 2 ** (this.attempt - 1));

        this.retryAt = this.options.now() + wait;
        clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            void this.run(true);
        }, wait);
        this.report("retrying");

        return { ok: false, reason: "failed" };
    }

    private succeeded(): void {
        this.attempt = 0;
        this.retryAt = null;
    }

    private async saveWhole(): Promise<FlushResult> {
        const { store, transport } = this.options;

        // A page that was left is saved from the copy `dispose` took: the canvas is the next workflow's by now.
        for (let round = 0; round < MAX_LOOPS && !this.closed; round += 1) {
            const content = store.getState().getContent();
            const key = keyOf(content as unknown as SyncGraph);

            if (key === this.lastKey) {
                break;
            }

            this.report("saving");

            try {
                await transport.saveWhole(content);
            } catch (error) {
                return this.failed(error);
            }

            this.succeeded();
            this.lastKey = key;
        }

        if (this.closed) {
            return { ok: true };
        }

        const now = store.getState().getContent() as unknown as SyncGraph;

        store.getState().setDirty(keyOf(now) !== this.lastKey);
        this.report(store.getState().isDirty ? "pending" : "saved");

        return { ok: true };
    }

    private async savePatches(): Promise<FlushResult> {
        const { transport } = this.options;
        let reloads = 0;
        let last: string | undefined;

        for (let round = 0; round < MAX_LOOPS; round += 1) {
            const { base } = this;

            if (base === undefined) {
                return { ok: false, reason: "failed" };
            }

            const patch = this.unsent(base);

            if (isEmptyPatch(patch)) {
                this.succeeded();

                return this.held.size > 0 ? { ok: false, reason: "conflict" } : { ok: true };
            }

            const chunk = firstChunk(patch, base);
            const signature = `${base.revision}:${stable(chunk)}`;

            // The same save twice in a row changed nothing (the server keeps dropping something): it is not sent again at once.
            if (signature === last) {
                return this.failed(new Error("The save changed nothing"));
            }

            last = signature;
            this.report("saving");

            let result: WorkflowPatchResult;

            try {
                result = await transport.savePatch(base.revision, chunk);
            } catch (error) {
                if (getErrorCode(error) === "BAD_REQUEST" && reloads < MAX_RELOADS) {
                    reloads += 1;
                    await this.reloaded();
                    continue;
                }

                return this.failed(error);
            }

            this.succeeded();

            if (result.status === "behind") {
                reloads += 1;

                if (reloads > MAX_RELOADS) {
                    return this.failed(new Error("The workflow could not be brought up to date"));
                }

                await this.reloaded();
                continue;
            }

            const acked = acknowledge(base, chunk, result, this.local(), this.held);

            this.commit(acked.base, acked.changes, acked.conflicts);

            if (this.stashed !== undefined) {
                const arrival = this.stashed;

                this.stashed = undefined;
                this.take(arrival, false);
            }
        }

        return this.failed(new Error("The save did not finish"));
    }

    /** Reads the graph again and merges it the way a graph taken anew is: by what differs, since the revisions no longer line up. */
    private async reloaded(): Promise<void> {
        try {
            const fresh = await this.options.transport.reload();

            this.take(fresh, true);
        } catch {
            // The next round sends the same save and fails the same way, which is reported.
        }
    }

    /** A save of a workflow that was left, tried again a few times. */
    private sendLeft(send: () => Promise<unknown>, tries: number): void {
        send().catch(() => {
            if (tries + 1 < LEFT_BEHIND_ATTEMPTS) {
                setTimeout(
                    () => {
                        this.sendLeft(send, tries + 1);
                    },
                    Math.min(this.options.retryMaxMs, this.options.retryFirstMs * 2 ** tries),
                );
            }
        });
    }
}
