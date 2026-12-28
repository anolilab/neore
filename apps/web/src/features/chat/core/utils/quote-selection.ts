import { cutText } from "@neore/ai/utils/cut-text";
/** Formats selected text as a Markdown blockquote that ends with a blank line, ready to append to a draft. */
export const formatQuote = (text: string): string => {
    const lines = text.trim().replaceAll("\r\n", "\n").split("\n");

    return `${lines.map((line) => (line.trim() === "" ? ">" : `> ${line}`)).join("\n")}\n\n`;
};

const EXCERPT_CHARS = 120;

/** A quote on one line for a chip: its whitespace folded, cut with an ellipsis past a short length. The chip also holds the whole quote for a screen reader. */
export const quoteExcerpt = (text: string): string => {
    const flat = text.replaceAll(/\s+/gu, " ").trim();

    return flat.length > EXCERPT_CHARS ? `${cutText(flat, EXCERPT_CHARS)}…` : flat;
};
