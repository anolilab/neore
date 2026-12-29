/** Raw HTML (a comment, a tag with its attributes), which the renderer drops in part or whole. */
const HTML = /<[!/?a-z]/iu;

/** A link, footnote or `[//]:` definition: drawn nowhere unless something refers to it. Its name can start on an earlier line. */
const DEFINITION = /\]:/u;

/** A link that holds more than an address, such as a title, which is not drawn. It can go on on the next line. */
const LINK_WITH_TITLE = /\]\((?![^\s()]*\))/u;

/** Words after the language of a code block, on the line that opens it: they are not drawn. */
const FENCE_WORDS = /^[^`~]*(?:`{3,}[^\s`]*|~{3}\S*)\s+\S/u;

/**
 * A character written as a code (`&#x202E;`, `&zwnj;`): the plan is looked through for unseen characters before the renderer turns the code into one. The
 * few that stand for a character everybody sees are left out, so a plan that mentions them stays readable.
 */
const CHARACTER_CODE = /&(?!(?:amp|apos|gt|lt|quot);)#?[\da-z]+;/iu;

const HIDING = [HTML, DEFINITION, LINK_WITH_TITLE, FENCE_WORDS, CHARACTER_CODE];

const LINE_BREAK = /\r\n|\r|\n/u;

/** A code block at the margin, which is the only kind passed over. */
const FENCE_OPEN = /^(?<marks>`{3,})[^`]*$/u;
const FENCE_CLOSE = /^ {0,3}(?<marks>`{3,})[ \t]*$/u;

/** Marks that could open a code block of another kind (indented, in a list, with tildes): where that one ends is not worked out here. */
const OTHER_FENCE = /`{3}|~{3}/u;

/** The line under a table's head. */
const TABLE_RULE = /^[\s>|:]*-[\s|:-]*$/u;
const ROW_START = /^[\s>]*\|?/u;
const ROW_END = /\|$/u;
const BLANK = /^[\s>]*$/u;

const countCells = (row: string): number => row.trim().replace(ROW_START, "").replace(ROW_END, "").split("|").length;

/**
 * Whether drawing `markdown` could leave out text that is in it, or show another than it holds. A plan is allowed for what the person read, so one
 * that could hide text is shown as it was written. Errs towards saying yes: only what is in a fenced code block that starts at the margin is passed over,
 * and none after a fence of another kind.
 */
export const hidesText = (markdown: string): boolean => {
    let fence = 0;
    let isSure = true;
    // Of the table the line could be in: a row's cells past them are not drawn.
    let columns = Infinity;

    for (const line of markdown.split(LINE_BREAK)) {
        if (fence > 0) {
            if ((FENCE_CLOSE.exec(line)?.groups?.marks?.length ?? 0) >= fence) {
                fence = 0;
            }

            continue;
        }

        if (HIDING.some((pattern) => pattern.test(line)) || countCells(line) > columns) {
            return true;
        }

        if (BLANK.test(line)) {
            columns = Infinity;
        } else if (TABLE_RULE.test(line)) {
            columns = Math.min(columns, countCells(line));
        }

        const opened = FENCE_OPEN.exec(line)?.groups?.marks?.length ?? 0;

        isSure &&= opened > 0 || !OTHER_FENCE.test(line);
        fence = isSure ? opened : 0;
    }

    return false;
};
