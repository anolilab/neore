/**
 * The dark version of every mail: one `<style>` block for the clients that read one.
 *
 * - `prefers-color-scheme: dark` for Apple Mail, Outlook for Mac and other clients that read the block. Gmail does not: it recolours the light version itself.
 * - `[data-ogsc]` (text) and `[data-ogsb]` (background), the attributes the Outlook apps put on the mail before they recolour it themselves.
 *
 * Each rule is `!important`, because the inline style it replaces would win otherwise. A client that drops the block shows the inline
 * (light) colours, which stand on their own: the dark set is only ever an addition. Both sets come from `palette` in `styles.ts`.
 */
import { classes, palette } from "./styles";

const { dark } = palette;

/** The classes and what dark colours them: `color`, `background-color`, `border-top-color`. */
const RULES: ReadonlyArray<{ background?: string; border?: string; className: string; color?: string }> = [
    { background: dark.page, className: classes.page },
    { background: dark.band, className: classes.band },
    { className: classes.brand, color: dark.onBand },
    { className: classes.ink, color: dark.ink },
    { className: classes.quiet, color: dark.quiet },
    { background: dark.action, className: classes.action, color: dark.onAction },
    { background: dark.code, className: classes.code, color: dark.ink },
    { border: dark.line, className: classes.line },
];

const declarations = ({ background, border, color }: (typeof RULES)[number]): string =>
    [
        background === undefined ? "" : `background-color:${background}!important`,
        color === undefined ? "" : `color:${color}!important`,
        border === undefined ? "" : `border-top-color:${border}!important`,
    ]
        .filter(Boolean)
        .join(";");

/** The page's own cell, which `Body` (`primitives/`) leaves without a class. Reached from the page's class and not from `body`: some clients turn the body into a `div`. */
const PAGE_CELL = `.${classes.page}>table>tbody>tr>td`;

const mediaRules = RULES.map(
    (rule) => `${rule.className === classes.page ? `.${rule.className},${PAGE_CELL}` : `.${rule.className}`}{${declarations(rule)}}`,
).join("");

const outlookRules = RULES.flatMap((rule) => {
    const selector = rule.className === classes.page ? `.${rule.className},${PAGE_CELL}` : `.${rule.className}`;
    const text = rule.color === undefined ? "" : `[data-ogsc] ${selector.replaceAll(",", ",[data-ogsc] ")}{color:${rule.color}!important}`;
    const ground =
        rule.background === undefined && rule.border === undefined
            ? ""
            : `[data-ogsb] ${selector.replaceAll(",", ",[data-ogsb] ")}{${[
                  rule.background === undefined ? "" : `background-color:${rule.background}!important`,
                  rule.border === undefined ? "" : `border-top-color:${rule.border}!important`,
              ]
                  .filter(Boolean)
                  .join(";")}}`;

    return [text, ground];
}).join("");

/** The text of the `<style>` block. */
export const darkModeCss = `:root{color-scheme:light dark;supported-color-schemes:light dark}@media (prefers-color-scheme:dark){${mediaRules}}${outlookRules}`;
