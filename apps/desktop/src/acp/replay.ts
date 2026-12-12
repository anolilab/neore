/**
 * Collects the history an agent replays while it loads one of its saved sessions (`session/load`): a
 * `session/update` for every message it kept. Each user message starts a turn; the agent's text and reasoning that
 * follow belong to it. Tool calls, plans and the rest are not kept, as for a turn that ran here: a reply row holds
 * text and reasoning.
 *
 * Everything in a transcript came from the agent. It is cut to the sizes the backend takes, masked with the values
 * the user asked to hide (`scrub`), and bounded in memory: a session cannot grow it past the caps.
 */

import { FrameFilter } from "./context-frame";

/** One prompt and the reply to it. Either side may be empty (a transcript can open with the agent), never both. */
export interface ReplayedTurn {
    reasoning: string;
    text: string;
    user: string;
}

// The backend's limits on one `import_turn` (`backend/lunora/acp/validators.ts`).
export const MAX_IMPORT_USER_CHARS = 100_000;
export const MAX_IMPORT_TEXT_CHARS = 65_536;
export const MAX_IMPORT_REASONING_CHARS = 65_536;
/** The backend's `MAX_IMPORT_TURNS`: the first turns are kept. */
export const MAX_IMPORTED_TURNS = 1000;

/**
 * All the text of one import, in characters. The per-turn limits alone allow about 230 million (1000 turns of
 * 230,000), which a hostile agent could make this process hold; a real session is far below this. Turns past it
 * are dropped like turns past {@link MAX_IMPORTED_TURNS}.
 */
export const MAX_IMPORT_TOTAL_CHARS = 8_000_000;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The text of a content block; anything that is not text shows as its type, in brackets (as the live transcript does). */
const contentText = (content: unknown): string => {
    if (!isRecord(content)) {
        return "";
    }

    if (content.type === "text") {
        return typeof content.text === "string" ? content.text : "";
    }

    return `[${typeof content.type === "string" ? content.type : "content"}]`;
};

type Field = keyof ReplayedTurn;

const LIMITS: Record<Field, number> = { reasoning: MAX_IMPORT_REASONING_CHARS, text: MAX_IMPORT_TEXT_CHARS, user: MAX_IMPORT_USER_CHARS };

interface Open extends ReplayedTurn {
    /** A discarded turn that has been counted. */
    counted?: boolean;
    cut: Set<Field>;
    /** Past the turn limit (or the text limit): collected into nothing, and counted in `droppedTurns` once it has content. */
    discarded: boolean;
    /** Takes the guidance frames the desktop sent out of the person's words, however an agent cut and ordered them. */
    frames: FrameFilter;
    /** The agent has answered: the next user message is a new turn. */
    spoke: boolean;
    /** The agent's id of the user message being collected; a different one starts the next turn. */
    userMessageId: string | undefined;
}

export interface Replay {
    /** Turns past the cap that were dropped. */
    droppedTurns: number;
    /** Turns with a field cut to its limit. */
    shortenedTurns: number;
    turns: ReplayedTurn[];
}

/** The turn with each field cut to its limit, and whether any needed it. */
const cutToLimits = (turn: ReplayedTurn): { cut: boolean; kept: ReplayedTurn } => {
    return {
        cut: turn.reasoning.length > LIMITS.reasoning || turn.text.length > LIMITS.text || turn.user.length > LIMITS.user,
        kept: { reasoning: turn.reasoning.slice(0, LIMITS.reasoning), text: turn.text.slice(0, LIMITS.text), user: turn.user.slice(0, LIMITS.user) },
    };
};

export class ReplayCollector {
    private current: Open | undefined;

    private droppedTurns = 0;

    /** The total cap was reached: no more text is kept and no more turns start. */
    private full = false;

    private readonly open: Open[] = [];

    private total = 0;

    public constructor(
        private readonly nativeSessionId: string,
        private readonly scrub: (text: string) => string = (text) => text,
        private readonly maxTotalChars = MAX_IMPORT_TOTAL_CHARS,
        /** The longest hidden value: a cut may fall inside one whose rest was never collected, so its prefix is dropped. */
        private readonly secretLength = 0,
    ) {}

    /** The `params` of one `session/update`. Anything but the loading session's history is ignored. */
    public update(params: unknown): void {
        if (!isRecord(params) || params.sessionId !== this.nativeSessionId || !isRecord(params.update)) {
            return;
        }

        const { update } = params;
        const text = contentText(update.content);

        switch (update.sessionUpdate) {
            case "agent_message_chunk": {
                this.settleHeld();
                this.current ??= this.begin(undefined);
                this.current.spoke = true;
                this.append("text", text);
                break;
            }
            case "agent_thought_chunk": {
                this.settleHeld();
                this.current ??= this.begin(undefined);
                this.current.spoke = true;
                this.append("reasoning", text);
                break;
            }
            case "user_message_chunk": {
                const messageId = typeof update.messageId === "string" ? update.messageId : undefined;

                // The same message carries on; a new one, or the first after the agent spoke, is a new turn.
                if (this.current === undefined || this.current.spoke || (messageId !== undefined && messageId !== this.current.userMessageId)) {
                    this.settleHeld();
                    this.begin(messageId);
                }

                this.appendUser(text);
                break;
            }
            default: {
                break;
            }
        }
    }

    public result(): Replay {
        this.settleHeld();

        const turns: ReplayedTurn[] = [];
        let shortenedTurns = 0;

        for (const turn of this.open) {
            // Masking can shorten a field, so the cut is applied once more after it.
            const { cut, kept } = cutToLimits({ reasoning: this.scrub(turn.reasoning), text: this.scrub(turn.text), user: this.scrub(turn.user) });

            if (kept.user.trim() === "" && kept.text.trim() === "" && kept.reasoning.trim() === "") {
                continue;
            }

            if (cut || turn.cut.size > 0) {
                shortenedTurns += 1;
            }

            turns.push(kept);
        }

        return { droppedTurns: this.droppedTurns, shortenedTurns, turns };
    }

    private begin(userMessageId: string | undefined): Open {
        // A turn that came to nothing (the guidance frame alone, under a message id of its own) gives its slot back to this one.
        this.reclaimEmpty();

        const turn: Open = { cut: new Set(), discarded: false, frames: new FrameFilter(), reasoning: "", spoke: false, text: "", user: "", userMessageId };

        if (this.open.length >= MAX_IMPORTED_TURNS || this.full) {
            // Collected into nothing, and counted once it has content: the turn after it still ends this one.
            turn.discarded = true;
            this.current = turn;

            return turn;
        }

        this.open.push(turn);
        this.current = turn;

        return turn;
    }

    /** The turn being collected holds nothing (every field empty, nothing cut) and is the newest kept one: it is taken back out. */
    private reclaimEmpty(): void {
        const turn = this.current;

        if (turn !== undefined && this.open.at(-1) === turn && turn.user === "" && turn.text === "" && turn.reasoning === "" && turn.cut.size === 0) {
            this.open.pop();
        }
    }

    /**
     * The person's words, with the guidance frames the desktop sent beside the prompt taken out (an agent that kept them replays
     * them as the person's own message: in one piece or several, first or later in the turn, one or more). A turn can hold
     * several prompts when the agent gives no message ids, so the filter looks for a frame all through it.
     */
    private appendUser(chunk: string): void {
        const kept = this.current?.frames.feed(chunk);

        this.append("user", kept ?? "");
    }

    /** The user message ended (the agent spoke, another began, or the history is over): what the filter kept back is not a frame, and is kept as it came. */
    private settleHeld(): void {
        this.append("user", this.current?.frames.end() ?? "");
    }

    private append(field: Field, chunk: string): void {
        const turn = this.current;

        if (turn === undefined || chunk === "") {
            return;
        }

        if (turn.discarded) {
            if (turn.counted !== true) {
                turn.counted = true;
                this.droppedTurns += 1;
            }

            return;
        }

        if (this.open.at(-1) !== turn) {
            return;
        }

        const limit = LIMITS[field];

        if (turn.cut.has(field)) {
            return;
        }

        const next = turn[field] + chunk;
        // Masked before it is cut: a value that straddles the cut would otherwise leave its first half readable.
        const kept = next.length <= limit ? next : this.scrub(next).slice(0, Math.max(0, limit - Math.max(0, this.secretLength - 1)));
        const added = kept.length - turn[field].length;

        if (this.total + added > this.maxTotalChars) {
            this.full = true;
            turn.cut.add(field);

            return;
        }

        if (next.length > limit) {
            turn.cut.add(field);
        }

        this.total += added;
        turn[field] = kept;
    }
}
