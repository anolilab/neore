const DIGIT = /^Digit([1-9])$/;

/**
 * Keys for the tabs of the focused pane. A browser keeps Ctrl+Tab, Ctrl+W, Ctrl+1 to 9 and (on Windows and Linux) Alt+1 to 9 for its
 * own tabs, and a page never sees them, so the chords here are Ctrl+Alt+Arrow, Ctrl+Alt+W and Ctrl+Alt+1 to 9 with the literal
 * Control key (not Command on a Mac), which no browser takes. They are matched on `code`: Option changes `key` on a Mac.
 */
export type TabShortcut = { delta: -1 | 1; type: "step" } | { number: number; type: "jump" } | { type: "close" };

export const tabShortcutFor = (
    event: Pick<KeyboardEvent, "altKey" | "code" | "ctrlKey" | "getModifierState" | "metaKey" | "repeat" | "shiftKey">,
): TabShortcut | undefined => {
    // AltGr reports Control and Alt together on Windows: it types characters (`{`, `[`, `]`) on many layouts and is never a chord.
    if (!event.ctrlKey || !event.altKey || event.metaKey || event.shiftKey || event.getModifierState("AltGraph")) {
        return undefined;
    }

    if (event.code === "ArrowRight" || event.code === "ArrowLeft") {
        return { delta: event.code === "ArrowRight" ? 1 : -1, type: "step" };
    }

    // A held key repeats its keydown: a repeat is never a second close.
    if (event.code === "KeyW") {
        return event.repeat ? undefined : { type: "close" };
    }

    const digit = DIGIT.exec(event.code);

    return digit === null ? undefined : { number: Number(digit[1]), type: "jump" };
};
