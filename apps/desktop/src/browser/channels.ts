/**
 * The panel's own controls page (`window/`) and nobody else: `index.ts` refuses every other sender. The site has no channel to the
 * browser at all, and a page in a tab has no preload, so neither can reach these.
 */
export const BROWSER_CHANNEL = {
    activateTab: "neore:browser:activate-tab",
    answer: "neore:browser:answer",
    closePanel: "neore:browser:close-panel",
    closeTab: "neore:browser:close-tab",
    distrust: "neore:browser:distrust",
    find: "neore:browser:find",
    go: "neore:browser:go",
    height: "neore:browser:height",
    hold: "neore:browser:hold",
    navigate: "neore:browser:navigate",
    newTab: "neore:browser:new-tab",
    openExternally: "neore:browser:open-externally",
    resize: "neore:browser:resize",
    revokeAccess: "neore:browser:revoke-access",
    view: "neore:browser:view",
} as const;

export const BROWSER_EVENT = {
    changed: "neore:browser:changed",
    /** Open the find bar with the keyboard in it. */
    find: "neore:browser:find-bar",
    /** Put the keyboard in the address field. */
    focusAddress: "neore:browser:focus-address",
} as const;

export const GO_ACTIONS = ["back", "forward", "reload", "stop"] as const;

export type GoAction = (typeof GO_ACTIONS)[number];
