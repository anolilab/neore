/**
 * What the reading of a model's or an agent's reply for a commit text shares. Where a JSON object sits in a reply is each reader's own rule (an
 * agent's reply is searched block by block for one of the exact shape; a small model's answer is the last block or the bare object); that it is
 * parsed the same way and that its line ends are kept as the text fields show them is not.
 */

const CARRIAGE_RETURNS = /\r\n?/gu;

/** The text with each carriage return as the line break the text fields show, so what is shown is what is kept. */
export const lineFeedsOf = (text: string): string => text.replaceAll(CARRIAGE_RETURNS, "\n");

/** The object the text is, or `undefined` for text that is not JSON, and for JSON that is `null`, a number, a string or a list. */
export const parseJsonObject = (text: string): Record<string, unknown> | undefined => {
    try {
        const value: unknown = JSON.parse(text);

        return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
    } catch {
        return undefined;
    }
};
