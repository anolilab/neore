/**
 * The one way an open workflow is saved, and the one way a change made elsewhere is taken in (no React: the hook binds it to the page).
 *
 * Autosave, Ctrl+S, Run, leaving the page and opening another workflow all call into one loop: find what the canvas has that the server has not
 * (`diffGraphs`), send the first part of it, apply the answer, and go on until nothing is left. A failed save is tried again with a growing delay and
 * says so; the canvas stays as it is, and what arrives from elsewhere is merged into it, never over it (`reconcile`). A step changed on both
 * sides waits for the person's choice and is left out of the saves, so everything else goes on being saved.
 */
import { getErrorCode, getRetryAfterMs, isRateLimitedError } from "@lunora/react";

import type { useWorkflowStore } from "../stores/workflow-store";
import type { Base, Changes, Conflict, SavedEdge, SavedNode, Sent, SyncGraph, WorkflowPatch, WorkflowPatchResult } from "./graph-sync";
import {
    acknowledge,
    baseOf,
    diffGraphs,
    firstChunk,
    hasDanglingParent,
    isEmptyChange,
    isEmptyPatch,
    outOfGroup,
    reconcile,
    sameStep,
    stable,
} from "./graph-sync";
import type { LeftState, Lefts } from "./left-save";
import { pageLefts } from "./left-save";
import { stripResolvedImageUrl } from "./resolved-image";

export interface Viewport {
    x: number;
    y: number;
    zoom: number;
}

/** What the server has: the graph and the revision it is at (`0` for a workflow saved before revisions), and the view saved with it. */
export interface Arrival extends SyncGraph {
    revision: number;
    viewport?: Viewport;
}

export interface SyncTransport {
    /** The graph as the server has it now, read again (for a save that found the tab too far behind). */
    reload: () => Promise<Arrival>;
    savePatch: (baseRevision: number, changes: WorkflowPatch) => Promise<WorkflowPatchResult>;
}

/**
 * Where the save stands, for the person. `retrying` carries when the next try is; `offline` waits for the network; `failed` is a save that
 * no retry will mend.
 */
export type SyncPhase = "failed" | "offline" | "pending" | "retrying" | "saved" | "saving";

export interface SyncStatus {
    attempt: number;
    conflicts: Conflict[];
    phase: SyncPhase;
    /** When the next try is, in milliseconds since 1970. */
    retryAt: number | null;
}

/**
 * Why a save did not get through: `failed` is tried again, `refused` never is, `limited` waits for the server's rate limit, `offline` for the
 * network, `conflict` for the person's choice, `stopped` is a page that was left.
 */
export type FlushFailure = "conflict" | "failed" | "limited" | "offline" | "refused" | "stopped";

export type FlushResult = { ok: true } | { ok: false; reason: FlushFailure };

/** A step waiting for the person's choice, with the version they have, as it is kept so that it survives leaving the page. */
export interface HeldStep {
    /** The wires of the step as the person has them, so "keep mine" after a reload brings them back too. */
    edges?: SavedEdge[];
    id: string;
    kind: Conflict["kind"];
    /** The step as the person has it, `null` when they removed it. */
    mine: SavedNode | null;
    theirs: SavedNode | null;
}

export interface SyncOptions {
    debounceMs?: number;
    /** Whether the network is there. Offline, nothing is sent: a call made then is parked until it comes back, and the page would say "saving" for ever. */
    isOnline?: () => boolean;
    /** Where the workflows this page left are kept; the page's own unless a test asks for another. */
    lefts?: Lefts;
    /** The shortest time between two saves made by autosave: a free account may save 20 times a minute. */
    minIntervalMs?: number;
    now?: () => number;
    /** The steps waiting for a choice changed (also after the page was left). */
    onHeld?: (projectId: string, held: HeldStep[], chosen: string[]) => void;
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
    /** Whose workflow this is: what is left of one account is never taken back by another. */
    userId?: string;
}

const DEFAULT_DEBOUNCE_MS = 1500;
const DEFAULT_MIN_INTERVAL_MS = 4000;
const DEFAULT_RETRY_FIRST_MS = 1000;
const DEFAULT_RETRY_MAX_MS = 30_000;
const MAX_LOOPS = 200;
const MAX_RELOADS = 3;
const MAX_UNANSWERED = 6;
/** How long a save with no answer is looked for: a request that is not there after this long is not coming. */
const UNANSWERED_MS = 120_000;

/** Codes of a save that no later try mends: the same request gets the same answer. */
const FINAL_CODES: ReadonlySet<string> = new Set(["FORBIDDEN", "NOT_FOUND", "PAYLOAD_TOO_LARGE", "UNAUTHORIZED"]);

const isBrowserOnline = (): boolean => globalThis.navigator?.onLine !== false;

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

const sameView = (a: Viewport | undefined, b: Viewport | undefined): boolean => a?.x === b?.x && a?.y === b?.y && a?.zoom === b?.zoom;

export class SyncEngine {
    private abandoned = false;

    private applying = false;

    private attempt = 0;

    private base: Base | undefined;

    private closed = false;

    private frozen: { graph: SyncGraph; viewport: Viewport } | undefined;

    private held = new Map<string, Conflict>();

    /** Whether the canvas changed while steps waited for a choice, so what is kept for them is not the latest. */
    private heldChanged = false;

    /** The steps whose draft this engine has written, so one that is chosen is taken out of it. */
    private published = new Set<string>();

    /** The save that is out now, until its answer comes. */
    private inFlight: Sent | undefined;

    private lastSentAt = -Infinity;

    private limitedUntil = 0;

    private loop: Promise<FlushResult> | undefined;

    private readonly options: Required<Pick<SyncOptions, "debounceMs" | "isOnline" | "minIntervalMs" | "now" | "quiet" | "retryFirstMs" | "retryMaxMs">> &
        SyncOptions;

    private phase: SyncPhase = "saved";

    private retryAt: number | null = null;

    private retryTimer: ReturnType<typeof setTimeout> | undefined;

    private saveTimer: ReturnType<typeof setTimeout> | undefined;

    private stashed: Arrival | undefined;

    /** Saves that went out and whose answer never came (the answer was lost, or the page was left): the server may have them, and an arrival that holds them is the person's own. */
    private unanswered: Sent[] = [];

    private stop: (() => void) | undefined;

    private get lefts(): Lefts {
        return this.options.lefts ?? pageLefts;
    }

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

    /**
     * Begins with the graph the canvas was loaded from. Changes made on the canvas since are found by the first save. A workflow that was left
     * with changes that had not gone through is taken back as it was left (its canvas, its base, what waited for a choice), and the graph the
     * server has now is then merged into it, as it is for a tab that was asleep.
     */
    start(arrival: Arrival): void {
        const { projectId, store } = this.options;
        const left = this.lefts.takeBack(this.options.userId, projectId);

        this.base = baseOf(normalized(arrival), arrival.revision, arrival.viewport);

        if (left !== undefined) {
            this.base = left.base;
            this.held = new Map(left.held);
            this.unanswered = [...left.unanswered];
            this.applyToCanvas({ edges: left.graph.edges, nodes: left.graph.nodes, removeEdgeIds: [], removeNodeIds: [] }, true);
            this.publishHeld();
            this.report("pending");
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
        if (this.closed || this.applying) {
            return;
        }

        this.heldChanged ||= this.held.size > 0;

        if (this.retryTimer !== undefined || this.base === undefined) {
            return;
        }

        const { debounceMs, minIntervalMs, now } = this.options;
        const wait = Math.max(debounceMs, this.lastSentAt + minIntervalMs - now(), this.limitedUntil - now());

        clearTimeout(this.saveTimer);
        this.saveTimer = setTimeout(() => {
            this.saveTimer = undefined;
            this.keepHeld();
            void this.run(false);
        }, wait);

        if (this.phase === "saved") {
            this.report("pending");
        }
    }

    /** Takes in the graph the server has now: another tab's save, or the answer to this one coming back. */
    receive(arrival: Arrival): void {
        if (this.abandoned) {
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

    /** The network went or came back. */
    setOnline(online: boolean): void {
        if (this.abandoned) {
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
            this.applyToCanvas(
                conflict.theirs === null
                    ? { ...nothing, removeNodeIds: [id] }
                    : { ...nothing, nodes: [conflict.theirs], removeEdgeIds: conflict.removedEdges ?? [] },
            );
        } else if (conflict.kind === "removed") {
            this.applyToCanvas({ ...nothing, removeNodeIds: [id] });
        } else if (conflict.kind === "group") {
            const mine = this.local().nodes.find((node) => node.id === id);

            if (mine) {
                this.applyToCanvas({ ...nothing, nodes: [outOfGroup(mine, base.nodes)] });
            }
        }

        this.publishHeld();
        this.settle();
        this.report();
        void this.run(true);
    }

    /**
     * Steps that were waiting for a choice when the workflow was last left, offered again: what the person had is put back on the canvas, and
     * each is a conflict with the step as the server has it now. One the server has since come to agree with needs no choice.
     */
    restoreHeld(items: ReadonlyArray<HeldStep>): void {
        const { base } = this;

        if (base === undefined || this.closed) {
            return;
        }

        const held = new Map(this.held);
        const local = this.local();
        const localNodes = new Map(local.nodes.map((node) => [node.id, node] as const));
        const localEdges = new Set(local.edges.map((edge) => edge.id));

        for (const item of items) {
            const now = base.nodes.find((node) => node.id === item.id) ?? null;
            const agrees = item.mine === null ? now === null : now !== null && sameStep(now, item.mine);
            const here = localNodes.get(item.id);
            // This tab has its own version of the step (another tab's draft was read): it finds the conflict itself when it saves.
            const differs = here !== undefined && now !== null && !sameStep(here, now) && (item.mine === null || !sameStep(here, item.mine));

            if (held.has(item.id) || agrees || differs || (item.kind === "removed" && now === null)) {
                continue;
            }

            held.set(item.id, { id: item.id, kind: item.kind, theirs: now });

            // A step the person removed is shown as the server has it, until they choose; any other is put back as they had it, with its wires.
            if (item.kind !== "removed" && item.mine !== null) {
                const ends = new Set([...localNodes.keys(), item.id]);

                this.applyToCanvas({
                    edges: (item.edges ?? []).filter((edge) => !localEdges.has(edge.id) && ends.has(edge.source) && ends.has(edge.target)),
                    nodes: [item.mine],
                    removeEdgeIds: [],
                    removeNodeIds: [],
                });
            } else if (item.kind !== "removed" && here !== undefined) {
                this.applyToCanvas({ edges: [], nodes: [], removeEdgeIds: [], removeNodeIds: [item.id] });
            }
        }

        this.held = held;
        this.publishHeld();
        this.settle();
        this.report();
    }

    /** The page is left, or another workflow opened: what is unsaved is sent from a copy, and the canvas is no longer touched. */
    dispose(): void {
        if (this.closed) {
            return;
        }

        const { projectId, store } = this.options;
        const graph = this.local();

        this.stop?.();
        clearTimeout(this.saveTimer);
        this.saveTimer = undefined;
        this.frozen = { graph, viewport: store.getState().viewport };
        this.closed = true;
        this.keepHeld();

        const unsent = this.base !== undefined && !isEmptyPatch(this.unsent(this.base));

        if (unsent || this.loop !== undefined || this.held.size > 0 || this.hasUnanswered()) {
            // Kept per workflow until it gets there: opening the workflow again takes it back.
            this.lefts.keep(this.options.userId, projectId, this);
            void this.run(true);
        }
    }

    /** What is waiting for a choice is handed to whoever keeps it again, if the person changed those steps since (the page is going away, or a pause went by). */
    keepHeld(): void {
        if (this.heldChanged) {
            this.publishHeld();
        }
    }

    /** Another engine takes this one's place (the workflow is open again): everything it holds goes with it, and it stops. */
    abandon(): LeftState | undefined {
        const { base, frozen } = this;

        this.abandoned = true;
        clearTimeout(this.saveTimer);
        clearTimeout(this.retryTimer);

        const unanswered = this.inFlight === undefined ? this.unanswered : [...this.unanswered, this.inFlight];

        return base === undefined || frozen === undefined ? undefined : { base, graph: frozen.graph, held: new Map(this.held), unanswered: [...unanswered] };
    }

    /** The graph as the canvas has it, or as it was when the page was left. */
    private local(): SyncGraph {
        if (this.frozen) {
            return this.frozen.graph;
        }

        const { edges, nodes } = this.options.store.getState().getContent();

        return { edges: edges as unknown as SavedEdge[], nodes: nodes as unknown as SavedNode[] };
    }

    private viewport(): Viewport {
        return this.frozen?.viewport ?? this.options.store.getState().viewport;
    }

    private report(phase: SyncPhase = this.phase): void {
        this.phase = phase;

        if (!this.closed) {
            this.options.onStatus?.({ attempt: this.attempt, conflicts: [...this.held.values()], phase, retryAt: this.retryAt });
        }
    }

    /** What is waiting for a choice, with the steps as the person has them, for whoever keeps it. */
    private publishHeld(): void {
        const local = this.local();
        const nodes = new Map(local.nodes.map((node) => [node.id, node] as const));

        this.heldChanged = false;

        const held = [...this.held.values()].map((conflict): HeldStep => {
            return {
                edges: local.edges.filter((edge) => edge.source === conflict.id || edge.target === conflict.id),
                id: conflict.id,
                kind: conflict.kind,
                mine: conflict.kind === "removed" ? null : (nodes.get(conflict.id) ?? null),
                theirs: conflict.theirs,
            };
        });
        const chosen = [...this.published].filter((id) => !this.held.has(id));

        this.published = new Set(this.held.keys());
        this.options.onHeld?.(this.options.projectId, held, chosen);
    }

    /** Merges an arrival into the canvas and the base. */
    private take(arrival: Arrival, compare: boolean): void {
        const { base } = this;

        if (base === undefined || (!compare && arrival.revision < base.revision)) {
            return;
        }

        const merged = reconcile(base, this.local(), normalized(arrival), this.held, compare, this.unanswered);

        this.commit(merged.base, merged.changes, merged.conflicts);
    }

    private commit(base: Base, changes: Changes, conflicts: Map<string, Conflict>): void {
        let changed = conflicts.size !== this.held.size;

        for (const id of conflicts.keys()) {
            changed ||= !this.held.has(id);
        }

        this.base = base;
        this.held = conflicts;

        if (!this.frozen && !isEmptyChange(changes)) {
            this.applyToCanvas(changes);
        }

        if (changed) {
            this.publishHeld();
        }

        this.settle();
        this.report();
    }

    private applyToCanvas(changes: Changes, replaceAll = false): void {
        this.applying = true;

        try {
            this.options.quiet(() => {
                const state = this.options.store.getState();

                if (replaceAll) {
                    state.loadContent({ edges: changes.edges, nodes: changes.nodes, viewport: state.viewport } as never);
                    state.setDirty(true);
                } else {
                    state.applyRemote(changes);
                }
            });
        } finally {
            this.applying = false;
        }
    }

    /** What the canvas has that `base` has not, leaving out the steps that wait for a choice. */
    private unsent(base: Base): WorkflowPatch {
        const waiting = new Set(this.held.keys());

        return diffGraphs(base, this.local(), waiting);
    }

    /** The workflow counts as saved only when nothing is left to send and nothing waits for a choice. */
    private settle(): void {
        const { base } = this;

        if (base === undefined || this.closed) {
            return;
        }

        const unsent = this.unsent(base);
        const saved = this.held.size === 0 && isEmptyPatch(unsent);

        this.options.store.getState().setDirty(!saved);

        // What an arrival made unsent (a save of this tab it proved was there, which the canvas has since undone) is sent like any other change.
        if (!isEmptyPatch(unsent) && this.loop === undefined && this.saveTimer === undefined) {
            this.touch();
        }

        if (saved && this.loop === undefined && this.retryTimer === undefined && this.phase !== "failed") {
            this.report("saved");
        } else if (!saved && this.phase === "saved") {
            this.report("pending");
        }
    }

    private run(now: boolean): Promise<FlushResult> {
        if (this.abandoned) {
            return Promise.resolve({ ok: false, reason: "stopped" });
        }

        if (this.loop !== undefined) {
            // A save is under way: it goes on until nothing is left, so this waits for it and then looks again.
            return this.loop.then(async (result) => (result.ok && now ? await this.run(true) : result));
        }

        if (!this.options.isOnline()) {
            this.report("offline");

            if (this.closed) {
                // A workflow that was left has no page to hear the network come back: it looks again.
                clearTimeout(this.retryTimer);
                this.retryTimer = setTimeout(() => {
                    this.retryTimer = undefined;
                    void this.run(true);
                }, this.options.retryMaxMs);
            }

            return Promise.resolve({ ok: false, reason: "offline" });
        }

        if (now) {
            clearTimeout(this.retryTimer);
            this.retryTimer = undefined;
        } else if (this.retryTimer !== undefined) {
            return Promise.resolve({ ok: false, reason: "failed" });
        }

        const running = this.savePatches(now).finally(() => {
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

        if (arrival !== undefined && !this.abandoned) {
            this.take(arrival, false);
        } else {
            this.settle();
        }

        this.endLeft();
    }

    /** A workflow that was left is no longer kept once everything of it is saved. */
    private endLeft(): void {
        if (this.closed && !this.abandoned && this.held.size === 0 && this.base !== undefined && isEmptyPatch(this.unsent(this.base))) {
            this.lefts.drop(this.options.userId, this.options.projectId, this);
        }
    }

    /** How long to wait before trying again: the server's own wait when it is rate limiting, else a growing one. */
    private waitAfter(error: unknown, attempt: number): number {
        const backoff = Math.min(this.options.retryMaxMs, this.options.retryFirstMs * 2 ** (attempt - 1));

        return isRateLimitedError(error) ? Math.max(backoff, getRetryAfterMs(error) ?? 0) : backoff;
    }

    private failed(error: unknown): FlushResult {
        if (this.abandoned) {
            return { ok: false, reason: "stopped" };
        }

        const code = getErrorCode(error);

        if (code !== undefined && FINAL_CODES.has(code)) {
            this.retryAt = null;
            this.report("failed");

            if (this.closed) {
                this.lefts.drop(this.options.userId, this.options.projectId, this);
                this.options.onLeftFailed?.(this.options.projectId);
            }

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

    /** Autosave sends one part and leaves the rest to the next pause; a flush goes on until nothing is left. */
    private async savePatches(untilClean: boolean): Promise<FlushResult> {
        const { transport } = this.options;
        let reloads = 0;
        let last: string | undefined;

        // A save that may have got there without an answer: what the server has is read first, so the next patch is made against the truth.
        if (this.hasUnanswered()) {
            await this.reloaded();
        }

        for (let round = 0; round < MAX_LOOPS && !this.abandoned; round += 1) {
            const { base } = this;

            if (base === undefined) {
                return { ok: false, reason: "failed" };
            }

            const patch = this.unsent(base);

            if (isEmptyPatch(patch)) {
                this.attempt = 0;
                this.retryAt = null;
                this.limitedUntil = 0;

                return this.held.size > 0 ? { ok: false, reason: "conflict" } : { ok: true };
            }

            const view = this.viewport();
            const chunk: WorkflowPatch = { ...firstChunk(patch, base), ...(!sameView(base.viewport, view) && { viewport: view }) };
            const signature = `${base.revision}:${stable(chunk)}`;

            // The same save twice in a row changed nothing (the server keeps dropping something): it is not sent again at once.
            if (signature === last) {
                return this.failed(new Error("The save changed nothing"));
            }

            last = signature;
            this.report("saving");
            this.lastSentAt = this.options.now();

            let result: WorkflowPatchResult;

            const sent: Sent = { at: this.options.now(), baseRevision: base.revision, changes: chunk };

            this.inFlight = sent;

            try {
                result = await transport.savePatch(base.revision, chunk);
            } catch (error) {
                this.inFlight = undefined;

                if (getErrorCode(error) === "BAD_REQUEST" && reloads < MAX_RELOADS) {
                    reloads += 1;
                    await this.reloaded();
                    continue;
                }

                this.wonder(sent, error);

                return this.failed(error);
            }

            this.inFlight = undefined;

            this.attempt = 0;
            this.retryAt = null;
            this.limitedUntil = 0;

            if (result.status === "behind") {
                reloads += 1;

                if (reloads > MAX_RELOADS) {
                    return this.failed(new Error("The workflow could not be brought up to date"));
                }

                await this.reloaded();
                continue;
            }

            const acked = acknowledge(base, chunk, result, this.local(), this.held, this.unanswered);

            this.commit(acked.base, acked.changes, acked.conflicts);

            // A refusal brought a step whose group this tab has never seen, or the server dropped a wire: the graph is read again, so what is missing comes with it.
            if (this.base !== undefined && (hasDanglingParent(this.base) || (this.base.dropped?.size ?? 0) > 0) && reloads < MAX_RELOADS) {
                reloads += 1;
                await this.reloaded();
            }

            if (this.stashed !== undefined) {
                const arrival = this.stashed;

                this.stashed = undefined;
                this.take(arrival, false);
            }

            if (!untilClean) {
                if (this.base !== undefined && !isEmptyPatch(this.unsent(this.base))) {
                    this.touch();
                }

                return { ok: true };
            }
        }

        return this.abandoned ? { ok: false, reason: "stopped" } : this.failed(new Error("The save did not finish"));
    }

    /** Whether a save of this tab may still be on its way to the server, or may have got there without anyone saying so (it is forgotten after a while). */
    private hasUnanswered(): boolean {
        const { now } = this.options;

        this.unanswered = this.unanswered.filter((sent) => now() - sent.at < UNANSWERED_MS);

        return this.unanswered.length > 0;
    }

    /** A save that may have reached the server without its answer reaching this tab is kept, so what comes back of it is known for the person's own. */
    private wonder(sent: Sent, error: unknown): void {
        const code = getErrorCode(error);

        // A refusal before the server looked at it (too many saves, a request it never accepted) has nothing to remember.
        if (code === "BAD_REQUEST" || code === "TOO_MANY_REQUESTS" || (code !== undefined && FINAL_CODES.has(code))) {
            return;
        }

        this.unanswered = [...this.unanswered, sent].slice(-MAX_UNANSWERED);
    }

    /** Reads the graph again and merges it the way a graph taken anew is: by its revs, since the revisions no longer line up. */
    private async reloaded(): Promise<void> {
        try {
            const fresh = await this.options.transport.reload();

            this.take(fresh, true);
        } catch {
            // The next round sends the same save and fails the same way, which is reported.
        }
    }
}
