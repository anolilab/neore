import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { CODE_THEME_NAMES, resolveCodeTheme } from "@neore/ui/utils/code-highlight-themes";
import { readableOnDiff } from "@neore/ui/utils/diff-highlight";
import { describe, expect, it } from "vitest";

import { contrastRatio } from "./color-contrast";
import { effectiveContrast, isContrastId } from "./display-preferences";

/** LF-normalised. The path is a variable on purpose: Vite rewrites a literal `new URL("….css", import.meta.url)` into an asset import. */
const readRelative = (path: string): string => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8").replaceAll("\r\n", "\n");

const CSS = readRelative("../contrast-presets.css");

const AAA_TEXT = 7;
const NON_TEXT = 4.5;

/** Declarations of the rule that starts with `selector`. */
const tokens = (selector: string): Record<string, string> => {
    const start = CSS.indexOf(`${selector} {`);
    const body = CSS.slice(start, CSS.indexOf("}", start));

    const declarations = body
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.startsWith("--"))
        .map((line) => line.slice(0, -1).split(": ") as [string, string]);

    return Object.fromEntries(declarations);
};

const TEXT_PAIRS = [
    ["--foreground", "--background"],
    ["--card-foreground", "--card"],
    ["--popover-foreground", "--popover"],
    ["--muted-foreground", "--background"],
    ["--muted-foreground", "--muted"],
    ["--secondary-foreground", "--secondary"],
    ["--accent-foreground", "--accent"],
    ["--destructive", "--background"],
    ["--destructive-foreground", "--destructive"],
    ["--info-foreground", "--background"],
    ["--info-foreground", "--muted"],
    ["--success-foreground", "--background"],
    ["--success-foreground", "--muted"],
    ["--warning-foreground", "--background"],
    ["--warning-foreground", "--muted"],
    ["--sidebar-foreground", "--sidebar"],
    ["--sidebar-accent-foreground", "--sidebar-accent"],
] as const;

const NON_TEXT_PAIRS = [
    ["--border", "--background"],
    ["--input", "--background"],
    ["--ring", "--background"],
    ["--sidebar-border", "--sidebar"],
    ["--sidebar-ring", "--sidebar"],
] as const;

describe.each([
    ["light", ':root[data-contrast="high"]'],
    ["dark", ':root.dark[data-contrast="high"]'],
])("high contrast tokens (%s)", (_mode, selector) => {
    const values = tokens(selector);

    it.each(TEXT_PAIRS)("%s on %s reaches 7:1", (foreground, background) => {
        expect(contrastRatio(values[foreground]!, values[background]!)).toBeGreaterThanOrEqual(AAA_TEXT);
    });

    it.each(NON_TEXT_PAIRS)("%s against %s reaches 4.5:1", (foreground, background) => {
        expect(contrastRatio(values[foreground]!, values[background]!)).toBeGreaterThanOrEqual(NON_TEXT);
    });
});

/** `alpha` of `top` over `bottom`. */
const mix = (top: string, alpha: number, bottom: string): string =>
    `#${[1, 3, 5]
        .map((at) => {
            const [over, under] = [top, bottom].map((hex) => Number.parseInt(hex.slice(at, at + 2), 16)) as [number, number];

            return Math.round(over * alpha + under * (1 - alpha))
                .toString(16)
                .padStart(2, "0");
        })
        .join("")}`;

describe("code on a selected line of a diff, in high contrast", () => {
    it.each(CODE_THEME_NAMES)("keeps every colour of %s at 4.5:1", (name) => {
        const { foreground, tokens: colours, type } = resolveCodeTheme(name, "dark");
        const values = tokens(type === "dark" ? ':root.dark[data-contrast="high"]' : ':root[data-contrast="high"]');
        // What `--surface-flat` stands for in `global.css` where high contrast does not set it.
        const card = values["--surface-flat"] ?? values[type === "dark" ? "--surface-row-active" : "--surface-panel"]!;
        const rows = [card, mix("#00bc7d", 0.1, card), mix(values["--destructive"]!, 0.1, card)]; // emerald-500, and red as high contrast sets it
        // The accent nobody chose: high contrast leaves it as the theme has it.
        const selected = rows.map((row) => mix(type === "dark" ? "#f4f4f2" : "#0e0f11", 0.1, row));

        for (const colour of [foreground, ...Object.values(colours)]) {
            expect(Math.min(...selected.map((row) => contrastRatio(readableOnDiff(colour, type), row)))).toBeGreaterThanOrEqual(4.5);
        }
    });
});

describe("code on the changed words of a diff line", () => {
    // Solid colours, so what is under them (a selected line, a panel, high contrast) does not matter.
    const css = readRelative("../../../../../../packages/ui/src/global.css");
    const valuesOf = (kind: string): string[] => [...css.matchAll(new RegExp(`--diff-word-${kind}: (#[0-9a-f]{6});`, "gu"))].map(([, value]) => value!);
    const [addLight, addDark] = valuesOf("add");
    const [removeLight, removeDark] = valuesOf("remove");
    const light = [addLight!, removeLight!];
    const dark = [addDark!, removeDark!];

    it.each(CODE_THEME_NAMES)("keeps every colour of %s at 4.5:1", (name) => {
        const { foreground, tokens: colours, type } = resolveCodeTheme(name, "dark");
        const words = type === "dark" ? dark : light;

        for (const colour of [foreground, ...Object.values(colours)]) {
            expect(Math.min(...words.map((word) => contrastRatio(readableOnDiff(colour, type), word)))).toBeGreaterThanOrEqual(4.5);
        }
    });

    it("keeps the text of a line without colours at 7:1 in high contrast", () => {
        for (const [selector, words] of [
            [':root[data-contrast="high"]', light],
            [':root.dark[data-contrast="high"]', dark],
        ] as const) {
            expect(Math.min(...words.map((word) => contrastRatio(tokens(selector)["--foreground"]!, word)))).toBeGreaterThanOrEqual(AAA_TEXT);
        }
    });
});

describe.each(["blue", "violet", "green", "orange", "rose", "teal"])("high contrast primary button (%s)", (accent) => {
    it("reaches 7:1 in light mode", () => {
        const values = tokens(`:root[data-contrast="high"][data-accent="${accent}"]`);

        expect(contrastRatio(values["--primary-foreground"]!, values["--primary"]!)).toBeGreaterThanOrEqual(AAA_TEXT);
    });

    it("reaches 7:1 in dark mode", () => {
        const values = tokens(`:root.dark[data-contrast="high"][data-accent="${accent}"]`);

        expect(contrastRatio(values["--primary-foreground"]!, values["--primary"]!)).toBeGreaterThanOrEqual(AAA_TEXT);
    });
});

describe("high contrast primary button (system)", () => {
    // native-appearance.test.ts checks the 7:1 shades it computes for every OS accent.
    it.each([
        ["light", ':root[data-contrast="high"][data-accent="system"]', "--system-accent-contrast-light"],
        ["dark", ':root.dark[data-contrast="high"][data-accent="system"]', "--system-accent-contrast-dark"],
    ])("uses the %s high-contrast shades of the OS accent", (_mode, selector, property) => {
        expect(tokens(selector)).toStrictEqual({
            "--primary": `var(${property})`,
            "--primary-foreground": `var(${property}-foreground)`,
            "--primary-hover": `var(${property}-hover)`,
            "--primary-text": `var(${property}-text)`,
        });
    });
});

describe("documentation sidebar", () => {
    it("is restyled in both themes, against its own !important colours", () => {
        expect(CSS).toContain(':root[data-contrast="high"] #nd-sidebar {');
        expect(CSS).toContain(':root.dark[data-contrast="high"] #nd-sidebar {');
    });
});

describe.each([
    ["light", ':root[data-contrast="high"] #nd-docs-layout'],
    ["dark", ':root.dark[data-contrast="high"] #nd-docs-layout'],
])("high contrast documentation layout (%s)", (_mode, selector) => {
    const values = tokens(selector);

    it.each([
        ["--color-fd-foreground", "--color-fd-background"],
        ["--color-fd-muted-foreground", "--color-fd-background"],
        ["--color-fd-primary-foreground", "--color-fd-primary"],
    ])("%s on %s reaches 7:1", (foreground, background) => {
        expect(contrastRatio(values[foreground]!, values[background]!)).toBeGreaterThanOrEqual(AAA_TEXT);
    });
});

describe("pure black dark mode", () => {
    const css = readRelative("../dark-style-presets.css");
    const surfaces = [
        ...css.matchAll(/^ {4}(--(?:background|card|popover|secondary|muted|accent|sidebar|sidebar-accent|surface-[a-z-]+)): (#[0-9a-f]{6});$/gmu),
    ];

    it("is black where the page shows through", () => {
        const values = new Map(surfaces.map(([, name, value]) => [name, value]));

        for (const name of ["--background", "--sidebar", "--surface-main", "--surface-panel", "--surface-rail"]) {
            expect(values.get(name), name).toBe("#000000");
        }
    });

    it("keeps the dark theme's text and secondary text readable on every surface", () => {
        // `--brand-frost` and `--brand-steel` of packages/ui/src/global.css.
        for (const [, name, value] of surfaces) {
            expect(contrastRatio("#f2f2f2", value!), name).toBeGreaterThanOrEqual(AAA_TEXT);
            expect(contrastRatio("#c2c2c2", value!), name).toBeGreaterThanOrEqual(NON_TEXT);
        }
    });
});

describe("contrast setting", () => {
    it("follows the system unless the user chose", () => {
        expect(effectiveContrast("system", true)).toBe("high");
        expect(effectiveContrast("system", false)).toBeUndefined();
        expect(effectiveContrast("standard", true)).toBeUndefined();
        expect(effectiveContrast("high", false)).toBe("high");
    });

    it("only accepts the known ids", () => {
        expect(isContrastId("high")).toBe(true);
        expect(isContrastId("low")).toBe(false);
        expect(isContrastId(undefined)).toBe(false);
    });
});

describe("dimmed theme colours", () => {
    it("are restored to the full token", () => {
        expect(CSS).toContain(String.raw`.text-muted-foreground\/50`);
        expect(CSS).toContain(String.raw`.border-border\/40`);
        expect(CSS).toContain(':not([class*="hover:text-"])');
        expect(CSS).toContain(':not([class*="hover:border-"])');
    });
});

describe("forced colours", () => {
    it("restores a visible keyboard focus where box-shadow rings are dropped", () => {
        expect(CSS).toContain("@media (forced-colors: active)");
        expect(CSS).toContain("outline: 2px solid Highlight");
    });

    it("restores the code editor's focus ring, which its own rule hides", () => {
        expect(CSS).toContain(".cm-editor.cm-focused:focus-within");
    });
});
