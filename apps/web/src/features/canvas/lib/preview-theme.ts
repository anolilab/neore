/**
 * The app's colours for a preview page. The frame is sandboxed and cannot read the app's styles, so the app hands it plain values:
 * CSS variables named `--neore-*` on the root element, kept current while the page is open. A page takes them only if it uses them:
 * nothing else about it changes, so a page written with its own colours looks as it did.
 */

import type { PREVIEW_MESSAGE_SOURCE } from "./preview-srcdoc";

export interface PreviewTheme {
    /** Colour values by variable name, without the leading dashes (`background`). */
    colors: Readonly<Record<string, string>>;
    scheme: "dark" | "light";
}

export interface PreviewThemeMessage {
    css: string;
    source: typeof PREVIEW_MESSAGE_SOURCE;
    type: "theme";
}

/** The app variables a page gets, each as `--neore-<name>`. The agent is told these names (`create-document.ts`). */
export const PREVIEW_THEME_VARIABLES = [
    "background",
    "foreground",
    "card",
    "card-foreground",
    "muted",
    "muted-foreground",
    "border",
    "primary",
    "primary-foreground",
    "destructive",
    "radius",
    "chart-1",
    "chart-2",
    "chart-3",
    "chart-4",
    "chart-5",
] as const;

/** A colour or a length as CSS writes one. Anything else, such as a value that would close the rule, is left out. */
const SAFE_VALUE = /^[\w#%().,/+\s-]{1,200}$/u;

/** The theme as the one rule the frame holds. `color-scheme` is a variable too, not set: a page that does not know the theme must not turn dark. */
export const previewThemeCss = ({ colors, scheme }: PreviewTheme): string => {
    const declarations = PREVIEW_THEME_VARIABLES.flatMap((name) => {
        const value = colors[name]?.trim();

        return value !== undefined && SAFE_VALUE.test(value) ? [`--neore-${name}:${value}`] : [];
    });

    return `:root{${[`--neore-color-scheme:${scheme}`, ...declarations].join(";")}}`;
};

const SCHEME_CLASS = "dark";

/** The app's theme as it is on screen now: the active palette, accent and custom colours included. */
export const readPreviewTheme = (root: HTMLElement = document.documentElement): PreviewTheme => {
    const style = getComputedStyle(root);

    return {
        colors: Object.fromEntries(PREVIEW_THEME_VARIABLES.map((name) => [name, style.getPropertyValue(`--${name}`)])),
        scheme: root.classList.contains(SCHEME_CLASS) ? "dark" : "light",
    };
};

/** Calls `onChange` when the app's look changes: the theme class, an accent, a custom palette are all attributes of the root element. */
export const onPreviewThemeChange = (onChange: () => void, root: HTMLElement = document.documentElement): (() => void) => {
    const observer = new MutationObserver(onChange);

    observer.observe(root, { attributes: true });

    return () => observer.disconnect();
};
