import { secretToken, secretTokenParts } from "@neore/ai/utils";

/** Plain composer text → tiptap paragraph HTML (one `<p>` per line, escaped; the token of a held secret as its chip). */

const escapeHtml = (text: string): string =>
    text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&#039;");

/** The chip the editor reads back as a `secretChip` node; an editor without that node reads the token as text. */
const withSecretChips = (html: string): string =>
    secretTokenParts(html)
        .map(([text, id]) => text + (id === undefined ? "" : `<span data-secret-chip>${secretToken(id)}</span>`))
        .join("");

export const plainTextToHtml = (text: string): string =>
    text
        .split("\n")
        .map((line) => `<p>${line ? withSecretChips(escapeHtml(line)) : "<br>"}</p>`)
        .join("");
