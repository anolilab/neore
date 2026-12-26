/**
 * The light and the dark colours of every mail come from one table (`components/styles.ts#palette`). This holds both sets to
 * the contrast the text needs, and the dark block to the classes the templates put on their elements.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { darkModeCss } from "./components/dark-mode";
import { classes, palette, styles } from "./components/styles";

const channel = (value: number): number => {
    const scaled = value / 255;

    return scaled <= 0.04045 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
};

const luminance = (hex: string): number => {
    const [red, green, blue] = [1, 3, 5].map((start) => channel(Number.parseInt(hex.slice(start, start + 2), 16)));

    return 0.2126 * red! + 0.7152 * green! + 0.0722 * blue!;
};

/** WCAG 2.x contrast ratio of two `#rrggbb` colours. */
const contrast = (a: string, b: string): number => {
    const [lighter, darker] = [luminance(a), luminance(b)].toSorted((x, y) => y - x);

    return (lighter! + 0.05) / (darker! + 0.05);
};

/** Every text colour and the ground it is read on. */
const PAIRS = [
    ["ink", "page"],
    ["quiet", "page"],
    ["onBand", "band"],
    ["onAction", "action"],
    ["ink", "code"],
] as const;

describe.each(["light", "dark"] as const)("the %s colours", (scheme) => {
    it.each(PAIRS)("%s on %s has at least 4.5:1", (text, ground) => {
        expect(contrast(palette[scheme][text], palette[scheme][ground])).toBeGreaterThanOrEqual(4.5);
    });

    it("keeps the footer line and the page apart", () => {
        expect(palette[scheme].line).not.toBe(palette[scheme].page);
    });
});

describe("the dark block", () => {
    it("recolours every class the templates use, with !important, for Apple Mail, Gmail and the Outlook apps", () => {
        const text = [classes.action, classes.brand, classes.code, classes.ink, classes.quiet];
        const ground = [classes.action, classes.band, classes.code, classes.line, classes.page];

        for (const className of Object.values(classes)) {
            expect(darkModeCss, className).toMatch(new RegExp(String.raw`@media[^@]*\.${className}[,{]`, "u"));
        }

        for (const className of text) {
            expect(darkModeCss, className).toMatch(new RegExp(String.raw`\[data-ogsc\] \.${className}\{[^}]*color:#[0-9a-f]{6}!important`, "u"));
        }

        for (const className of ground) {
            expect(darkModeCss, className).toMatch(new RegExp(String.raw`\[data-ogsb\] \.${className}[,{]`, "u"));
        }

        expect(darkModeCss).toContain("@media (prefers-color-scheme:dark){");
        expect(darkModeCss).toContain("color-scheme:light dark");
        // A rule without !important would lose to the inline style it is meant to replace.
        expect(darkModeCss.match(/#[0-9a-f]{6}(?!!important)/gu)).toBeNull();
    });

    it("paints the page's own cell, which has no class", () => {
        expect(darkModeCss).toContain(`.${classes.page},.${classes.page}>table>tbody>tr>td{background-color:${palette.dark.page}!important}`);
    });

    it("uses only the dark colours of the palette", () => {
        const used = new Set(darkModeCss.match(/#[0-9a-f]{6}/gu));

        expect([...used].toSorted((a, b) => a.localeCompare(b))).toEqual(
            [...new Set(Object.values(palette.dark))].toSorted((a, b) => a.localeCompare(b)).filter((hex) => used.has(hex)),
        );
        expect(used.size).toBeGreaterThan(0);
    });
});

describe("the inline colours, which a client that drops the block shows", () => {
    it("are the light colours of the palette and nothing else", () => {
        const allowed = new Set<string>(Object.values(palette.light));
        const found = JSON.stringify(styles).match(/#[0-9a-f]{6}/gu) ?? [];

        expect(found.filter((hex) => !allowed.has(hex))).toEqual([]);
    });

    it("are not hard-coded in a template", () => {
        const files = [
            ...readdirSync(import.meta.dirname).filter((file) => file.endsWith(".tsx")),
            ...readdirSync(join(import.meta.dirname, "components"))
                .filter((file) => file.endsWith(".tsx"))
                .map((file) => join("components", file)),
        ];

        for (const file of files) {
            expect(readFileSync(join(import.meta.dirname, file), "utf8").match(/#[\da-f]{6}/giu) ?? [], file).toEqual([]);
        }
    });
});
