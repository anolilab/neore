import type { DesktopPlatform } from "@/features/download/lib/detect-platform";

import { editorChordIdentity, shortcutIdentity } from "./shortcut-identity";

/**
 * Why a recorded chord may never reach the page:
 * - `system`: the operating system takes it first.
 * - `browser`: the browser takes it for its own tabs and windows.
 * - `app-menu`: the desktop shell's application menu registers it (Windows and Linux).
 */
export type ReservedChordReason = "app-menu" | "browser" | "system";

export interface ReservedChordEnvironment {
    /** The Electron shell around the site: it has its own menu, so a browser's tab chords are not reserved there, its menu's are. */
    inDesktopShell: boolean;
    platform: DesktopPlatform;
}

/*
 * Only chords a document or the browser's own source says are taken ahead of a page are listed; every group names it.
 * The recorder stores Control and Command alike as `ctrl` (`eventToShortcut`), so a Mac's Command chord is written with `ctrl`.
 * Not covered, because no source was available: Firefox and Safari, and Linux desktop environments (their shortcuts differ by setup).
 */

/**
 * Browser tab and window chords on Windows and Linux. Chromium keeps these commands for the browser and never sends them to the page
 * (`kReservedCommandIds` in `IsReservedCommand`: close tab, close window, new tab, new window, incognito window, restore tab, next and
 * previous tab, cycle tabs): https://chromium.googlesource.com/chromium/src/+/refs/heads/main/chrome/browser/ui/accelerator_table.cc
 * The chords come from the same file's accelerator table (Ctrl+W, Ctrl+F4, Ctrl+Shift+W, Ctrl+T, Ctrl+N, Ctrl+Shift+N, Ctrl+Shift+T,
 * Ctrl+Tab, Ctrl+Shift+Tab, Ctrl+PageDown, Ctrl+PageUp) and Chrome's shortcut list, which covers "Windows & Linux":
 * https://support.google.com/chrome/answer/157179
 * `Alt+F4` is not here: on Linux the window manager decides, and Windows takes it as a system chord below.
 */
const BROWSER_CHORDS_WINDOWS_LINUX = [
    "ctrl+w",
    "ctrl+f4",
    "ctrl+shift+w",
    "ctrl+t",
    "ctrl+shift+t",
    "ctrl+n",
    "ctrl+shift+n",
    "ctrl+tab",
    "ctrl+shift+tab",
    "ctrl+pagedown",
    "ctrl+pageup",
];

/**
 * The same reserved commands on a Mac, where Command is the accelerator and the recorder writes it as `ctrl`: Command+W, Shift+W, T,
 * Shift+T, N, Shift+N, Option+Right and Left arrow (next and previous tab). Reserved commands: the Chromium file above. Chords:
 * https://support.google.com/chrome/answer/157179 (Mac section). Quit (Command+Q) is a system chord below.
 */
const BROWSER_CHORDS_MAC = ["ctrl+w", "ctrl+shift+w", "ctrl+t", "ctrl+shift+t", "ctrl+n", "ctrl+shift+n", "ctrl+alt+arrowright", "ctrl+alt+arrowleft"];

/**
 * System shortcuts on a Mac: Command-Q (quit the app), Command-Tab (switch app), Command-Space (Spotlight), Option-Command-Esc (force quit):
 * https://support.apple.com/en-us/102650
 * That a page cannot capture the app switcher: https://wicg.github.io/keyboard-lock/ ("not normally made available to the browser (for
 * example, Cmd/Alt-Tab)"). Command-H and Command-M are left out: nothing found says a page misses them.
 */
const SYSTEM_CHORDS_MAC = ["ctrl+q", "ctrl+tab", "ctrl+space", "ctrl+alt+escape"];

/**
 * System shortcuts on Windows: Alt+F4 (close the active window), Alt+Tab (switch windows), Ctrl+Alt+Delete (the security screen), Ctrl+Esc
 * (the Start menu): https://support.microsoft.com/en-us/windows/keyboard-shortcuts-in-windows-dcc61a57-8ff0-cffe-9796-cb9706c75eec
 * The secure attention sequence cannot be overridden by an application: https://wicg.github.io/keyboard-lock/
 * The Windows logo key is not listed: the recorder cannot tell it from Control.
 */
const SYSTEM_CHORDS_WINDOWS = ["alt+f4", "alt+tab", "ctrl+alt+delete", "ctrl+escape"];

/*
 * The desktop shell: the browser's chords above are left out (it has its own menu), the system's remain, and the shell's menu adds its own.
 * `apps/desktop/src/app-menu.ts` builds that menu from Electron roles, and a role takes the accelerator Electron gives it.
 * Registered accelerators are the ones the menu takes before the page: `registerAccelerator` "registers the accelerator with the system"
 * (https://www.electronjs.org/docs/latest/api/menu-item), and the menu file says New Chat is displayed only, so that "the keystroke still
 * reaches the page on Windows and Linux". On a Mac the page is offered a key equivalent first (the comment there), so the shell's Mac
 * list is the system's alone.
 * Not listed: Settings (`CmdOrCtrl+,`; a comma is no key `isValidShortcut` accepts), Zoom In and Zoom Out (`Ctrl++` and `Ctrl+-` cannot be
 * stored either), Delete (no accelerator), Quit on Windows (none), and the dev-only View items (they are left out of a packaged build).
 */

/**
 * The accelerators Electron gives the roles that `app-menu.ts` puts in the Windows and Linux menu, from Electron's role table
 * (`kRoles`, tag v45.7.0): https://github.com/electron/electron/blob/v45.7.0/shell/browser/api/electron_api_menu_roles.cc
 * Close `CommandOrControl+W`, Minimize `CommandOrControl+M`, Actual Size `CommandOrControl+0`, Toggle Full Screen `F11`, Undo
 * `CommandOrControl+Z`, Cut `X`, Copy `C`, Paste `V`, Paste and Match Style `Shift+CommandOrControl+V`, Select All `CommandOrControl+A`.
 */
const APP_MENU_CHORDS_WINDOWS_LINUX = ["ctrl+w", "ctrl+m", "ctrl+0", "f11", "ctrl+z", "ctrl+x", "ctrl+c", "ctrl+v", "ctrl+shift+v", "ctrl+a"];

/** Redo is `Control+Y` on Windows and `Shift+CommandOrControl+Z` elsewhere (the same table); Quit has `CommandOrControl+Q` everywhere but Windows. */
const APP_MENU_CHORDS_WINDOWS = [...APP_MENU_CHORDS_WINDOWS_LINUX, "ctrl+y"];
const APP_MENU_CHORDS_LINUX = [...APP_MENU_CHORDS_WINDOWS_LINUX, "ctrl+shift+z", "ctrl+q"];

const identitySet = (chords: ReadonlyArray<string>, isMac: boolean): ReadonlySet<string> =>
    new Set(chords.map((chord) => (isMac ? editorChordIdentity(chord) : shortcutIdentity(chord))));

const MAC = { browser: identitySet(BROWSER_CHORDS_MAC, true), system: identitySet(SYSTEM_CHORDS_MAC, true) };
const WINDOWS = {
    appMenu: identitySet(APP_MENU_CHORDS_WINDOWS, false),
    browser: identitySet(BROWSER_CHORDS_WINDOWS_LINUX, false),
    system: identitySet(SYSTEM_CHORDS_WINDOWS, false),
};
const LINUX = { appMenu: identitySet(APP_MENU_CHORDS_LINUX, false), browser: WINDOWS.browser, system: new Set<string>() };

/** A chord with `option` spelled `alt`, so a hand-edited or imported spelling compares equal. */
const identityOf = (chord: string, isMac: boolean): string => {
    const spelled = chord
        .trim()
        .toLowerCase()
        .replaceAll(/\boption\b/gu, "alt");

    // On a Mac, Command and Control are one key to the editor and the recorder. Elsewhere `meta` is the Windows or Super key, not Control.
    return isMac ? editorChordIdentity(spelled) : shortcutIdentity(spelled.replaceAll(/\bcommand\b/gu, "meta"));
};

/**
 * Why `chord` (the recorder's format, e.g. `ctrl+shift+n`) may be taken before the page sees it, or `undefined`. A hint only: saving the
 * binding stays allowed, so a chord that is not listed is not promised to work.
 */
export const reservedChordReason = (chord: string, { inDesktopShell, platform }: ReservedChordEnvironment): ReservedChordReason | undefined => {
    if (!chord.trim()) {
        return undefined;
    }

    const identity = identityOf(chord, platform === "macos");

    if (platform === "macos") {
        if (MAC.system.has(identity)) {
            return "system";
        }

        return !inDesktopShell && MAC.browser.has(identity) ? "browser" : undefined;
    }

    if (platform !== "windows" && platform !== "linux") {
        return undefined;
    }

    const table = platform === "windows" ? WINDOWS : LINUX;

    if (table.system.has(identity)) {
        return "system";
    }

    if (inDesktopShell) {
        return table.appMenu.has(identity) ? "app-menu" : undefined;
    }

    return table.browser.has(identity) ? "browser" : undefined;
};
