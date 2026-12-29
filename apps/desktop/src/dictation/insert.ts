import { clampText, MAX_COMPOSE_CHARS } from "../site.js";

export interface InsertDependencies {
    /** Can the main window put text in its composer right now? False when it is closed or on a sign-in screen. */
    canTakeDraft: () => boolean;
    /** The existing draft channel: opens a new chat with the text in the composer and sends nothing. Brings the window forward only when told to. */
    handOffDraft: (text: string, focus: boolean) => void;
    /** Is the account that was signed in when the dictation began still the one that is? */
    isSameAccount: () => Promise<boolean>;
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

/** The dictated text goes to the composer as a draft; where it cannot, it is copied and the person is told. Without `mayFocus` they are told too, and Neore stays behind. */
export const insertDictation = async (dependencies: InsertDependencies, text: string, mayFocus: boolean): Promise<void> => {
    const clamped = clampText(text, MAX_COMPOSE_CHARS);
    const isSameAccount = await dependencies.isSameAccount();

    if (!dependencies.canTakeDraft()) {
        await copyAndTell(dependencies, clamped, "Neore has no chat open to put it in");
    } else if (isSameAccount) {
        dependencies.handOffDraft(clamped, mayFocus);

        if (!mayFocus) {
            dependencies.notify("Dictation", "Your text is in the message box of a new chat in Neore.");
        }
    } else {
        await copyAndTell(dependencies, clamped, "Neore did not put it in a chat, because another account is signed in now");
    }
};
