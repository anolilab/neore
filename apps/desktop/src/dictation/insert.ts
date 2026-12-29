import { clampText, MAX_COMPOSE_CHARS } from "../site.js";

export interface InsertDependencies {
    /** Can the main window put text in its composer right now? False when it is closed or on a sign-in screen. */
    canTakeDraft: () => boolean;

    /**
     * The existing draft channel: adds the text to the composer of the chat that is open, else to a new chat's, and sends nothing. The page then
     * goes to the new chat and puts the cursor in its composer. Brings the window forward only when told to.
     */
    handOffDraft: (text: string, focus: boolean) => void;
    /** Is the account that was signed in when the dictation began still the one that is? */
    isSameAccount: () => Promise<boolean>;
    /** Does the main window have the focus, so that the person may be typing in it? */
    isTypingInNeore: () => boolean;
    notify: (title: string, body: string) => void;
    writeClipboard: (text: string) => Promise<void>;
}

/** Told after the write has answered: a clipboard that refused the text must not be reported as holding it. */
const copyAndTell = async ({ notify, writeClipboard }: InsertDependencies, text: string, reason: string): Promise<void> => {
    try {
        await writeClipboard(text);
    } catch {
        notify("Dictation", `${reason} and could not copy the text to your clipboard, so it was lost. Say it again.`);

        return;
    }

    notify("Dictation", `${reason}, so the text is on your clipboard.`);
};

/**
 * The dictated text goes to the composer as a draft; where it cannot, it is copied and the person is told. Without `mayFocus` nothing may change
 * under their hands: Neore stays behind and a notice says where the text is, and when they are in Neore itself the text is copied.
 */
export const insertDictation = async (dependencies: InsertDependencies, text: string, mayFocus: boolean): Promise<void> => {
    const clamped = clampText(text, MAX_COMPOSE_CHARS);
    // Asked before anything is waited for: the dictation window closes next, which can give the main window the focus.
    const isTypingInNeore = dependencies.isTypingInNeore();
    const isSameAccount = await dependencies.isSameAccount();

    if (!dependencies.canTakeDraft()) {
        await copyAndTell(dependencies, clamped, "Neore has no chat open to put it in");
    } else if (!isSameAccount) {
        await copyAndTell(dependencies, clamped, "Neore did not put it in a chat, because another account is signed in now");
    } else if (isTypingInNeore && !mayFocus) {
        await copyAndTell(dependencies, clamped, "Neore did not put it in a chat, because you may be typing in one");
    } else {
        dependencies.handOffDraft(clamped, mayFocus);

        if (!mayFocus) {
            dependencies.notify("Dictation", "Your text is in the message box in Neore, of the chat that was open or of a new one.");
        }
    }
};
