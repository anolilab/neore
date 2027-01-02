/** IPC channel names shared by the main process and the preloads. */
export const CHANNEL = {
    /** Asked what each coding agent last said is used of its account's plan (`acp/quota.ts`). */
    agentQuotas: "neore:agent-quotas",
    /** Asked how many resets the plans of this computer's Codex agents have left (`acp/codex-resets.ts`). */
    agentResets: "neore:agent-resets",
    /** Asked what Claude Code and Codex used on this computer in the five-hour window that goes on now (`agent-usage/window.ts`). */
    agentUsageWindow: "neore:agent-usage-window",
    closeQuickComposer: "neore:close-quick-composer",
    compose: "neore:compose",
    /** Downloads a chat file and puts it on the clipboard as a file; the site passes its URL and name (`copy-file.ts`). */
    copyFile: "neore:copy-file",
    draft: "neore:draft",
    /** Files dropped on the dock icon are waiting: the page then calls `takePendingFiles`. */
    files: "neore:files",
    /** Asked for the system accent colour: `#rrggbb`, or `null` where the desktop has none. */
    getSystemAccentColor: "neore:get-system-accent-color",
    /** Asked which targets (file manager, installed editors) can open a folder of the given computer; ids and labels only. */
    listOpenTargets: "neore:list-open-targets",
    /** An application-menu item for the page (`app-menu.ts#MENU_COMMANDS`), sent to the focused site window. */
    menuCommand: "neore:menu-command",
    /** The page subscribed to `menuCommand` (`onMenuCommand`); until then menu commands for its window are held. */
    menuCommandsReady: "neore:menu-commands-ready",
    /** The page's last `onMenuCommand` subscriber unsubscribed: its window's commands are held again. */
    menuCommandsUnready: "neore:menu-commands-unready",
    /** A clicked notification named an in-app path: the page then calls `takePendingNavigate`. */
    navigate: "neore:navigate",
    notify: "neore:notify",
    /** Opens a host thread's folder in the file manager or an editor; the site passes ids, the shell finds the path and the program. */
    openFolder: "neore:open-folder",
    /** Opens one page in its own window; the site passes the page id, the shell builds the URL. */
    openPageWindow: "neore:open-page-window",
    /** Opens a page that another computer of the person's shares, in a window here (`acp/preview/direct`). */
    openSharedPreview: "neore:open-shared-preview",
    /** Opens one thread in its own window; the site passes the thread id, the shell builds the URL. */
    openThreadWindow: "neore:open-thread-window",
    /** Notes on places of a page are waiting (`browser/pointing`): the page then calls `takePageNotes`. */
    pageNotes: "neore:page-notes",
    /** The page subscribed to `pageNotes`: only then does the panel offer pointing at a page. */
    pageNotesReady: "neore:page-notes-ready",
    pageNotesUnready: "neore:page-notes-unready",
    /** Quick Composer only: its own page sends these, nothing else. */
    quickCompose: "neore:quick-compose",
    /** The dock / launcher badge: the site reports how many chats wait for the person. */
    setBadge: "neore:set-badge",
    /** What became of a batch of notes: its id and one fixed word. */
    settlePageNotes: "neore:settle-page-notes",
    signIn: "neore:sign-in",
    startBrowserSignIn: "neore:start-browser-sign-in",
    /** The accent colour changed: the same payload as `getSystemAccentColor`, sent to every site window. */
    systemAccentColor: "neore:system-accent-color",
    takePageNotes: "neore:take-page-notes",
    takePendingCompose: "neore:take-pending-compose",
    takePendingDraft: "neore:take-pending-draft",
    takePendingFiles: "neore:take-pending-files",
    takePendingNavigate: "neore:take-pending-navigate",
    takePendingSignIn: "neore:take-pending-sign-in",
    /** Uses one reset of an agent's plan, after a question of the shell; the site passes the agent's id from `agentResets`. */
    useAgentReset: "neore:use-agent-reset",
    /** The computer woke from sleep: sent with no payload to every site window, which then checks its live connection. */
    wake: "neore:wake",
} as const;

/** Passed to the site preload as `--neore-site-origin=` plus the site origin, so it exposes the bridge only on the site. */
export const SITE_ORIGIN_ARG = "--neore-site-origin=";

/** Passed to the site preload as `--neore-capabilities=a,b`: exactly what this build can do, decided by the main process. */
export const CAPABILITIES_ARG = "--neore-capabilities=";
