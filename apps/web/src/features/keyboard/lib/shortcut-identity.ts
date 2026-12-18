/**
 * A shortcut reduced to what it means: modifier spelling and order do not matter, `cmd` is `meta`, and the literal `control` is `ctrl`
 * (both are the Control key wherever a chord can clash with it). Two bindings on one chord have the same identity.
 */
export const shortcutIdentity = (value: string): string => {
    const parts = value.toLowerCase().split("+");
    const key = parts.pop() ?? "";
    // "control" is the literal Control key and "ctrl" the platform modifier: both are Control wherever the chord can clash with it.
    const modifiers = new Set(parts.map((modifier) => ({ cmd: "meta", control: "ctrl" })[modifier] ?? modifier));

    return [...[...modifiers].toSorted((a, b) => a.localeCompare(b)), key].join("+");
};

/** A chord as the editor sees it: Command and Control are one key (`eventToShortcut` spells both `ctrl`), so `cmd+enter` is `ctrl+enter`. */
export const editorChordIdentity = (value: string): string => shortcutIdentity(value.toLowerCase().replaceAll(/\b(?:cmd|command|meta)\b/gu, "ctrl"));
