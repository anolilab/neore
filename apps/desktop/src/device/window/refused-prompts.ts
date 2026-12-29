import type { RefusedPrompt } from "../../acp/types";
import type { PromptDrafts } from "./prompt-drafts";

/** Shown when a queued prompt was refused. Fixed text: the manager's own reasons are worded for the log, not for the person. */
export const REFUSED_PROMPT_MESSAGE =
    "Your prompt was not sent: the agent was busy, had reached its usage limit, or a fork of this chat was being made. It is back in the prompt box, so you can send it again.";

/**
 * Puts the prompts a session refused after they were queued back into that session's draft, and says so. A prompt typed here is cleared
 * from the box when it enters the queue, so a refusal there would otherwise lose it without a word. The refused text goes first and what
 * was typed in that session since stays after it, a blank line apart, so nothing typed is overwritten; a draft that already holds exactly
 * the refused text is left as it is. It never sends anything. A refusal is acted on once, per session, by a mark. Whether a refusal is old
 * is decided by when it happened against the window's own life, not by which snapshot shows it: the first snapshot of a session marks only
 * the refusals from before this window started (a window that was reloaded, or a session opened later, does not bring an earlier run's
 * refusal back). A refusal from after the window started is one it is waiting for, so it is restored once on whichever snapshot shows it,
 * even a first one that was still being read when the prompt was refused.
 *
 * The box is one for every session, but each session has its own draft ({@link PromptDrafts}), and a refusal goes into the draft of the
 * session it came from, open or not: it is never merged with another session's text and never shown in another session's box. The draft
 * stays that session's whatever is edited in it, so a text that is changed after it was restored is kept as the person left it. The notice
 * is shown when the draft is in front of the person: at once for the open session, else when that session is opened (once more on the next
 * opening only while the draft still holds text). The notice belongs to the session it refers to: opening another session hides it, and
 * shows only that session's own notice, if it has one.
 */
export class RefusedPrompts {
    /** Sessions whose draft holds a restored text the person has not been told about since they last had it open. */
    private readonly unannounced = new Set<string>();

    private current: string | undefined;

    /** The session whose notice is on screen now. */
    private showing: string | undefined;

    private readonly seen = new Map<string, number>();

    /** `startedAt` is when this window began (`Date.now()`, the clock the manager stamps `RefusedPrompt.at` with). */
    public constructor(
        private readonly drafts: PromptDrafts,
        private readonly notify: (message: string) => void,
        /** Takes the notice off the screen; called when the session it belongs to is no longer the open one. */
        private readonly hide: () => void,
        private readonly startedAt: number = Date.now(),
    ) {}

    /** The open session changed (`undefined`: none). Call it right after {@link PromptDrafts.select}, before the new session's snapshot is applied. */
    public select(sessionId: string | undefined): void {
        const left = this.current;

        this.current = sessionId;

        if (this.showing !== undefined && this.showing !== sessionId) {
            this.showing = undefined;
            this.hide();
        }

        // A draft that was emptied before it was left has nothing to be told about on its return.
        if (left !== undefined && left !== sessionId && this.drafts.read(left).trim() === "") {
            this.unannounced.delete(left);
        }

        if (sessionId === undefined || !this.unannounced.delete(sessionId)) {
            return;
        }

        // A draft that was sent or cleared meanwhile has nothing to announce.
        if (this.drafts.read(sessionId).trim() !== "") {
            this.announce(sessionId);
        }
    }

    /** A prompt was sent from the session: whatever was restored there has been dealt with, so what is typed next is not a refusal. */
    public sent(sessionId: string): void {
        this.unannounced.delete(sessionId);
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

        if (fresh.some((entry) => entry.typed !== true)) {
            this.drafts.markMixed(sessionId);
        }

        this.restore(sessionId, fresh.map((entry) => entry.text).join("\n\n"));
    }

    private restore(sessionId: string, text: string): void {
        const typed = this.drafts.read(sessionId);

        if (typed.trim() === "") {
            this.drafts.write(sessionId, text);
        } else if (typed !== text) {
            this.drafts.write(sessionId, `${text}\n\n${typed}`);
        }

        // Kept for the next opening too: the person may leave the draft unsent, and then it is told about again when they come back.
        this.unannounced.add(sessionId);

        if (sessionId === this.drafts.open) {
            this.announce(sessionId);
        }
    }

    private announce(sessionId: string): void {
        this.showing = sessionId;
        this.notify(REFUSED_PROMPT_MESSAGE);
    }
}
