/**
 * Child agents an agent starts of its own (acp-agent-host.md §4.7).
 *
 * A child belongs to the tool call that spawned it, and is shown only when the agent reports its children (the
 * `subagents.ownChildren` capability, decided by the session). The session hands this ledger what the children
 * send; the ledger decides what the thread is told:
 *
 * **Ownership is the spawn call's id.** An event names its parent; it never creates a card on its own. A card exists
 * once the session has seen the spawn call (`spawn`).
 *
 * **An event that arrives before its card is held**, in order, in one buffer per session with a fixed byte budget.
 * Past the budget an event is dropped and logged, never stored. The buffer is emptied into the card when the spawn
 * call appears, and what no spawn claimed is dropped when the turn ends.
 *
 * **A card ends once.** A child's completion ends it; a second terminal event and anything after it are ignored. A
 * completion that brings text keeps it only when the child streamed none: otherwise it would show the text twice.
 *
 * **A child is timed** from its spawn call to that call's end (`turn-clock.ts`). No time is told where either was not
 * seen: a card whose child spoke before the spawn call appeared, and one the ledger closes itself at the turn's end.
 *
 * **An end is the child's or nothing.** A card the ledger closes because its turn is over tells no end, so that a turn
 * that failed does not say its children did; a Stop is the person's, and is told.
 *
 * **A loss is remembered** ({@link ChildLedger.takeLost}), so the turn is not vouched for: output that never reached its
 * card, and a child that went on after its call ended, which shows that the end told was not the child's. That one is
 * told at once (`resumed`), so the live list does not go on calling it done.
 *
 * **Masked text.** The text a child streamed is masked with the user's variable values before it leaves, holding back
 * the longest value's length until the card ends, as the parent's text is (`session.ts`).
 *
 * Nothing here talks to the agent or the backend: `emit` is the only way out.
 */
import { Buffer } from "node:buffer";

import { cutText } from "@neore/ai/utils";

import { MaskedStream, MAX_CHILD_TEXT } from "./masked-stream";
import { TurnClock } from "./turn-clock";

/**
 * Bytes of child events held for a spawn call that has not appeared, per session. The manager runs at most 8 sessions
 * at once (`MAX_SESSIONS`), and an ended session empties its buffer, so everything held across sessions stays under 8
 * times this. **Not measured:** a provisional figure derived from the caps around it (acp-s7-children.md): the
 * agent's own buffer for the same ordering problem holds at most 256 updates, and one post carries 200 KB
 * (`MAX_BATCH_BYTES`), a turn's unsent output 4 MB. Pending measurement on a real child-heavy session.
 */
export const CHILD_BUFFER_BUDGET_BYTES = 512 * 1024;

export type ChildEvent
    = | { id: string; kind: "tool"; status: string; title: string; toolKind: string }
        | { durationMs?: number; kind: "end"; status: ChildEnd; text?: string }
        | { kind: "reasoning"; text: string }
        | { kind: "resumed" }
        | { kind: "text"; text: string };

/** A tool call of a child as the agent sent it: an update may carry only the fields that changed. The ledger fills the rest from what it knows. */
export interface ChildToolInput {
    id: string;
    kind: "tool";
    status?: string;
    title?: string;
    toolKind?: string;
}

export type ChildInput = ChildToolInput | Exclude<ChildEvent, { kind: "resumed" | "tool" }>;

/** A child keeps at most this many tools (the backend keeps the same), so what the ledger remembers of them is bounded too. */
const MAX_CHILD_TOOLS = 50;

export type ChildEnd = "cancelled" | "completed" | "failed";

export interface ChildStats {
    /** Events dropped for want of room. */
    dropped: number;
    /** The most bytes held at once, since the ledger began. */
    peakBytes: number;
}

export interface ChildLedgerOptions {
    budgetBytes?: number;
    /** Where a child's event goes: the spawn call's id, the event. */
    emit: (spawnId: string, event: ChildEvent) => void;
    /** Whether the id names a call of the agent's own. Events still held for one come from a turn that is over, so they are no loss of this one. */
    isOwnCall?: (id: string) => boolean;
    log?: (message: string) => void;
    scrub: (text: string) => string;
    /** Length of the longest masked value; 0 when none is set. */
    secretLength: number;
}

interface Card {
    /** Runs from the spawn call, for a child heard of no earlier than that; dropped when the ledger closes the card itself. */
    clock?: TurnClock;
    /** Set once the card ended. What it held is released then; the card stays as the record that it ended, so a repeat is ignored. */
    ended: boolean;
    /** Whether the child has said anything: a spawn call with no children is not a card the thread shows. */
    hasChildren: boolean;
    /** No end of this card is the child's to tell: its spawn call returned before it said anything, or the ledger closes it. */
    isEndUnheard?: boolean;
    reasoning?: MaskedStream;
    text?: MaskedStream;
    /** The last full state of each tool, so a partial update does not reset what it leaves out. */
    tools?: Map<string, Extract<ChildEvent, { kind: "tool" }>>;
}

const bytesOf = (event: ChildInput): number => Buffer.byteLength(JSON.stringify(event));

export class ChildLedger {
    private readonly buffer = new Map<string, ChildInput[]>();

    private bufferedBytes = 0;

    private readonly cards = new Map<string, Card>();

    private dropped = 0;

    private isLost = false;

    /** The ids of the calls the children made this turn: an event under one of them is a child's child's, which no turn shows. */
    private nested = new Set<string>();

    /** Those of the turn before: what comes late under one of them is no loss of this turn's. */
    private nestedBefore = new Set<string>();

    /** Spawn calls with output that passed the buffer this turn: whether any turn would have shown it is known at the turn's end. */
    private readonly overflowed = new Set<string>();

    /** The spawn calls whose own end closed their card this turn. */
    private readonly settled = new Set<string>();

    private peakBytes = 0;

    public constructor(private readonly options: ChildLedgerOptions) {}

    public stats(): ChildStats {
        return { dropped: this.dropped, peakBytes: this.peakBytes };
    }

    /** The spawn call has appeared: its card exists, and what was held for it follows, in order. */
    public spawn(spawnId: string): void {
        if (this.cards.has(spawnId)) {
            return;
        }

        const held = this.buffer.get(spawnId) ?? [];

        this.cards.set(spawnId, { ended: false, hasChildren: false, ...held.length === 0 && { clock: new TurnClock() } });

        this.buffer.delete(spawnId);
        this.bufferedBytes -= held.reduce((sum, event) => sum + bytesOf(event), 0);

        for (const event of held) {
            this.deliver(spawnId, event);
        }
    }

    /** A child's event, by the spawn call that owns it. Held when the card is not there yet. */
    public receive(spawnId: string, event: ChildInput): void {
        if (this.cards.has(spawnId)) {
            this.deliver(spawnId, event);

            return;
        }

        const size = bytesOf(event);
        const budget = this.options.budgetBytes ?? CHILD_BUFFER_BUDGET_BYTES;

        if (this.bufferedBytes + size > budget) {
            this.dropped += 1;
            this.overflowed.add(spawnId);

            if (this.dropped === 1) {
                this.options.log?.(`[acp-host] child output arrived before its parent and passed the ${String(budget)}-byte buffer; the excess is dropped`);
            }

            return;
        }

        this.bufferedBytes += size;
        this.peakBytes = Math.max(this.peakBytes, this.bufferedBytes);
        this.buffer.set(spawnId, [...this.buffer.get(spawnId) ?? [], event]);
    }

    /** The spawn call itself finished. Ends the card of a child that spoke; a call that had no children has none. */
    public settle(spawnId: string, status: ChildEnd, text?: string): void {
        const card = this.cards.get(spawnId);

        if (card?.hasChildren !== true) {
            if (card !== undefined) {
                card.isEndUnheard = true;
            }

            return;
        }

        if (!card.ended) {
            this.settled.add(spawnId);
            this.deliver(spawnId, { kind: "end", status, ...text !== undefined && text !== "" && { text } });
        }
    }

    /** Every card still open ends: the turn was cancelled, or the session is over. */
    public endAll(status: ChildEnd): void {
        for (const [spawnId, card] of this.cards) {
            if (!card.hasChildren || card.ended) {
                continue;
            }

            // Closed by the ledger, not by the child: when it ended is not known, and how the turn ended is not its word. A Stop is the person's.
            delete card.clock;
            card.isEndUnheard ||= status !== "cancelled";
            this.deliver(spawnId, { kind: "end", status });
        }
    }

    /**
     * What no spawn call claimed is dropped, and said so. So are the cards of spawn calls whose child never said
     * anything: they would be kept for as long as the session lives, one per tool call.
     */
    public discardUnclaimed(): void {
        let count = 0;

        // Before the childless cards go: a call that has a card now would have shown what passed the buffer before it appeared.
        for (const id of [...this.buffer.keys(), ...this.overflowed]) {
            this.isLost ||= this.cards.has(id) || (!this.nested.has(id) && !this.nestedBefore.has(id) && this.options.isOwnCall?.(id) !== true);
        }

        for (const [spawnId, card] of this.cards) {
            if (!card.hasChildren) {
                this.cards.delete(spawnId);
            }
        }

        for (const events of this.buffer.values()) {
            count += events.length;
        }

        this.buffer.clear();
        this.bufferedBytes = 0;
        this.nestedBefore = this.nested;
        this.nested = new Set();
        this.overflowed.clear();
        this.settled.clear();

        if (count > 0) {
            this.options.log?.(`[acp-host] ${String(count)} child events never met their parent and were dropped`);
        }
    }

    /** Whether anything a child sent was lost since this was last asked. */
    public takeLost(): boolean {
        const { isLost } = this;

        this.isLost = false;

        return isLost;
    }

    private deliver(spawnId: string, event: ChildInput): void {
        const card = this.cards.get(spawnId);

        if (card === undefined) {
            return;
        }

        if (card.ended) {
            // Once per child: from here nothing is known of how it ends.
            if (event.kind !== "end" && this.settled.delete(spawnId)) {
                this.isLost = true;
                this.options.emit(spawnId, { kind: "resumed" });
            }

            return;
        }

        card.hasChildren = true;

        if (event.kind === "text" || event.kind === "reasoning") {
            card.text ??= new MaskedStream(this.options);
            card.reasoning ??= new MaskedStream(this.options);

            const delta = (event.kind === "text" ? card.text : card.reasoning).take(event.text);

            if (delta !== "") {
                this.options.emit(spawnId, { kind: event.kind, text: delta });
            }

            return;
        }

        if (event.kind === "tool") {
            const known = card.tools?.get(event.id);
            const merged = {
                id: event.id,
                kind: "tool" as const,
                status: event.status ?? known?.status ?? "pending",
                title: this.options.scrub(event.title ?? known?.title ?? event.id),
                toolKind: event.toolKind ?? known?.toolKind ?? "other",
            };

            card.tools ??= new Map();
            this.nested.add(event.id);

            if (known !== undefined || card.tools.size < MAX_CHILD_TOOLS) {
                card.tools.set(event.id, merged);
            }

            this.options.emit(spawnId, merged);

            return;
        }

        this.end(spawnId, event);
    }

    private end(spawnId: string, event: Extract<ChildEvent, { kind: "end" }>): void {
        const card = this.cards.get(spawnId) as Card;
        const streamed = { reasoning: card.reasoning, text: card.text };
        const durationMs = card.clock?.lengthMs();
        const { isEndUnheard } = card;

        // Released at once: the card is a tombstone from here, a few bytes however much the child said.
        card.ended = true;
        delete card.reasoning;
        delete card.text;
        delete card.tools;
        delete card.clock;
        delete card.isEndUnheard;

        for (const kind of ["text", "reasoning"] as const) {
            const rest = streamed[kind]?.take("", true) ?? "";

            if (rest !== "") {
                this.options.emit(spawnId, { kind, text: rest });
            }
        }

        // What it still held was shown above. Its end was never heard, so none is told.
        if (isEndUnheard === true) {
            return;
        }

        // The completion's own text stands in for a child that streamed none; after streamed text it would repeat it.
        const text = streamed.text?.isEmpty !== false && event.text !== undefined ? cutText(this.options.scrub(event.text), MAX_CHILD_TEXT) : undefined;

        this.options.emit(spawnId, { kind: "end", status: event.status, ...durationMs !== undefined && { durationMs }, ...text !== undefined && text !== "" && { text } });
    }
}
