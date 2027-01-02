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
    notesDiscard: "neore:browser:notes-discard",
    notesHandOver: "neore:browser:notes-hand-over",
    openExternally: "neore:browser:open-externally",
    /** Turns pointing at the page on, or off. */
    point: "neore:browser:point",
    resize: "neore:browser:resize",
    revokeAccess: "neore:browser:revoke-access",
    view: "neore:browser:view",
} as const;

export const BROWSER_EVENT = {
    changed: "neore:browser:changed",
    /** Take the keyboard off whatever has it in the controls. */
    dropKeyboard: "neore:browser:drop-keyboard",
    /** Open the find bar with the keyboard in it. */
    find: "neore:browser:find-bar",
    /** Put the keyboard in the address field. */
    focusAddress: "neore:browser:focus-address",
} as const;

/**
 * The picker page (`window/picker.ts`), our view over a page that is pointed at, and nobody else. Its own names: the controls are refused
 * here, and the picker on `BROWSER_CHANNEL`.
 */
export const PICKER_CHANNEL = {
    cancel: "neore:picker:cancel",
    done: "neore:picker:done",
    handOver: "neore:picker:hand-over",
    hover: "neore:picker:hover",
    pick: "neore:picker:pick",
    remove: "neore:picker:remove",
    save: "neore:picker:save",
    state: "neore:picker:state",
    wheel: "neore:picker:wheel",
} as const;

export const PICKER_EVENT = {
    changed: "neore:picker:changed",
    outline: "neore:picker:outline",
} as const;

export const GO_ACTIONS = ["back", "forward", "reload", "stop"] as const;

export type GoAction = (typeof GO_ACTIONS)[number];
