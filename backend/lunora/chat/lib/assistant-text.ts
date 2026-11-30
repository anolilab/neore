/**
 * The text of an assistant message: a string, or the non-empty text parts of a content array joined by a space, as the
 * agent joins a row's text (`joinText`), so two parts never run together. Reasoning, tool calls and tool results are left
 * out: a tool result's own `output: { type: "text" }` is nested, never a text part.
 */
export const assistantText = (content: unknown): string => {
    if (typeof content === "string") {
        return content;
    }

    if (!Array.isArray(content)) {
        return "";
    }

    return (content as { text?: unknown; type?: unknown }[])
        .flatMap((part) => (part?.type === "text" && typeof part.text === "string" && part.text !== "" ? [part.text] : []))
        .join(" ");
};
