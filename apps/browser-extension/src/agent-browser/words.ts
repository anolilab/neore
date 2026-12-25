/**
 * Words of an agent or of a page, for the person who approves them. The desktop app has the same rules (`apps/desktop/src/shown.ts`, held equal by
 * `words.test.ts`): what nobody would see is shown as what it is, and text in “…” ends where we end it.
 */

/** Characters that show nothing, or turn the direction of what follows. The last one is a symbol by its class, and blank all the same. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u{2800}]/gu;

/** Everything that looks like the marks we put around these words. */
const QUOTES = /[\p{Pi}\p{Pf}„‚❛❜❝❞〝〞〟＂]/gu;

export const shown = (text: string): string =>
    text
        .replaceAll(QUOTES, '"')
        .replaceAll(/\r?\n/gu, "⏎")
        .replaceAll(UNSEEN, (mark) => `<U+${(mark.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, "0")}>`)
        .replaceAll(/\p{Zs}{3,}/gu, (run) => ` <${String(run.length)} spaces> `)
        .replaceAll(/\p{Zs}/gu, " ");
