/** Characters that show nothing, or turn the direction of what follows. The last one is a symbol by its class, and blank all the same. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u{2800}]/gu;

/** Everything that looks like the marks we put around these words. */
const QUOTES = /[\p{Pi}\p{Pf}„‚❛❜❝❞〝〞〟＂]/gu;

/**
 * Words of an agent, of a page or of a screen, for the person who approves them. What nobody would see is shown as what it is, and a quotation mark
 * as a plain one: text in “…” ends where we end it, and cannot pass for another step or hide a part of itself.
 */
export const shown = (text: string): string =>
    text
        .replaceAll(QUOTES, '"')
        .replaceAll(/\r?\n/gu, "⏎")
        .replaceAll(UNSEEN, (mark) => `<U+${(mark.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}>`)
        .replaceAll(/\p{Zs}{3,}/gu, (run) => ` <${String(run.length)} spaces> `)
        .replaceAll(/\p{Zs}/gu, " ");
