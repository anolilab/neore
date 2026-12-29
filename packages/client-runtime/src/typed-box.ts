/** What a message box knows about its text: whether the person typed all of it, and whether the app ever put any in. */
export interface TypedBox {
    readonly isTyped: boolean;
    readonly wasFilled: boolean;
}

/**
 * When a send may say that the person typed the message (`typed`), which lets their other agents read it. One rule for every message box:
 *
 * - Once the app put text in, the claim is gone. It comes back only with a send that empties the box, never by emptying it by hand.
 * - An undo can bring the app's text back, also after a send: it ends the claim in a box that ever held some.
 *
 * The desktop's window keeps a copy of the rule (`apps/desktop/src/device/window/prompt-drafts.ts`), checked with the same cases
 * (`typed-box-cases.ts`).
 */
export const typedBox = {
    empty: { isTyped: true, wasFilled: false } as TypedBox,
    /** The app put text in. */
    filled: (): TypedBox => {
        return { isTyped: false, wasFilled: true };
    },
    /** A send took the text, all of it or some. */
    sent: (box: TypedBox, isEmpty: boolean): TypedBox => {
        return { ...box, isTyped: box.isTyped || isEmpty };
    },
    /** An undo or a redo changed the text. */
    undone: (box: TypedBox): TypedBox => {
        return { ...box, isTyped: box.isTyped && !box.wasFilled };
    },
};
