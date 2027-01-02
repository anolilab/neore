/**
 * The one way an open workflow is saved, and the one way a change made elsewhere is taken in (no React: the hook binds it to the page).
 *
 * Autosave, Ctrl+S, Run, leaving the page and opening another workflow all call into one loop: send the canvas if it differs from what was last
 * saved, and go on until it does not. A failed save is tried again with a growing delay and says so; the canvas stays as it is.
 */
import { getErrorCode } from "@lunora/react";

import type { useWorkflowStore } from "../stores/workflow-store";
import type { WorkflowContent } from "../types";
import { stripResolvedImageUrl } from "./resolved-image";

/** What the server has: the graph as the page read it. */
export type Arrival = Pick<WorkflowContent, "edges" | "nodes">;

export interface SyncTransport {
    saveWhole: (content: WorkflowContent) => Promise<unknown>;
}

/** Where the save stands, for the person. `retrying` carries when the next try is; `failed` is a save that no retry will mend. */
export type SyncPhase = "failed" | "pending" | "retrying" | "saved" | "saving";

export interface SyncStatus {
    attempt: number;
    phase: SyncPhase;
    /** When the next try is, in milliseconds since 1970. */
    retryAt: number | null;
}

export type FlushResult = { ok: true } | { ok: false; reason: "failed" | "stopped" };

export interface SyncOptions {
    debounceMs?: number;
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

/** Codes of a save that no later try mends: the same request gets the same answer. */
const FINAL_CODES: ReadonlySet<string> = new Set(["FORBIDDEN", "NOT_FOUND", "PAYLOAD_TOO_LARGE", "UNAUTHORIZED"]);

const noop = (apply: () => void): void => {
    apply();
};

const byCodeUnit = (a: string, b: string): number => {
    if (a === b) {
        return 0;
    }

    return a < b ? -1 : 1;
};

/**
 * The content as text for comparing two copies of it: the keys of an object in order, and a key that holds nothing left out. A save comes back
 * with its keys in the order the server wrote them, and the order of the steps and wires, which the canvas depends on, is kept.
 */
const keyOf = (content: Arrival): string =>
    JSON.stringify({ edges: content.edges, nodes: content.nodes.map((node) => stripResolvedImageUrl(node)) }, (_key, value: unknown) =>
        typeof value === "object" && value !== null && !Array.isArray(value)
            ? Object.fromEntries(Object.entries(value).toSorted(([a], [b]) => byCodeUnit(a, b)))
            : value,
    );

export class SyncEngine {
    private attempt = 0;

    private closed = false;

    private lastKey: string | undefined;

    private loop: Promise<FlushResult> | undefined;

    private readonly options: Required<Pick<SyncOptions, "debounceMs" | "now" | "quiet" | "retryFirstMs" | "retryMaxMs">> & SyncOptions;

    private phase: SyncPhase = "saved";

    private retryAt: number | null = null;

    private retryTimer: ReturnType<typeof setTimeout> | undefined;

    private saveTimer: ReturnType<typeof setTimeout> | undefined;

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
        const { store } = this.options;

        this.lastKey = keyOf(arrival);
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
        if (this.closed || this.retryTimer !== undefined) {
            return;
        }

        clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => {
            this.saveTimer = undefined;
            void this.run(false);
        }, this.options.debounceMs);

        if (this.phase === "saved") {
            this.report("pending");
        }
    }

    /**
     * Takes in the graph the server has now. A tab with unsaved changes or a save on its way takes nothing in: its next save replaces the graph
     * (last save wins, as it always did).
     */
    receive(arrival: Arrival): void {
        const { store, quiet } = this.options;
        const key = keyOf(arrival);

        if (this.closed || this.lastKey === undefined || key === this.lastKey || store.getState().isDirty || this.loop !== undefined) {
            this.lastKey ??= key;

            return;
        }

        quiet(() => {
            store.getState().loadContent({ ...arrival, viewport: store.getState().viewport });
        });
        this.lastKey = key;
    }

    /** Saves everything now, and says whether it all got there. Every way of saving goes through here. */
    async flush(): Promise<FlushResult> {
        if (this.closed) {
            return { ok: false, reason: "stopped" };
        }

        clearTimeout(this.saveTimer);
        this.saveTimer = undefined;

        return await this.run(true);
    }

    /** The page is left, or another workflow opened: what is unsaved is sent from a copy, and the canvas is no longer touched. */
    dispose(): void {
        if (this.closed) {
            return;
        }

        const { store, transport } = this.options;
        const content = store.getState().getContent();
        const unsaved = store.getState().isDirty;

        this.stop?.();
        clearTimeout(this.saveTimer);
        clearTimeout(this.retryTimer);
        this.saveTimer = undefined;
        this.retryTimer = undefined;
        this.closed = true;

        if (unsaved || this.loop !== undefined) {
            // After a save that is on its way, so the older graph cannot arrive after the newer.
            const ahead = this.loop ?? Promise.resolve({ ok: true });
            const sendAfter = async (): Promise<void> => {
                await ahead.catch(() => undefined);
                this.sendLeft(async () => await transport.saveWhole(content), 0);
            };

            void sendAfter();
        }
    }

    private report(phase: SyncPhase = this.phase): void {
        this.phase = phase;

        if (!this.closed) {
            this.options.onStatus?.({ attempt: this.attempt, phase, retryAt: this.retryAt });
        }
    }

    private run(now: boolean): Promise<FlushResult> {
        if (this.loop !== undefined) {
            // A save is under way: it goes on until nothing is left, so this waits for it and then looks again.
            return this.loop.then(async (result) => (result.ok && now ? await this.run(true) : result));
        }

        if (now) {
            clearTimeout(this.retryTimer);
            this.retryTimer = undefined;
        } else if (this.retryTimer !== undefined) {
            return Promise.resolve({ ok: false, reason: "failed" });
        }

        const running = this.saveWhole().finally(() => {
            this.loop = undefined;

            if (this.phase === "saving") {
                this.phase = "pending";
            }
        });

        this.loop = running;

        return running;
    }

    private failed(error: unknown): FlushResult {
        if (this.closed) {
            return { ok: false, reason: "stopped" };
        }

        const code = getErrorCode(error);

        if (code !== undefined && FINAL_CODES.has(code)) {
            this.retryAt = null;
            this.report("failed");

            return { ok: false, reason: "failed" };
        }

        this.attempt += 1;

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

    private async saveWhole(): Promise<FlushResult> {
        const { store, transport } = this.options;

        // A page that was left is saved from the copy `dispose` took: the canvas is the next workflow's by now.
        for (let round = 0; round < MAX_LOOPS && !this.closed; round += 1) {
            const content = store.getState().getContent();
            const key = keyOf(content);

            if (key === this.lastKey) {
                break;
            }

            this.report("saving");

            try {
                await transport.saveWhole(content);
            } catch (error) {
                return this.failed(error);
            }

            this.attempt = 0;
            this.retryAt = null;
            this.lastKey = key;
        }

        if (this.closed) {
            return { ok: true };
        }

        const changed = keyOf(store.getState().getContent()) !== this.lastKey;

        store.getState().setDirty(changed);
        this.report(changed ? "pending" : "saved");

        return { ok: true };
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
