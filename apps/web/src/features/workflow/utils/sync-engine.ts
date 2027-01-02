/**
 * The one way an open workflow is saved, and the one way a change made elsewhere is taken in (no React: the hook binds it to the page).
 *
 * Autosave, Ctrl+S, Run, leaving the page and opening another workflow all call into one loop: send the canvas if it differs from what was last
 * saved, and go on until it does not. A failed save is tried again with a growing delay and says so; the canvas stays as it is.
 */
import { getErrorCode, getRetryAfterMs, isRateLimitedError } from "@lunora/react";

import type { useWorkflowStore } from "../stores/workflow-store";
import type { WorkflowContent } from "../types";
import { dropLeft, keepLeft, LeftSave, takeBackLeft } from "./left-save";
import { stripResolvedImageUrl } from "./resolved-image";

/** What the server has: the graph as the page read it. */
export type Arrival = Pick<WorkflowContent, "edges" | "nodes">;

export interface SyncTransport {
    saveWhole: (content: WorkflowContent) => Promise<unknown>;
}

/**
 * Where the save stands, for the person. `retrying` carries when the next try is; `offline` waits for the network; `failed` is a save that
 * no retry will mend.
 */
export type SyncPhase = "failed" | "offline" | "pending" | "retrying" | "saved" | "saving";

export interface SyncStatus {
    attempt: number;
    phase: SyncPhase;
    /** When the next try is, in milliseconds since 1970. */
    retryAt: number | null;
}

/**
 * Why a save did not get through: `failed` is tried again, `refused` never is, `limited` waits for the server's rate limit, `offline` for the
 * network, `stopped` is a page that was left.
 */
export type FlushFailure = "failed" | "limited" | "offline" | "refused" | "stopped";

export type FlushResult = { ok: true } | { ok: false; reason: FlushFailure };

export interface SyncOptions {
    debounceMs?: number;
    /** Whether the network is there. Offline, nothing is sent: a call made then is parked until it comes back, and the page would say "saving" for ever. */
    isOnline?: () => boolean;
    /** The shortest time between two saves made by autosave: a free account may save 20 times a minute. */
    minIntervalMs?: number;
    now?: () => number;
    /** Called when a save of a workflow that was left can never be made (an answer no try mends). */
    onLeftFailed?: (projectId: string) => void;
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
const DEFAULT_MIN_INTERVAL_MS = 4000;
const DEFAULT_RETRY_FIRST_MS = 1000;
const DEFAULT_RETRY_MAX_MS = 30_000;
const MAX_LOOPS = 200;
const RECENT_KEYS = 8;

const isBrowserOnline = (): boolean => globalThis.navigator?.onLine !== false;

/** Codes of a save that no later try mends: the same request gets the same answer. */
const FINAL_CODES: ReadonlySet<string> = new Set(["FORBIDDEN", "NOT_FOUND", "PAYLOAD_TOO_LARGE", "UNAUTHORIZED"]);

const ignore = (): void => {};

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

    private ignored: Arrival | undefined;

    /** What this tab saved lately: a graph that arrives late and equals one of these is the echo of an older save, and is not loaded over newer work. */
    private readonly recentKeys: string[] = [];

    private lastSentAt = -Infinity;

    private limitedUntil = 0;

    private readonly options: Required<Pick<SyncOptions, "debounceMs" | "isOnline" | "minIntervalMs" | "now" | "quiet" | "retryFirstMs" | "retryMaxMs">> &
        SyncOptions;

    private phase: SyncPhase = "saved";

    private retryAt: number | null = null;

    private retryTimer: ReturnType<typeof setTimeout> | undefined;

    private saveTimer: ReturnType<typeof setTimeout> | undefined;

    /** A request of a save of this workflow from before it was opened again: nothing is sent until it is over. */
    private settling: Promise<void> | undefined;

    private stop: (() => void) | undefined;

    constructor(options: SyncOptions) {
        this.options = {
            debounceMs: DEFAULT_DEBOUNCE_MS,
            isOnline: isBrowserOnline,
            minIntervalMs: DEFAULT_MIN_INTERVAL_MS,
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
        const { projectId, quiet, store } = this.options;
        const left = takeBackLeft(projectId);

        this.lastKey = keyOf(arrival);
        this.remember(this.lastKey);

        if (left !== undefined) {
            // This workflow was left with a save that had not gone through: what the person made is back on the canvas, unsaved, and goes from here,
            // after a request of that save that is still out, and its echo is not taken for news.
            this.settling = left.outstanding;
            this.remember(keyOf(left.content));
            quiet(() => {
                store.getState().loadContent(left.content);
                store.getState().setDirty(true);
            });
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
        if (this.closed || this.retryTimer !== undefined) {
            return;
        }

        const { debounceMs, minIntervalMs, now } = this.options;
        const wait = Math.max(debounceMs, this.lastSentAt + minIntervalMs - now(), this.limitedUntil - now());

        clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => {
            this.saveTimer = undefined;
            void this.run(false);
        }, wait);

        if (this.phase === "saved") {
            this.report("pending");
        }
    }

    /**
     * Takes in the graph the server has now. A tab with unsaved changes or a save on its way takes nothing in yet: its next save replaces the
     * graph (last save wins, as it always did), and the last graph it left out is looked at again once the canvas is clean.
     */
    receive(arrival: Arrival): void {
        if (this.closed) {
            return;
        }

        this.lastKey ??= keyOf(arrival);
        this.ignored = arrival;
        this.catchUp(false);
    }

    /** The network went or came back. */
    setOnline(online: boolean): void {
        if (this.closed) {
            return;
        }

        if (online) {
            void this.run(true);
        } else if (this.loop !== undefined || this.phase !== "saved") {
            this.report("offline");
        }
    }

    /** Saves everything now, and says whether it all got there. Every way of saving goes through here. */
    async flush(): Promise<FlushResult> {
        if (this.closed) {
            return { ok: false, reason: "stopped" };
        }

        clearTimeout(this.saveTimer);
        this.saveTimer = undefined;

        if (!this.options.isOnline()) {
            this.report("offline");

            return { ok: false, reason: "offline" };
        }

        if (this.limitedUntil > this.options.now()) {
            return { ok: false, reason: "limited" };
        }

        return await this.run(true);
    }

    /** The page is left, or another workflow opened: what is unsaved is sent from a copy, and the canvas is no longer touched. */
    dispose(): void {
        if (this.closed) {
            return;
        }

        const { projectId, store } = this.options;
        const content = store.getState().getContent();
        const unsaved = store.getState().isDirty;

        this.stop?.();
        clearTimeout(this.saveTimer);
        clearTimeout(this.retryTimer);
        this.saveTimer = undefined;
        this.retryTimer = undefined;
        this.closed = true;

        if (unsaved || this.loop !== undefined) {
            // Kept per workflow until it gets there, and after a save that is on its way, so the older graph cannot arrive after the newer.
            const left = new LeftSave(content);
            const ahead = (this.loop ?? Promise.resolve({ ok: true })).then(ignore).catch(ignore);
            const sendAfter = async (): Promise<void> => {
                await ahead;
                await this.sendLeft(projectId, left, 0);
            };

            left.waitFor(ahead);
            keepLeft(projectId, left);
            void sendAfter();
        }
    }

    /**
     * Loads the last graph that arrived, if the canvas is clean now and it is not what was saved. One that was left out while a save was on its
     * way and equals what this tab saved lately is the echo of an older save, and is not loaded over newer work.
     */
    private catchUp(wasLeftOut: boolean): void {
        const { ignored } = this;
        const { quiet, store } = this.options;

        if (ignored === undefined || this.closed || this.loop !== undefined || store.getState().isDirty) {
            return;
        }

        this.ignored = undefined;

        const key = keyOf(ignored);

        if (key === this.lastKey || (wasLeftOut && this.recentKeys.includes(key))) {
            return;
        }

        quiet(() => {
            store.getState().loadContent({ ...ignored, viewport: store.getState().viewport });
        });
        this.lastKey = key;
        this.remember(key);
    }

    private remember(key: string): void {
        this.recentKeys.push(key);

        if (this.recentKeys.length > RECENT_KEYS) {
            this.recentKeys.shift();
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

        if (!this.options.isOnline()) {
            this.report("offline");

            return Promise.resolve({ ok: false, reason: "offline" });
        }

        if (now) {
            clearTimeout(this.retryTimer);
            this.retryTimer = undefined;
        } else if (this.retryTimer !== undefined) {
            return Promise.resolve({ ok: false, reason: "failed" });
        }

        const running = this.saveWhole(now).finally(() => {
            this.loop = undefined;

            if (this.phase === "saving") {
                this.phase = "pending";
            }

            this.catchUp(true);
        });

        this.loop = running;

        return running;
    }

    /** How long to wait before trying again: the server's own wait when it is rate limiting, else a growing one. */
    private waitAfter(error: unknown, attempt: number): number {
        const backoff = Math.min(this.options.retryMaxMs, this.options.retryFirstMs * 2 ** (attempt - 1));

        return isRateLimitedError(error) ? Math.max(backoff, getRetryAfterMs(error) ?? 0) : backoff;
    }

    private failed(error: unknown): FlushResult {
        if (this.closed) {
            return { ok: false, reason: "stopped" };
        }

        const code = getErrorCode(error);

        if (code !== undefined && FINAL_CODES.has(code)) {
            this.retryAt = null;
            this.report("failed");

            return { ok: false, reason: "refused" };
        }

        this.attempt += 1;

        const wait = this.waitAfter(error, this.attempt);
        const limited = isRateLimitedError(error);

        this.retryAt = this.options.now() + wait;
        this.limitedUntil = limited ? this.retryAt : 0;
        clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            void this.run(true);
        }, wait);
        this.report("retrying");

        return { ok: false, reason: limited ? "limited" : "failed" };
    }

    /** Autosave sends once and leaves the rest to the next pause; a flush goes on until nothing is left. */
    private async saveWhole(untilClean: boolean): Promise<FlushResult> {
        const { store, transport } = this.options;

        if (this.settling !== undefined) {
            await this.settling;
            this.settling = undefined;
        }

        for (let round = 0; round < MAX_LOOPS && !this.closed; round += 1) {
            const content = store.getState().getContent();
            const key = keyOf(content);

            if (key === this.lastKey) {
                break;
            }

            this.report("saving");
            this.lastSentAt = this.options.now();

            try {
                await transport.saveWhole(content);
            } catch (error) {
                return this.failed(error);
            }

            this.attempt = 0;
            this.retryAt = null;
            this.limitedUntil = 0;
            this.lastKey = key;
            this.remember(key);

            if (!untilClean) {
                break;
            }
        }

        if (this.closed) {
            return { ok: true };
        }

        const changed = keyOf(store.getState().getContent()) !== this.lastKey;

        store.getState().setDirty(changed);
        this.report(changed ? "pending" : "saved");

        if (changed && !untilClean) {
            this.touch();
        }

        return { ok: true };
    }

    /** A save of a workflow that was left, tried again until it gets there: an answer no try mends is the only end, and it is reported. */
    private async sendLeft(projectId: string, left: LeftSave, tries: number): Promise<void> {
        if (left.isCancelled) {
            return;
        }

        // Nothing goes out while the device is offline; the page is gone, so nothing tells this when it is back, and it looks again.
        if (!this.options.isOnline()) {
            left.retryIn(this.options.retryFirstMs, () => {
                void this.sendLeft(projectId, left, tries);
            });

            return;
        }

        const request = this.options.transport.saveWhole(left.content);

        left.waitFor(request);

        try {
            await request;
        } catch (error) {
            if (left.isCancelled) {
                return;
            }

            const code = getErrorCode(error);

            if (code !== undefined && FINAL_CODES.has(code)) {
                dropLeft(projectId);
                this.options.onLeftFailed?.(projectId);

                return;
            }

            left.retryIn(this.waitAfter(error, tries + 1), () => {
                void this.sendLeft(projectId, left, tries + 1);
            });

            return;
        }

        dropLeft(projectId, left);
    }
}
