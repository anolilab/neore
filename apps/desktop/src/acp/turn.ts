import { randomUUID } from "node:crypto";

import { cutText } from "@neore/ai/utils/cut-text";

import type { AllowedChange, HeldTo, OriginPrompt, OriginRefusal } from "./origin-prompts";
import { TurnClock } from "./turn-clock";
import type { StopReason, ToolState, TurnState } from "./types";

const MAX_TURN_TEXT = 256_000;

/** One turn as the window shows it. A class so its own mutations stay on `this`. */
export class Turn implements TurnState {
    public readonly id: string;

    public stopReason: StopReason | undefined;

    public resetAt: number | undefined;

    public stoppedBy: "loop" | undefined;

    public text = "";

    public thought = "";

    public readonly tools: ToolState[] = [];

    /** The person's words the agent took into this turn (`steer`, reported to the backend, never in `text`): the window shows them after the reply. */
    public readonly added: string[] = [];

    /** What a rule of the person's allowed the agent to change in this turn. */
    public readonly allowed: AllowedChange[] = [];

    public truncated = false;

    /** Nobody typed the prompt: what sent it. */
    public origin: OriginPrompt | undefined;

    /** Why such a prompt was never handed to the agent, or why the agent was stopped while it worked on it. */
    public originRefusal: OriginRefusal | undefined;

    /** Beside the refusal `agent_mode`: the name of the mode the person is to choose. */
    public askingMode: string | undefined;

    /** The agent works on what this sent, so it has to stay in a mode in which it asks: the turn of such a prompt, or one of the agent's own right after. */
    public heldTo: HeldTo | undefined;

    /** The person sent the prompt to go on with work nobody typed, so the agent gets it only in a mode in which it asks (`origin-guard.ts`). */
    public goesOnWithUntyped = false;

    /** The prompt brings words an API key wrote, as the backend signs it (`keyWords`): Codex is handed none of them. */
    public holdsKeyWords = false;

    /** The calls the agent began in it since its prompt went out: what came before belongs to something else. */
    public readonly begun = new Set<string>();

    /** Its prompt holds text the person did not write, so no name in it is their word (`as-written.ts`). */
    public isAsWritten = false;

    /** The prompt went to the agent ({@link leave}). */
    public hasLeft = false;

    /** Another turn took this one of the agent's own over, a prompt's or a next one: what it still asks and runs goes on there. */
    public isHandedOver = false;

    /** Times the agent's work on it (`turn-clock.ts`): started when its prompt goes to the agent, or when the agent begins it. */
    public clock: TurnClock | undefined;

    /** Something a helper of the agent's sent was lost on this computer (`children.ts`). */
    public missedHelpers = false;

    /** Whether a field reached the cap: it was rewritten, masked and cut, and nothing is added to it any more. */
    private readonly capped = new Set<"text" | "thought">();

    /** `scrub` runs over the agent's text when the window reads it, so a value split across two chunks is still caught. */
    public constructor(
        public readonly user: string,
        private readonly scrub: (text: string) => string = (text) => text,
        /** A turn the backend queued names its own id (`acp_send`); a local one is minted here. */
        id: string = randomUUID(),
        /** What goes to the agent in front of `user` (the chat's pending handoff): never shown in the window nor posted as the user's words. */
        public readonly handoff?: string,
        /** The agent began this turn itself, between two prompts (`own-turn.ts`): `user` is empty. */
        public readonly own = false,
        /** The longest value `scrub` masks: a chunk that crosses the cap may end in the first part of one whose rest has not arrived. */
        private readonly secretLength = 0,
    ) {
        this.id = id;
    }

    /** Whether `field` reached the cap, which cut it once and closed it. */
    public isCapped(field: "text" | "thought"): boolean {
        return this.capped.has(field);
    }

    /** Appends to the reply only what fits whole: `false`, and nothing appended, when `chunk` would pass the cap or the cap has closed the reply. */
    public appendWhole(chunk: string): boolean {
        const fits = !this.capped.has("text") && this.text.length + chunk.length <= MAX_TURN_TEXT;

        if (fits) {
            this.append("text", chunk);
        }

        return fits;
    }

    public append(field: "text" | "thought", chunk: string): void {
        // Already at the cap: later chunks are dropped without re-scrubbing the whole text for each one.
        if (this.capped.has(field)) {
            return;
        }

        const next = this[field] + chunk;

        if (next.length <= MAX_TURN_TEXT) {
            this[field] = next;

            return;
        }

        // Masked before it is cut: a value that straddles the cut would otherwise leave its first half readable. The chunk that crosses the cap
        // can also end in the first part of a value whose rest comes later and is dropped, which no mask can see: what could be that part (the
        // last `secretLength - 1` units) stays out, and the text is closed, so the window and the observer never get it.
        const masked = this.scrub(next);
        const keptBack = Math.max(0, this.secretLength - 1);
        const end = Math.min(MAX_TURN_TEXT, masked.length - keptBack);

        this.truncated = true;
        this.capped.add(field);
        this[field] = cutText(masked, Math.max(0, end));
    }

    /** A copy the window can keep: later updates do not change it. */
    public toState(): TurnState {
        return {
            ...(this.added.length > 0 && { added: this.added.map((words) => this.scrub(words)) }),
            ...(this.allowed.length > 0 && { allowed: [...this.allowed] }),
            id: this.id,
            ...(this.origin !== undefined && { sentBy: { kind: this.origin.kind, name: this.origin.name, ...(this.origin.source !== undefined && { source: this.origin.source }) } }),
            ...(this.own && { own: true }),
            stopReason: this.stopReason,
            ...(this.resetAt !== undefined && { resetAt: this.resetAt }),
            ...(this.stoppedBy !== undefined && { stoppedBy: this.stoppedBy }),
            text: this.scrub(this.text),
            thought: this.scrub(this.thought),
            tools: this.tools.map((tool) => { return { ...tool }; }),
            truncated: this.truncated,
            user: this.user,
        };
    }

    /** Records when the agent said its account can run again; {@link end} is what ends the turn. */
    public reachLimit(resetAt: number | undefined): void {
        this.resetAt = resetAt;
    }

    /** Whether the agent works on this turn: its prompt went to it, or the agent began the turn itself. */
    public get isAtWork(): boolean {
        return this.own || this.hasLeft;
    }

    /** Records why a prompt nobody typed never went to the agent, or why its turn is stopped; {@link end} is what ends the turn. */
    public refuse(refusal: OriginRefusal, askingMode?: string): void {
        this.originRefusal = refusal;
        this.askingMode = askingMode;
    }

    /** From here on the agent works on what nobody typed ({@link heldTo}). */
    public holdToAsking(kind: HeldTo): void {
        this.heldTo = kind;
    }

    /** The agent has the turn from now. */
    public startClock(): void {
        this.clock = new TurnClock();
    }

    /** Notes whether anything a helper of the agent's sent was lost; once true it stays. */
    public noteMissedHelpers(isLost: boolean): void {
        this.missedHelpers ||= isLost;
    }

    /** The prompt goes to the agent now: whatever ends the turn from here on, the agent may have it. */
    public leave(): void {
        this.hasLeft = true;
    }

    public handOver(): void {
        this.isHandedOver = true;
    }

    /** Records who ended the turn when it was not the agent's own answer. */
    public stopBy(by: "loop"): void {
        this.stoppedBy = by;
    }

    /** The first reason wins: a turn that ended does not end again. */
    public end(reason: StopReason): void {
        this.clock?.stop();
        this.stopReason ??= reason;
    }
}
