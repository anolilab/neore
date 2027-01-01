import type { DraftStore } from "./draft-store";

/**
 * How long a hardware Enter's two signals may be apart: the submit the keyboard wrapper reports and the newline the
 * text field inserts for the same key. They are a few milliseconds apart; the window only has to outlast a busy JS
 * thread and stay shorter than two deliberate key presses.
 */
export const ENTER_PAIR_WINDOW_MS = 300;

export interface HardwareEnterContext {
    /** Whether the Send button would act right now: false while a send runs, the control is off or a reply is awaited. */
    canSend: boolean;
    draft: DraftStore;
    send: () => void;
}

export interface HardwareEnterOptions {
    /**
     * Whether the field may insert the newline BEFORE the wrapper reports the submit. Android reports the submit first
     * (the key listener runs before the field handles the key), so there a newline that arrived earlier is always typed
     * text (Shift+Enter) and is never paired with a later submit. Where the order is not known, leave this on.
     */
    canNewlineComeFirst?: boolean;
    now?: () => number;
}

export interface HardwareEnter {
    /** The text field's change, in place of writing it to the draft: a newline made by Enter is dropped. */
    change: (next: string, context: HardwareEnterContext) => void;
    /** The keyboard wrapper's submit, with the field's text at the key press, for a hardware Enter without Shift. */
    submit: (text: string, context: HardwareEnterContext) => void;
}

/** True when `next` is `previous` with exactly one newline put in, wherever the caret was. */
export const isNewlineInsertion = (next: string, previous: string): boolean => {
    let index = 0;

    while (index < previous.length && next[index] === previous[index]) {
        index += 1;
    }

    return next[index] === "\n" && next.slice(index + 1) === previous.slice(index);
};

/**
 * Enter sends and Shift+Enter keeps its newline, for a hardware keyboard. The keyboard wrapper reports a submit with the
 * field's text at the key press, and the field still inserts the newline, so a send is made only when the newline is
 * that text with one newline put in, seen within `ENTER_PAIR_WINDOW_MS`, and the newline is then not kept:
 *
 * - A submit with no newline (a key the input method took, such as confirming composed text) sends nothing.
 * - A newline with no submit (Shift+Enter, the on-screen Return key, a paste) is typed text and stays in the draft.
 * - A blocked or empty send drops the newline too and changes nothing else, so no text is lost.
 * - Text that was sent is never written back: a newline that follows the send it belongs to is dropped, not stored.
 *
 * It only holds a few timestamps; the draft and the send belong to the caller.
 */
export const createHardwareEnter = ({ canNewlineComeFirst = false, now = Date.now }: HardwareEnterOptions = {}): HardwareEnter => {
    // A submit still waiting for its newline: the field's text when the key was pressed.
    let pending: { at: number; text: string } | undefined;
    // A newline change that was written to the draft and may still get its submit (only where it may come first).
    let inserted: { at: number; next: string; previous: string } | undefined;
    // The text of a send made on a newline that came first: its own newline may still follow, and is not kept.
    let sent: { at: number; text: string } | undefined;

    const isRecent = (at: number | undefined): boolean => at !== undefined && now() - at <= ENTER_PAIR_WINDOW_MS;

    const press = ({ canSend, send }: HardwareEnterContext) => {
        if (canSend) {
            send();
        }
    };

    return {
        change: (next, context) => {
            const { draft } = context;

            if (pending !== undefined && isRecent(pending.at) && isNewlineInsertion(next, pending.text)) {
                // Enter: the newline is not written. The text field puts the draft's own text back, since its value is the draft.
                pending = undefined;
                inserted = undefined;
                press(context);

                return;
            }

            if (sent !== undefined && isRecent(sent.at) && isNewlineInsertion(next, sent.text)) {
                sent = undefined;

                return;
            }

            // Anything else the field reports ends what was waiting: a submit with no newline sends nothing.
            pending = undefined;
            sent = undefined;
            inserted = canNewlineComeFirst && isNewlineInsertion(next, draft.get()) ? { at: now(), next, previous: draft.get() } : undefined;
            draft.edit(next);
        },
        submit: (text, context) => {
            const { draft } = context;

            if (inserted !== undefined && isRecent(inserted.at) && draft.get() === inserted.next && (text === inserted.next || text === inserted.previous)) {
                // The newline came first: take it back out of the draft, then send.
                const { previous } = inserted;

                inserted = undefined;
                pending = undefined;
                sent = { at: now(), text };
                draft.set(previous);
                press(context);

                return;
            }

            pending = { at: now(), text };
        },
    };
};
