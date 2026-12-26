/**
 * The application menu. Without one Electron installs its default, whose items (Reload, Toggle Developer Tools, a
 * "Help" pointing at electronjs.org) are wrong for a packaged app.
 */
import type { MenuItemConstructorOptions } from "electron";

/** What a menu item asks the page to do. The site maps each to its own route or dialog. */
export const MENU_COMMANDS = ["new-chat", "settings"] as const;

export type MenuCommand = (typeof MENU_COMMANDS)[number];

export interface AppMenuOptions {
    appName: string;
    /** Reload and the developer tools are for a dev run only: in a release they would reload away a streaming reply. */
    isPackaged: boolean;
    /** Whether `neore://` links open this app, and what changes it. Only an AppImage has the choice: elsewhere an installer made it. */
    links?: { isEnabled: boolean; isOurs: boolean; toggle: () => void };
    /** Shows or hides the browser panel. Omitted while it is switched off, and then not in the menu. */
    onBrowserPanel?: () => void;
    onCommand: (command: MenuCommand) => void;
    /** Omitted, the Help menu is left out. */
    onOpenDocumentation?: () => void;
    platform: NodeJS.Platform;
}

const separator: MenuItemConstructorOptions = { type: "separator" };

export const buildAppMenuTemplate = ({ appName, isPackaged, links, onBrowserPanel, onCommand, onOpenDocumentation, platform }: AppMenuOptions): MenuItemConstructorOptions[] => {
    const isMac = platform === "darwin";
    const settings: MenuItemConstructorOptions = { accelerator: "CmdOrCtrl+,", click: () => onCommand("settings"), label: "Settings…" };
    const template: MenuItemConstructorOptions[] = [];

    if (isMac) {
        template.push({
            label: appName,
            submenu: [
                { role: "about" },
                separator,
                settings,
                separator,
                { role: "services" },
                separator,
                { role: "hide" },
                { role: "hideOthers" },
                { role: "unhide" },
                separator,
                { role: "quit" },
            ],
        });
    }

    template.push(
        {
            label: "File",
            submenu: [
                // The site binds ⌘N / Ctrl+N itself (a shortcut the user can change), so the menu only shows it: the keystroke
                // still reaches the page on Windows and Linux. The option does nothing on macOS, where the page gets a key
                // equivalent first and the menu only what it leaves unhandled.
                { accelerator: "CmdOrCtrl+N", click: () => onCommand("new-chat"), label: "New Chat", registerAccelerator: false },
                separator,
                // Elsewhere there is no app menu, so Settings and Quit live here.
                ...isMac
                    ? [{ role: "close" } as const]
                    : [
                          settings,
                          ...links === undefined
                              ? []
                              : [{ checked: links.isOurs, click: links.toggle, enabled: links.isEnabled, label: "Open Sign-in Links in This App", type: "checkbox" } as const],
                          separator,
                          { role: "close" } as const,
                          { role: "quit" } as const,
                      ],
            ],
        },
        {
            label: "Edit",
            submenu: [
                { role: "undo" },
                { role: "redo" },
                separator,
                { role: "cut" },
                { role: "copy" },
                { role: "paste" },
                { role: "pasteAndMatchStyle" },
                { role: "delete" },
                separator,
                { role: "selectAll" },
            ],
        },
        {
            label: "View",
            submenu: [
                ...isPackaged ? [] : [{ role: "reload" } as const, { role: "forceReload" } as const, { role: "toggleDevTools" } as const, separator],
                { role: "resetZoom" },
                { role: "zoomIn" },
                { role: "zoomOut" },
                separator,
                ...onBrowserPanel === undefined
                    ? []
                    : [{ accelerator: "CmdOrCtrl+Shift+B", click: () => onBrowserPanel(), label: "Browser Panel" }, separator],
                { role: "togglefullscreen" },
            ],
        },
        {
            // `role: "window"` lets macOS list the open windows in it.
            role: "window",
            // `zoom` and `front` are macOS roles; elsewhere Close lives in File only, so Ctrl+W is claimed once.
            submenu: [{ role: "minimize" }, ...isMac ? [{ role: "zoom" } as const, separator, { role: "front" } as const] : []],
        },
    );

    if (onOpenDocumentation !== undefined) {
        template.push({ role: "help", submenu: [{ click: () => onOpenDocumentation(), label: `${appName} Documentation` }] });
    }

    return template;
};
