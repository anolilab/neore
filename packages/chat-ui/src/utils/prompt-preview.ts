const WHITESPACE_RE = /\s+/g;
// `[label](target)`: a prompt's attachment links keep their label and drop the target, which is markup to a reader.
// The label excludes `[` as well as `]`, so a failed match ends at the next opening bracket and a run of
// unmatched brackets is scanned once, not once per bracket.
// A target may hold balanced parentheses (`Function_(mathematics)`). Each alternative starts on a different character,
// so the target scan has no overlapping paths.
const MARKDOWN_LINK_RE = /\[((?:\\.|[^[\]\\\n])+)\]\((?:[^()\s]|\([^()\s]*\))*(?:\s+["'][^"'\n]*["'])?\)/g;
// A label may escape its brackets (`[report \[v2\].pdf]`); the preview shows the character, not the escape.
const LABEL_ESCAPE_RE = /\\(.)/g;

/** A prompt on one line, its links reduced to their labels, cut to `maxChars` with an ellipsis: for a list of prompts. */
export const toPromptPreview = (text: string, maxChars: number): string => {
    const flat = text
        .replaceAll(MARKDOWN_LINK_RE, (_match, label: string) => label.replaceAll(LABEL_ESCAPE_RE, "$1"))
        .replaceAll(WHITESPACE_RE, " ")
        .trim();

    return flat.length > maxChars ? `${flat.slice(0, maxChars - 1).trimEnd()}…` : flat;
};
