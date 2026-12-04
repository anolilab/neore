import type { RefusedPrompt } from "../../acp/types";
import type { PromptBox } from "./prompt-submit";

/** Shown when a queued prompt was refused. Fixed text: the manager's own reasons are worded for the log, not for the person. */
export const REFUSED_PROMPT_MESSAGE =
    "Your prompt was not sent: the agent was busy or a fork of this chat was being made. It is back in the prompt box, so you can send it again.";

/**
 * Puts the prompts a session refused after they were queued back into the box, and says so. A prompt typed here is cleared from the box
 * when it enters the queue, so a refusal there would otherwise lose it without a word. The refused text goes first and what was typed since
 * stays after it, a blank line apart, so nothing typed is overwritten; a box that already holds the refused text is left as it is. It never
 * sends anything. A refusal is acted on once, per session, by a mark. Whether a refusal is old is decided by when it happened against the
 * window's own life, not by which snapshot shows it: the first snapshot of a session marks only the refusals from before this window
 * started (a window that was reloaded, or a session opened later, does not bring an earlier run's refusal back). A refusal from after the
 * window started is one it is waiting for, so it is restored once on whichever snapshot shows it, even a first one that was still being
 * read when the prompt was refused.
 *
 * The box is one for every session, so each restored text belongs to the session it came from: it is only ever put into the box while that
 * session is the open one ({@link select}). A refusal that arrives for another session waits for it, and a restored text that is still in the
 * box when another session is opened goes back to wait for its own session, so it cannot be sent into a chat it was not typed in.
 */
export class RefusedPrompts {
    private current: string | undefined;

    /** Text that waits for its session to be the open one. */
    private readonly pending = new Map<string, string>();

    private readonly seen = new Map<string, number>();

    /** The refused text last put into the box, and the session it came from; cleared once it has left the box for good. */
    private restored: { sessionId: string; text: string } | undefined;

    /** `startedAt` is when this window began (`Date.now()`, the clock the manager stamps `RefusedPrompt.at` with). */
    public constructor(
        private readonly box: PromptBox,
        private readonly notify: (message: string) => void,
        private readonly startedAt: number = Date.now(),
    ) {}

    /** The open session changed (`undefined`: none). Call it from the one place that changes it, before the new session's snapshot is applied. */
    public select(sessionId: string | undefined): void {
        if (sessionId === this.current) {
            return;
        }

        const { restored } = this;

        // Still in the box (sent, it would have left it): it goes back to wait for its own session, together with what was typed after it.
        if (restored !== undefined && this.current === restored.sessionId && this.box.read().includes(restored.text)) {
            this.park(restored.sessionId, this.box.read());
            this.box.clear();
        }

        this.restored = undefined;
        this.current = sessionId;

        if (sessionId === undefined) {
            return;
        }

        const waiting = this.pending.get(sessionId);

        if (waiting !== undefined) {
            this.pending.delete(sessionId);
            this.restore(sessionId, waiting);
        }
    }

    public apply(sessionId: string, refused: ReadonlyArray<RefusedPrompt> | undefined): void {
        const entries = refused ?? [];
        const known = this.seen.get(sessionId);
        // First snapshot of the session: the mark goes past the refusals that were already stored before this window started, no further.
        const mark = known ?? Math.max(0, ...entries.filter((entry) => entry.at < this.startedAt).map((entry) => entry.id));

        this.seen.set(sessionId, Math.max(mark, ...entries.map((entry) => entry.id)));

        const fresh = entries.filter((entry) => entry.id > mark);

        if (fresh.length === 0) {
            return;
        }

        const text = fresh.map((entry) => entry.text).join("\n\n");

        if (sessionId === this.current) {
            this.restore(sessionId, text);
        } else {
            this.park(sessionId, text);
        }
    }

    private park(sessionId: string, text: string): void {
        const before = this.pending.get(sessionId);

        this.pending.set(sessionId, before === undefined ? text : `${before}\n\n${text}`);
    }

    private restore(sessionId: string, text: string): void {
        const typed = this.box.read();

        if (typed.trim() === "") {
            this.box.write(text);
        } else if (typed !== text) {
            this.box.write(`${text}\n\n${typed}`);
        }

        this.restored = { sessionId, text };
        this.notify(REFUSED_PROMPT_MESSAGE);
    }
}
