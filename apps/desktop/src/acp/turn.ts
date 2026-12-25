import { randomUUID } from "node:crypto";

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

    public truncated = false;

    /** A prompt arrived while this turn of the agent's own ran: what it still asks the person is asked again in the prompt's turn. */
    public isHandedOver = false;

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
    ) {
        this.id = id;
    }

    public append(field: "text" | "thought", chunk: string): void {
        // Already at the cap: later chunks are dropped without re-scrubbing the whole text for each one.
        if (this.truncated && this[field].length >= MAX_TURN_TEXT) {
            return;
        }

        const next = this[field] + chunk;

        if (next.length <= MAX_TURN_TEXT) {
            this[field] = next;

            return;
        }

        // Masked before it is cut: a value that straddles the cut would otherwise leave its first half readable.
        this.truncated = true;
        this[field] = this.scrub(next).slice(0, MAX_TURN_TEXT);
    }

    /** A copy the window can keep: later updates do not change it. */
    public toState(): TurnState {
        return {
            id: this.id,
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

    public handOver(): void {
        this.isHandedOver = true;
    }

    /** Records who ended the turn when it was not the agent's own answer. */
    public stopBy(by: "loop"): void {
        this.stoppedBy = by;
    }

    /** The first reason wins: a turn that ended does not end again. */
    public end(reason: StopReason): void {
        this.stopReason ??= reason;
    }
}
