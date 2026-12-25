/** Raw HTML (a comment, a tag with its attributes), which the renderer drops in part or whole. */
const HTML = /<[!/?a-z]/iu;

/** A link, footnote or `[//]:` definition: drawn nowhere unless something refers to it. */
const DEFINITION = /^[\s>*+-]*\[[^\]]*\]:/u;

const LINE_BREAK = /\r\n|\r|\n/u;

const FENCE_OPEN = /^(?<marks>`{3,})[^`]*$/u;
const FENCE_CLOSE = /^(?<marks>`{3,})\s*$/u;

/**
 * Whether drawing `markdown` could leave out text that is in it. A plan is allowed for what the person read, so one that could hide text
 * is shown as it was written. Errs towards saying yes: only what is in a fenced code block that starts at the margin is passed over.
 */
export const hidesText = (markdown: string): boolean => {
    let fence = 0;

    for (const line of markdown.split(LINE_BREAK)) {
        if (fence > 0) {
            if ((FENCE_CLOSE.exec(line)?.groups?.marks?.length ?? 0) >= fence) {
                fence = 0;
            }

            continue;
        }

        if (HTML.test(line) || DEFINITION.test(line)) {
            return true;
        }

        fence = FENCE_OPEN.exec(line)?.groups?.marks?.length ?? 0;
    }

    return false;
};
