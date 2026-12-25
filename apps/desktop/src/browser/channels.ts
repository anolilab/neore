/**
 * The panel's own controls page (`window/`) and nobody else: `index.ts` refuses every other sender. The site has no channel to the
 * browser at all, and a page in a tab has no preload, so neither can reach these.
 */
export const BROWSER_CHANNEL = {
    activateTab: "neore:browser:activate-tab",
    closePanel: "neore:browser:close-panel",
    closeTab: "neore:browser:close-tab",
    go: "neore:browser:go",
    navigate: "neore:browser:navigate",
    newTab: "neore:browser:new-tab",
    openExternally: "neore:browser:open-externally",
    resize: "neore:browser:resize",
    view: "neore:browser:view",
} as const;

export const BROWSER_EVENT = {
    changed: "neore:browser:changed",
    /** Put the keyboard in the address field. */
    focusAddress: "neore:browser:focus-address",
} as const;

export const GO_ACTIONS = ["back", "forward", "reload", "stop"] as const;

export type GoAction = (typeof GO_ACTIONS)[number];
