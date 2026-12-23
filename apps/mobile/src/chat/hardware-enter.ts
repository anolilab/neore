import type { DraftStore } from "./draft-store";

/**
 * How long a hardware Enter's two signals may be apart: the submit the keyboard wrapper reports and the newline the
 * text field inserts for the same key. They arrive in a platform-dependent order, a few milliseconds apart; the window
 * only has to outlast a busy JS thread and stay shorter than two deliberate key presses.
 */
export const ENTER_PAIR_WINDOW_MS = 300;

export interface HardwareEnterContext {
    /** Whether the Send button would act right now: false while a send runs, the control is off or a reply is awaited. */
    canSend: boolean;
    draft: DraftStore;
    send: () => void;
}

export interface HardwareEnter {
    /** The text field's change, in place of writing it to the draft: a newline made by Enter is dropped. */
    change: (next: string, context: HardwareEnterContext) => void;
    /** The keyboard wrapper's submit, reported for a hardware Enter without Shift. */
    submit: (context: HardwareEnterContext) => void;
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
 * Enter sends and Shift+Enter keeps its newline, for a hardware keyboard. The keyboard wrapper reports a submit and the
 * text field still inserts the newline, so a send is only made when BOTH are seen within `ENTER_PAIR_WINDOW_MS`, in
 * either order, and the newline is then not kept:
 *
 * - A submit with no newline (a key the input method took, such as confirming composed text) sends nothing.
 * - A newline with no submit (Shift+Enter, the on-screen Return key, a paste) is typed text and stays in the draft.
 * - A blocked or empty send drops the newline too and changes nothing else, so no text is lost.
 *
 * It only holds the two timestamps; the draft and the send belong to the caller. A stale submit never turns a later
 * Shift+Enter into a send, because the window runs out.
 */
export const createHardwareEnter = (now: () => number = Date.now): HardwareEnter => {
    // The moment of a submit still waiting for its newline.
    let submittedAt: number | undefined;
    // The newline change that was written to the draft and still waits for its submit.
    let inserted: { at: number; next: string; previous: string } | undefined;

    const isRecent = (at: number | undefined): boolean => at !== undefined && now() - at <= ENTER_PAIR_WINDOW_MS;

    const press = ({ canSend, send }: HardwareEnterContext) => {
        if (canSend) {
            send();
        }
    };

    return {
        change: (next, context) => {
            const { draft } = context;

            if (isNewlineInsertion(next, draft.get())) {
                if (isRecent(submittedAt)) {
                    // Enter: the newline is not written. The text field puts the draft's own text back, since its value is the draft.
                    submittedAt = undefined;
                    inserted = undefined;
                    press(context);

                    return;
                }

                inserted = { at: now(), next, previous: draft.get() };
            } else {
                inserted = undefined;
            }

            draft.set(next);
        },
        submit: (context) => {
            const { draft } = context;

            if (inserted !== undefined && isRecent(inserted.at) && draft.get() === inserted.next) {
                // The newline came first: take it back out of the draft, then send.
                const { previous } = inserted;

                inserted = undefined;
                submittedAt = undefined;
                draft.set(previous);
                press(context);

                return;
            }

            submittedAt = now();
        },
    };
};
