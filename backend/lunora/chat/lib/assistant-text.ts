/**
 * The text of an assistant message: a string, or the text parts of a content array joined as written. Reasoning, tool
 * calls and tool results are left out: a tool result's own `output: { type: "text" }` is nested, never a text part.
 */
export const assistantText = (content: unknown): string => {
    if (typeof content === "string") {
        return content;
    }

    if (!Array.isArray(content)) {
        return "";
    }

    return (content as { text?: unknown; type?: unknown }[])
        .flatMap((part) => (part?.type === "text" && typeof part.text === "string" ? [part.text] : []))
        .join("");
};
