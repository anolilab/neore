import type { CSSProperties } from "react";

/**
 * The chat shell's sidebar setup. The `(chat)` route mounts it for a signed-in user, and the
 * loading skeleton mounts it before auth resolves, so the placeholder's sidebar widths and insets
 * come from the same values as the real layout.
 */
export const chatDefaultOpen = ["left"];

export const chatSidebarNames = ["left", "right"];

export const chatSidebarStyle = {
    "--header-height": "calc(var(--spacing) * 10)",
    /** The window-wide top bar of the chat shell (`ShellTopBar`); the sidebars start below it. */
    "--shell-bar-height": "calc(var(--spacing) * 11)",

    /**
     * Where the bar's bottom edge is in the window, for the fixed sidebars that start under it: the bar's height plus the page inset an
     * older desktop client adds (`--shell-legacy-inset` in `native-shell.css`; 0 everywhere else, so the fallback is the real value).
     */
    "--shell-top": "calc(var(--shell-legacy-inset, 0px) + var(--shell-bar-height))",
    /** The room between the window edge, the rail, the thread list and the chat panel: one gap everywhere they meet. */
    "--shell-gap": "calc(var(--spacing) * 2)",
    /** The corners of the chat panel, which the rail shares on its outer edge. */
    "--shell-panel-radius": "0.875rem",
    "--sidebar-width": "calc(var(--spacing) * 66)",
} as CSSProperties;

/**
 * The panel the chat sits in, on the page surface under the window's bar: a hairline edge, rounded corners, no shadow, and one gap
 * (`--shell-gap`) to the window edge and to the rail or thread list beside it. `SidebarInset` carries its own inset-variant look, so
 * these name the same variant chain to take its place; `!` beats its `surface-edge` utility. In dark mode the panel is one
 * background step above the page (`surface-panel`), as a shadow barely shows there.
 */
export const shellPanelClass =
    "bg-surface-main overflow-hidden md:peer-data-[variant=inset]:m-(--shell-gap) md:peer-data-[variant=inset]:mt-0 md:peer-data-[variant=inset]:ml-(--shell-gap) md:peer-data-[variant=inset]:rounded-(--shell-panel-radius) md:peer-data-[variant=inset]:border md:peer-data-[variant=inset]:border-border md:peer-data-[variant=inset]:shadow-none! md:peer-data-[variant=inset]:peer-data-[state=collapsed]:ml-(--shell-gap) dark:md:peer-data-[variant=inset]:bg-surface-panel!";
