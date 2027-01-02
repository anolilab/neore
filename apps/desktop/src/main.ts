/**
 * Electron main process: the main window on the site, the tray, the Quick Composer,
 * system-browser sign-in, deep links, notifications and the updater.
 *
 * Every IPC handler checks its sender's URL. The site's channels accept only
 * the site's origin; the Quick Composer's accept only its own local page.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import type { BrowserWindowConstructorOptions, IpcMainInvokeEvent, WebContents, WebPreferences } from "electron";
import {
    app,
    BrowserWindow,
    clipboard,
    ClipboardItem,
    globalShortcut,
    ipcMain,
    Menu,
    nativeImage,
    nativeTheme,
    net,
    Notification,
    powerMonitor,
    screen,
    session,
    shell,
    systemPreferences,
    Tray,
} from "electron";

import { AgentPrices, PRICES_FILE } from "./acp/agent-prices.js";
import type { CodexResets } from "./acp/codex-resets.js";
import { createAgentResetsHandler, createUseAgentResetHandler } from "./acp/codex-resets.js";
import { CostEstimates, ESTIMATES_FILE } from "./acp/cost-estimate.js";
import { enterRelay, stayAtRelay } from "./acp/preview/direct/routes.js";
import { connectDirect } from "./acp/preview/direct/secure-link.js";
import { createDirectSetting } from "./acp/preview/direct/setting.js";
import { readSharedPage, SharedWindows } from "./acp/preview/direct/shared-windows.js";
import { openViewer } from "./acp/preview/direct/viewer.js";
import { openPreviewWindow } from "./acp/preview/window.js";
import { AgentQuotas, createAgentQuotasHandler, QUOTA_FILE } from "./acp/quota.js";
import type { AgentUsageWindow } from "./agent-usage/window.js";
import { createAgentUsageWindowHandler } from "./agent-usage/window.js";
import { leaveAppImage } from "./app-image.js";
import type { MenuCommand } from "./app-menu.js";
import { buildAppMenuTemplate } from "./app-menu.js";
import {
    accentHex,
    APPEARANCE_FILE,
    PAGE_IS_DARK_SCRIPT,
    pageThemeChangeScript,
    readAppearance,
    SHOW_FALLBACK_MS,
    supportsVibrancy,
    windowBackground,
    writeAppearance,
} from "./appearance.js";
import { askOn, guardRecording, showNative } from "./ask-native.js";
import { createSetBadgeHandler } from "./badge.js";
import type { Browser } from "./browser/index.js";
import { createBrowser } from "./browser/index.js";
import { CAPABILITIES_ARG, CHANNEL, SITE_ORIGIN_ARG } from "./channels.js";
import { buildContextMenuTemplate } from "./context-menu.js";
import { createCopyFileHandler, createFileCopier, markAsDownloaded, supportsFileCopy } from "./copy-file.js";
import { registerDeviceIpc } from "./device/index.js";
import type { DictationActivity } from "./dictation/controller.js";
import { isTyping } from "./dictation/hold.js";
import type { Dictation, DictationProbe } from "./dictation/index.js";
import { createDictation } from "./dictation/index.js";
import type { DictationTray } from "./dictation/tray.js";
import { dictationTray } from "./dictation/tray.js";
import type { DroppedFile } from "./dropped-files.js";
import { queueDroppedFiles, readDroppedFiles } from "./dropped-files.js";
import { surviveGpuCrashes } from "./gpu-crashes.js";
import { guarded } from "./guarded.js";
import type { LinkState } from "./link-handler.js";
import { canChooseLinks, createLinkHandler } from "./link-handler.js";
import { reportLoadFailure } from "./load-failure.js";
import { loginItemMenuState } from "./login-item.js";
import { createMenuDelivery } from "./menu-delivery.js";
import { createShellNotifier } from "./notifier.js";
import type { LocalFolders } from "./open-folder.js";
import { createOpenFolderHandlers, nodeFolderIo } from "./open-folder.js";
import { nodeEnvironment, nodeSpawner, openAddress, openFolderPath } from "./open-targets.js";
import { createQuitGuard, quitOnSignals } from "./quit-guard.js";
import { recoveryPageUrl, shouldRecoverFromLoadFailure, shouldRecoverFromRendererGone } from "./recovery.js";
import type { PendingSignIn, SignInHandoff } from "./sign-in.js";
import { beginSignIn, completeSignIn, isFlowState, parseSignInCallback, signedInSession } from "./sign-in.js";
import type { SimulatorPanel } from "./simulator/index.js";
import { createSimulatorPanel } from "./simulator/index.js";
import { backendOrigin, clampText, gatewayOrigin, MAX_COMPOSE_CHARS, newChatUrl, parseDeepLink, previewDomain, SCHEME, siteOrigin } from "./site.js";
import type { TerminalController } from "./terminal/index.js";
import { registerTerminalIpc } from "./terminal/index.js";
import { pageWindowUrl, threadWindowUrl } from "./thread-window.js";
import { classifyUrl, isDraftTarget, isLocalPage, isPreviewFrame, isTrustedUrl } from "./trust.js";
import {
    clearPendingUpdate,
    createUpdateStart,
    decideUpdateOutcome,
    FAILED_STARTS_BEFORE_NOTICE,
    PENDING_UPDATE_FILE,
    readPendingUpdate,
    UPDATE_FAILURES_FILE,
    writePendingUpdate,
} from "./update-notice.js";
import { watchForUpdates } from "./update-watch.js";
import { createDebouncer, DEFAULT_SIZE, readWindowState, restorableState, SAVE_DEBOUNCE_MS, WINDOW_STATE_FILE, writeWindowState } from "./window-state.js";

interface ShellState {
    /** The docked browser panel, set in `start`; it does nothing until the person switches it on. */
    browser?: Browser;
    composer?: BrowserWindow;
    /** Set while a new composer loads: presses then only flip whether it opens at its first paint. */
    composerOpening?: { wanted: boolean };
    /** Set once `registerDeviceIpc` has run: the core loaded. */
    deviceReady: boolean;
    /** Set in `start`: the tray's "Dictation settings…" opens its local window. */
    dictation?: Dictation;
    /** What a locked recording is doing now, for the tray and the quit question. */
    dictationActivity?: DictationActivity;
    /** What the shell knows of this computer's shared folders; set once the device core loaded (`open-folder.ts`). */
    folders?: LocalFolders;
    isQuitting: boolean;
    /** Who opens `neore://` links, known once an AppImage has asked the system. */
    links?: LinkState;
    mainWindow?: BrowserWindow;
    pendingCompose?: string;
    pendingDraft?: string;
    pendingFiles?: DroppedFile[];
    /** The in-app path a clicked notification named, held for `takePendingNavigate`. */
    pendingNavigate?: string;
    pendingSignIn?: SignInHandoff;
    /** What each coding agent said is used of its plan; set with the device core. */
    quotas?: AgentQuotas;
    /** The resets of the Codex agents' plans; set once the device core loaded. */
    resets?: CodexResets;
    /** What a quit would stop in the device module; set once the device core loaded. */
    runningWork?: () => string[];
    signInFlow?: PendingSignIn;
    /** The simulator window, set in `start`; no tool runs until it is opened or an allowed agent asks. */
    simulators?: SimulatorPanel;
    terminals?: TerminalController;
    tray?: Tray;
    /** When the person last typed in the main window. Which key it was is not kept. */
    typedAt: number;
    /** What the coding agents used here in the five hours that go on now; set once the device core loaded. */
    usageWindow?: AgentUsageWindow;
}

const origin = siteOrigin();
const composerPage = pathToFileURL(path.join(__dirname, "quick-composer", "index.html"));
const ALLOWED_PERMISSIONS = new Set(["clipboard-sanitized-write", "media", "notifications"]);
// eslint-disable-next-line no-secrets/no-secrets -- a keyboard accelerator, not a credential
const QUICK_COMPOSER_SHORTCUT = "CommandOrControl+Shift+Space";

/**
 * macOS draws the page under a hidden title bar: the traffic lights sit inside the
 * page's top-left corner, and a strip at the top stays draggable. The page's own
 * top bar starts below the strip, so its controls are not covered. A page that has
 * its own window bar (the chat shell's, marked `data-shell-bar`) needs neither the
 * strip nor the inset: that bar is the title bar (`native-shell.css`), so the rules
 * step aside while it is on the page. `data-native-titlebar` tells the page the
 * traffic lights are there, for the room it leaves for them.
 */
const TITLE_BAR_HEIGHT = 28;
const macTitleBar: BrowserWindowConstructorOptions = process.platform === "darwin" ? { titleBarStyle: "hidden", trafficLightPosition: { x: 16, y: 12 } } : {};
const TITLE_BAR_SCRIPT = `(() => {
    if (document.getElementById("neore-titlebar")) {
        return;
    }
    document.documentElement.setAttribute("data-native-titlebar", "");
    const strip = document.createElement("div");
    strip.id = "neore-titlebar";
    strip.setAttribute("aria-hidden", "true");
    Object.assign(strip.style, {
        position: "fixed", top: "0", left: "0", right: "0", height: "${TITLE_BAR_HEIGHT}px",
        zIndex: "2147483000", webkitAppRegion: "drag",
    });
    document.body.append(strip);
    // Content starts below the title bar, so the traffic lights never sit on the page's own controls.
    // Full-height elements shrink by the same amount; without this the page is taller than the window.
    const style = document.createElement("style");
    style.textContent = \`html:not(:has([data-shell-bar])) { padding-top: ${TITLE_BAR_HEIGHT}px !important; }
html:not(:has([data-shell-bar])) :is(.h-dvh, .h-screen, .h-svh) { height: calc(100dvh - ${TITLE_BAR_HEIGHT}px) !important; }
html:not(:has([data-shell-bar])) :is(.min-h-svh, .min-h-screen) { min-height: calc(100dvh - ${TITLE_BAR_HEIGHT}px) !important; }
html:has([data-shell-bar]) #neore-titlebar { display: none; }\`;
    document.head.append(style);
})();`;

/**
 * The site windows draw the sidebar material behind the page; the page makes its sidebar see-through only when told
 * (the `vibrancy` capability), so its main pane stays opaque.
 */
const VIBRANCY = supportsVibrancy(process.platform);
const vibrancy: BrowserWindowConstructorOptions = VIBRANCY ? { vibrancy: "sidebar", visualEffectState: "followWindow" } : {};

/**
 * Windows and Linux put the menu bar above the page's own top bar; hidden, it is one Alt press away and its accelerators
 * still work. macOS keeps its menu in the system bar.
 */
const hiddenMenuBar: BrowserWindowConstructorOptions = process.platform === "darwin" ? {} : { autoHideMenuBar: true };
// URL schemes are case-insensitive and the parser lowercases them, so the command-line filters compare case-insensitively too.
const SCHEME_PREFIX = `${SCHEME}://`;

const state: ShellState = { deviceReady: false, isQuitting: false, typedAt: -Infinity };
const pendingDeepLinks: string[] = [];

/**
 * What the e2e suite (`e2e/shell.spec.ts`) reads through `app.evaluate`: Electron
 * has no API to list trays, so the shell reports what it created.
 */
const shellProbe: {
    /** Asks the browser panel what the core asks it about an agent's call. Only in an unpackaged build. */
    agentBrowser?: Browser["agent"];
    device: boolean;
    dictation?: DictationProbe;
    /** Shows a recording of the browser panel. Only in an unpackaged build. */
    openRecording?: (id: unknown) => Promise<void>;
    openTerminal: (folder: string) => Promise<void>;
    /** Whether the Quick Composer window exists: it is created on its first use. */
    quickComposer: boolean;
    /** What an unpair does to the browser panel. Only in an unpackaged build. */
    signOutBrowser?: () => Promise<void>;
    /** The simulator window and what the core asks it. Only in an unpackaged build. */
    simulators?: SimulatorPanel;
    terminalPids: () => number[];
    /** What the shortcut and the tray item do; the e2e suite cannot press a global shortcut. */
    toggleQuickComposer: () => void;
    tray: boolean;
} = {
    device: false,
    openTerminal: async (_folder: string): Promise<void> => {},
    quickComposer: false,
    terminalPids: (): number[] => [],
    toggleQuickComposer: (): void => {},
    tray: false,
};

Object.assign(globalThis, { neoreShell: shellProbe });

const log = (message: string): void => {
    process.stderr.write(`[neore-desktop] ${message}\n`);
};

surviveGpuCrashes(app, log);

/** Before anything is started that would inherit the environment. */
const appImage = process.platform === "linux" && app.isPackaged ? leaveAppImage(process.env, process.execPath) : undefined;

/**
 * Every system notification goes through here: a click shows the main window, and opens the path the page named
 * (`notifier.ts`). Never a bare `Notification`, whose click would do nothing.
 */
const notifier = createShellNotifier({
    create: (options) => {
        const notification = new Notification(options);

        return {
            onClick: (listener) => {
                notification.on("click", listener);
            },
            onClose: (listener) => {
                notification.on("close", listener);
            },
            show: () => {
                notification.show();
            },
        };
    },
    // The page decides what is worth a notification; the shell only holds it back while the person is looking.
    isUserLooking: () => state.mainWindow?.isFocused() === true && state.mainWindow.isVisible(),
    // A click always shows the window; only a notification that named a path also sends the page there.
    open: (target) => (target === undefined ? focusMain() : handOffNavigate(target)),
    origin,
});

/**
 * The call came from the TOP frame of the contents it names. A same-origin iframe inside a trusted
 * window shares the site's URL and would otherwise pass every origin check below.
 */
const isTopFrame = (event: IpcMainInvokeEvent, contents: { mainFrame: unknown } | undefined): boolean =>
    contents !== undefined && event.senderFrame != null && event.senderFrame === contents.mainFrame;

const isTrusted = (event: IpcMainInvokeEvent): boolean => isTrustedUrl(origin, event.senderFrame?.url) && isTopFrame(event, event.sender);

/**
 * The hand-offs (dropped files, compose text, the sign-in code) are sent to the main window only, so
 * only the main window may take them. A thread window that drained one would keep it from the page.
 */
const isMainWindow = (event: IpcMainInvokeEvent): boolean =>
    isTrusted(event) &&
    state.mainWindow !== undefined &&
    event.sender.id === state.mainWindow.webContents.id &&
    isTopFrame(event, state.mainWindow.webContents);

/** Only the Quick Composer's own page, from its own window: not the site, not another local page. */
const isFromComposer = (event: IpcMainInvokeEvent): boolean =>
    isLocalPage(composerPage, event.senderFrame?.url) &&
    state.composer !== undefined &&
    event.sender.id === state.composer.webContents.id &&
    isTopFrame(event, state.composer.webContents);

/** Closing hides the window instead, so the tray and the shortcut keep the app alive. A desktop with no tray support closes for real. */
const canHideOnClose = (): boolean => process.platform === "darwin" || state.tray !== undefined;

const openInBrowser = async (url: string): Promise<void> => {
    try {
        await openAddress(url, async (target) => await shell.openExternal(target));
    } catch {
        // The system's own words can hold the address, which can hold a sign-in.
        log("could not open the browser");
    }
};

/** Opens an agent's sign-in link. `openInBrowser` logs a failed open, and the link is the agent's word: a failure here says nothing of it. */
const openSignInLink = async (url: string): Promise<void> => {
    try {
        await openAddress(url, async (target) => await shell.openExternal(target));
    } catch {
        log("could not open the browser for an agent's sign-in");
    }
};

/** Opens the grant page in the SYSTEM browser. A new call replaces any earlier flow. */
const startBrowserSignIn = (): void => {
    const { pending, url } = beginSignIn(origin);

    state.signInFlow = pending;
    void openInBrowser(url.href);
};

/** The system browser gets web links only: never `file:`, a custom scheme or anything else. */
const openWebLinkExternally = (url: URL | undefined): void => {
    if (url?.protocol === "http:" || url?.protocol === "https:") {
        void openInBrowser(url.href);
    }
};

/** A web link the person clicked in the site: the browser panel when it is switched on, else the system browser. */
const openWebLink = (url: URL | undefined): void => {
    if ((url?.protocol !== "http:" && url?.protocol !== "https:") || state.browser?.open(url) !== true) {
        openWebLinkExternally(url);
    }
};

/** The right-click menu's one non-web link: `mailto:` goes to the system's mail app, only from a menu click, never from a page. */
const openMailLinkExternally = (url: URL | undefined): void => {
    if (url?.protocol === "mailto:") {
        void openInBrowser(url.href);
    }
};

/** Cancels a navigation that leaves the site and hands it elsewhere; answers whether it did. */
const guardNavigation = (event: { preventDefault: () => void }, url: string): boolean => {
    switch (classifyUrl(origin, url)) {
        case "artifact": {
            event.preventDefault();
            openArtifactWindow(new URL(url));

            return true;
        }
        case "external": {
            event.preventDefault();
            openWebLink(URL.parse(url) ?? undefined);

            return true;
        }
        case "oauth": {
            // Google refuses embedded webviews: cancel, and run the flow in the system browser.
            event.preventDefault();
            startBrowserSignIn();

            return true;
        }
        default: {
            // "site": an ordinary page of ours navigates in place.
            return false;
        }
    }
};

/**
 * Notes on places of a page in the browser panel go to the main window alone. Whether or not the panel is on: capabilities are fixed when the
 * window is made, and the panel offers pointing only once the page subscribed.
 */
const pageNoteCapabilities = (isMain: boolean): string[] => (isMain && existsSync(path.join(__dirname, "browser-window", "picker.html")) ? ["page-notes"] : []);

/**
 * What this build can do, as the site must read it. `device` is listed only when the
 * core loaded AND the local device page is in the build; otherwise the relay would
 * answer "unavailable" to every call. Only the main window advertises `device`: a thread window
 * that claimed a call would return its result to a window that may close.
 */
const siteCapabilities = (isMain: boolean): string[] => {
    const capabilities = ["notifications", "compose", "sign-in", "thread-windows", "page-windows", "menu-commands"];

    if (previewDomain() !== undefined) {
        // A shared preview may load in a frame of the site (`isPreviewFrame`).
        capabilities.push("preview-frames", "preview-window");
    }

    if (supportsFileCopy(process.platform)) {
        capabilities.push("copy-file");
    }

    // Any site window: Usage settings opens in each.
    if (state.deviceReady && state.quotas !== undefined) {
        capabilities.push("agent-quotas");
    }

    if (state.deviceReady && state.resets !== undefined) {
        capabilities.push("agent-resets");
    }

    if (state.deviceReady && state.usageWindow !== undefined) {
        capabilities.push("agent-usage-window");
    }

    if (VIBRANCY) {
        capabilities.push("vibrancy");
    }

    if (hasSystemAccent()) {
        capabilities.push("system-accent");
    }

    capabilities.push("wake", ...pageNoteCapabilities(isMain));

    if (isMain && state.deviceReady && existsSync(path.join(__dirname, "device-window", "device.html"))) {
        // `mcp-import` and `host-files`: the page's own questions to this computer ride the same registration (`device/mcp-import.ts`,
        // `host-files/index.ts`); each is checked again against the sender in the main process.
        // `host-files-save`: the core answers `save` with a whole file; a page of a newer build asks for nothing an older app lacks.
        capabilities.push("device", "mcp-import", "host-files", "host-files-save", "inference-servers", "usage");
    }

    // Any site window may ask (owner decision 3), so this is not main-window only; it needs the core, whose consents the shell reads.
    if (state.deviceReady && state.folders !== undefined) {
        capabilities.push("open-folder");
    }

    if (isMain) {
        shellProbe.device = capabilities.includes("device");
    }

    return capabilities;
};

/**
 * The accent colour as `#rrggbb`, or `null`. macOS and Windows always have one; Linux answers only on some desktops, and
 * an Electron without the method, or a desktop that throws, has none.
 */
const readSystemAccent = (): string | null => {
    try {
        return typeof systemPreferences.getAccentColor === "function" ? accentHex(systemPreferences.getAccentColor()) : null;
    } catch {
        return null;
    }
};

/** What macOS posts to every app when the user picks another accent (or highlight) colour. */
// eslint-disable-next-line no-secrets/no-secrets -- a macOS notification name, not a credential
const MAC_ACCENT_NOTIFICATION = "AppleColorPreferencesChangedNotification";

const hasSystemAccent = (): boolean => process.platform === "darwin" || process.platform === "win32" || readSystemAccent() !== null;

/** Every open site window (main, thread, same-origin popup): what the accent colour and menu commands are sent to. */
const siteWindows = new Set<BrowserWindow>();

/** A window that is destroyed or is showing something other than the site (the recovery page) gets nothing. */
const isShowingSite = (win: BrowserWindow): boolean => !win.isDestroyed() && isTrustedUrl(origin, win.webContents.getURL());

/**
 * Menu commands wait for the page to listen. A page that never does (an older site) gets New Chat in a window of its
 * own: loading it over the current page would cut off a reply that is still streaming there. The recovery page holds no
 * work, so New Chat loads the site over it.
 */
const menuDelivery = createMenuDelivery<BrowserWindow>({
    fallback: (win, command) => {
        if (command === "new-chat") {
            // Always a fresh window: even a page at the new-chat path may hold a draft (`/chat?prompt=…`).
            openSiteWindow(newChatUrl(origin));
        } else {
            log(`the page does not listen for menu commands; "${command}" dropped`);
        }
    },
    isShowingSite,
    offSite: async (win, command) => {
        if (command === "new-chat") {
            // The site is likely unreachable here: `did-fail-load` shows the recovery page again.
            try {
                await win.loadURL(newChatUrl(origin).href);
            } catch (error) {
                log(`could not open New Chat: ${String(error)}`);
            }
        } else {
            log(`the window shows no site page; "${command}" dropped`);
        }
    },
    send: (win, command) => win.webContents.send(CHANNEL.menuCommand, command),
});

const broadcastSystemAccent = (): void => {
    const accent = readSystemAccent();

    for (const win of siteWindows) {
        if (isShowingSite(win)) {
            win.webContents.send(CHANNEL.systemAccentColor, accent);
        }
    }
};

/** A window that is hidden or minimised gets it too: its page has no other way to learn the connection died in its sleep. */
const broadcastWake = (): void => {
    for (const win of siteWindows) {
        if (isShowingSite(win)) {
            win.webContents.send(CHANNEL.wake);
        }
    }
};

const appearanceFile = (): string => path.join(app.getPath("userData"), APPEARANCE_FILE);

/**
 * Filled with the page's own background until its first paint; with vibrancy, left clear so the material shows. The
 * site has a theme setting of its own, so the theme its last load showed wins over the system's.
 */
const siteBackground = (withVibrancy: boolean): string =>
    windowBackground({ dark: readAppearance(appearanceFile())?.dark ?? nativeTheme.shouldUseDarkColors, vibrancy: withVibrancy });

const saveSiteTheme = (dark: boolean): void => {
    if (readAppearance(appearanceFile())?.dark !== dark) {
        writeAppearance(appearanceFile(), { dark });
    }
};

/** The latest document of each site webContents: a watch started for an earlier one ends at its next answer. */
const siteDocuments = new WeakMap<WebContents, number>();

const nextSiteDocument = (contents: WebContents): number => {
    const next = (siteDocuments.get(contents) ?? 0) + 1;

    siteDocuments.set(contents, next);

    return next;
};

const isCurrentSiteDocument = (contents: WebContents, siteDocument: number): boolean =>
    !contents.isDestroyed() && siteDocuments.get(contents) === siteDocument && isTrustedUrl(origin, contents.getURL());

/**
 * Keeps the theme a loaded site page shows, for the next window's pre-paint fill, and follows it while the document
 * stays: each answer arms the next watch, so a toggle without a reload is kept too. One watch per document; it ends
 * when the window is destroyed, leaves the site, or commits another document. A failure is logged, never thrown.
 */
const followSiteTheme = async (contents: WebContents, siteDocument: number, script: string = PAGE_IS_DARK_SCRIPT): Promise<void> => {
    try {
        const dark: unknown = await contents.executeJavaScript(script);

        if (typeof dark !== "boolean" || !isCurrentSiteDocument(contents, siteDocument)) {
            return;
        }

        saveSiteTheme(dark);
        void followSiteTheme(contents, siteDocument, pageThemeChangeScript(dark));
    } catch (error) {
        // A navigation or a closed window ends the pending watch this way: only a live document's failure is news.
        if (isCurrentSiteDocument(contents, siteDocument)) {
            log(`could not keep the page's theme: ${String(error)}`);
        }
    }
};

/** The reveal of each window that has not been shown yet. A window without an entry has been revealed. */
const pendingReveals = new WeakMap<BrowserWindow, (focus?: boolean) => void>();

/** Main windows revealed without the focus, saved maximized: they maximize at their first focus, and count as maximized. */
const maximizeAtFocus = new WeakSet<BrowserWindow>();

/** Windows hidden on purpose before their first reveal: neither the first paint nor the fallback timer shows them. */
const hiddenBeforeReveal = new WeakSet<BrowserWindow>();

const isRevealed = (win: BrowserWindow): boolean => !pendingReveals.has(win);

/** Windows not revealed yet that are loading the recovery page: they are shown once it is drawn, not empty before. */
const awaitingRecoveryDraw = new WeakSet<BrowserWindow>();

/**
 * Whether a reveal nobody asked for may take the focus: not from another window of ours. A dictation ends when its
 * window loses the focus, and `show` focuses the window it shows on Windows.
 */
const mayTakeFocus = (win: BrowserWindow): boolean => {
    const focused = BrowserWindow.getFocusedWindow();

    return focused === null || focused === win;
};

interface RevealOptions {
    /** The user asked for this window (a thread, a popup, New Chat): its reveal takes the focus like `bringForward`. */
    focusOnReveal?: boolean;
    show?: (focus: boolean) => void;
}

/**
 * Windows are created hidden and shown at their first paint, so nobody sees an empty frame. A page that never paints
 * (a hung load, a failure the recovery page replaces) is shown anyway: by the returned function, or after a timeout.
 * `show` is told whether to focus: always when asked to (`bringForward`) or when the user opened the window
 * (`focusOnReveal`), else only if no other window of ours has it.
 */
const showWhenReady = (
    win: BrowserWindow,
    { focusOnReveal = false, show = (focus) => (focus ? win.show() : win.showInactive()) }: RevealOptions = {},
): ((focus?: boolean) => void) => {
    let shown = false;
    const reveal = (focus?: boolean): void => {
        // Closed (hidden) before it was ever shown: only `bringForward` may show it now.
        if (shown || win.isDestroyed() || hiddenBeforeReveal.has(win)) {
            return;
        }

        shown = true;
        pendingReveals.delete(win);
        clearTimeout(timer);
        show(focus ?? (focusOnReveal || mayTakeFocus(win)));
    };
    // A window waiting for its recovery page has a fallback of its own, from the start of that load.
    const timer = setTimeout(() => {
        if (!awaitingRecoveryDraw.has(win)) {
            reveal();
        }
    }, SHOW_FALLBACK_MS);

    pendingReveals.set(win, reveal);
    win.on("ready-to-show", () => reveal());

    return reveal;
};

/**
 * Brings a window forward. One not revealed yet is revealed now, through its own reveal: a plain `show` would leave the
 * reveal to run again at `ready-to-show`, and on Windows and Linux its `maximize` would then resize the window and take
 * the focus a second time.
 */
const bringForward = (win: BrowserWindow): void => {
    const reveal = pendingReveals.get(win);

    if (reveal !== undefined) {
        hiddenBeforeReveal.delete(win);
        reveal(true);

        return;
    }

    if (win.isMinimized()) {
        win.restore();
    }

    win.show();
    win.focus();
};

const windowStateFile = (): string => path.join(app.getPath("userData"), WINDOW_STATE_FILE);

/**
 * Writes the main window's normal (not maximized) bounds. A failed write is logged; it never stops a close.
 * Before its reveal the window has not been maximized yet, so nothing is written: the saved state stays as it was.
 */
const saveWindowState = (win: BrowserWindow): void => {
    if (win.isDestroyed() || !isRevealed(win)) {
        return;
    }

    const { height, width, x, y } = win.getNormalBounds();

    try {
        writeWindowState(windowStateFile(), { bounds: { height, width, x, y }, maximized: win.isMaximized() || maximizeAtFocus.has(win) });
    } catch (error) {
        log(`could not save the window state: ${String(error)}`);
    }
};

/** What every site window gets: the site preload, isolated and sandboxed. `isMain` decides the capabilities it advertises. */
const siteWebPreferences = (isMain: boolean): WebPreferences => {
    return {
        additionalArguments: [`${SITE_ORIGIN_ARG}${origin.origin}`, `${CAPABILITIES_ARG}${siteCapabilities(isMain).join(",")}`],
        contextIsolation: true,
        nodeIntegration: false,
        preload: path.join(__dirname, "preload.cjs"),
        sandbox: true,
        webSecurity: true,
        webviewTag: false,
    };
};

/** The page of the main window that took notes is gone, or is not there any more. */
const forgetNotesListener = (win: BrowserWindow): void => {
    if (win === state.mainWindow) {
        state.browser?.listenForPageNotes(false);
    }
};

/** Popups, navigation and webviews of a site window: same-origin stays in the app, sign-in goes to the system browser, the rest is refused. */
const guardSiteWindow = (win: BrowserWindow, reveal: (focus?: boolean) => void): void => {
    const contents = win.webContents;

    siteWindows.add(win);
    win.on("closed", () => {
        siteWindows.delete(win);
        menuDelivery.forget(win);
        forgetNotesListener(win);
    });

    contents.setWindowOpenHandler(({ url }) => {
        switch (classifyUrl(origin, url)) {
            case "artifact": {
                openArtifactWindow(new URL(url));

                break;
            }
            case "external": {
                openWebLink(URL.parse(url) ?? undefined);

                break;
            }
            case "oauth": {
                startBrowserSignIn();

                break;
            }
            default: {
                // "site": a same-origin popup gets its own window: the opener keeps its page, its draft and its state.
                openSiteWindow(new URL(url));

                break;
            }
        }

        return { action: "deny" };
    });

    // Both come after `did-start-navigation` (`will-navigate` from Electron's navigation throttle): a navigation cancelled
    // here was counted as started, and the page that stays gets its menu commands back at once.
    contents.on("will-navigate", (event, url) => {
        if (guardNavigation(event, url)) {
            menuDelivery.navigationCancelled(win);
        }
    });
    contents.on("will-redirect", (event, url) => {
        // The way into a shared preview is a redirect (`services/preview-relay`): it stays in its frame.
        if (!event.isMainFrame && isPreviewFrame(url, previewDomain())) {
            return;
        }

        // From there on the page is not ours: what it redirects to opens nothing, or it could open windows without a click.
        if (!event.isMainFrame && isPreviewFrame(event.frame?.url ?? "", previewDomain())) {
            event.preventDefault();

            return;
        }

        if (guardNavigation(event, url) && event.isMainFrame) {
            menuDelivery.navigationCancelled(win);
        }
    });
    contents.on("will-attach-webview", (event) => event.preventDefault());

    // Only the site gets the menu: a local page (recovery) has no fields or links to act on. A link in a frame the site
    // does not own (the sandboxed previews of model-written HTML) can be copied but not handed to the OS: the frame is
    // judged by its own URL, so an `about:srcdoc` or empty URL is refused.
    contents.on("context-menu", (_event, params) => {
        if (!isShowingSite(win)) {
            return;
        }

        const canOpenLinks = isTrustedUrl(origin, params.frame?.url ?? params.frameURL);
        const template = buildContextMenuTemplate(
            { ...params, canOpenLinks },
            {
                addToDictionary: (word) => contents.session.addWordToSpellCheckerDictionary(word),
                copyText: (text) => {
                    // eslint-disable-next-line unicorn/prefer-await -- the menu does not wait for it
                    clipboard.writeText(text).catch((error: unknown) => {
                        log(`could not copy to the clipboard: ${String(error)}`);
                    });
                },
                openLink: openWebLinkExternally,
                ...(state.browser?.enabled() === true && { openLinkInPanel: openWebLink }),
                openMail: openMailLinkExternally,
                replaceMisspelling: (word) => contents.replaceMisspelling(word),
            },
        );

        if (template.length > 0) {
            Menu.buildFromTemplate(template).popup({ window: win });
        }
    });

    // Each committed document has to subscribe to menu commands again (an in-page route change is not a `did-navigate`).
    // From the start of a cross-document navigation the departing page gets nothing: it may unload before it acts.
    // One that never commits (cancelled, a download) ends in `did-fail-provisional-load`, and the page stays; one that
    // ends with no word at all is settled at `did-stop-loading` once nothing is loading, which also ends a load that failed
    // or was stopped.
    contents.on("did-start-navigation", (details) => {
        if (details.isMainFrame && !details.isSameDocument) {
            menuDelivery.navigationStarted(win);
        }
    });
    contents.on("did-fail-provisional-load", (_event, _code, _description, _url, isMainFrame: boolean) => {
        if (isMainFrame) {
            menuDelivery.navigationAbandoned(win);
        }
    });
    contents.on("did-navigate", (_event, url: string) => {
        // A committed document ends the theme watch of the one before it.
        nextSiteDocument(contents);
        menuDelivery.navigated(win, isTrustedUrl(origin, url));
        // A new document has not subscribed yet.
        forgetNotesListener(win);
    });
    // A stop while still loading is a replaced navigation's: the newer one keeps what is held for its page.
    contents.on("did-stop-loading", () => menuDelivery.loaded(win, contents.isLoading()));

    // The fallback of the latest recovery load: a newer failure replaces the page, so it replaces the timer too.
    let recoveryFallback: ReturnType<typeof setTimeout> | undefined;

    // A site that cannot be loaded or a renderer that died leaves a blank window with no way forward: show our own page.
    const recover = async (page: string): Promise<void> => {
        // `ready-to-show` does not fire again for the recovery page; the timer covers a recovery load that never finishes.
        if (!isRevealed(win)) {
            awaitingRecoveryDraw.add(win);
            clearTimeout(recoveryFallback);
            recoveryFallback = setTimeout(() => {
                recoveryFallback = undefined;
                awaitingRecoveryDraw.delete(win);
                reveal();
            }, SHOW_FALLBACK_MS);
        }

        try {
            await contents.loadURL(page);
        } catch (error) {
            log(`could not show the recovery page: ${String(error)}`);
        }
    };

    contents.on("did-fail-load", (_event, errorCode: number, description: string, validatedUrl: string, isMainFrame: boolean) => {
        if (!shouldRecoverFromLoadFailure(errorCode, isMainFrame, validatedUrl)) {
            return;
        }

        log(`the page failed to load (${errorCode} ${description})`);
        void recover(recoveryPageUrl("unreachable", newChatUrl(origin).href, `${description} (${errorCode})`));
    });
    contents.on("render-process-gone", (_event, details: { reason: string }) => {
        forgetNotesListener(win);

        if (!shouldRecoverFromRendererGone(details.reason)) {
            return;
        }

        log(`the page process ended (${details.reason})`);
        void recover(recoveryPageUrl("crashed", newChatUrl(origin).href, details.reason));
    });

    contents.on("did-finish-load", () => {
        if (awaitingRecoveryDraw.delete(win)) {
            clearTimeout(recoveryFallback);
            recoveryFallback = undefined;
            reveal();
        }

        // Only the site gets the strip and is asked its theme: the page is ours, and the scripts are ours too.
        if (!isTrustedUrl(origin, contents.getURL())) {
            return;
        }

        if (process.platform === "darwin") {
            reportLoadFailure(contents.executeJavaScript(TITLE_BAR_SCRIPT), "the title bar script", log);
        }

        void followSiteTheme(contents, nextSiteDocument(contents));
    });
};

/**
 * Without a tray nothing hides, so the last site window to close ends the app. The Quick Composer is
 * hidden rather than closed, so it does not count, and the quit is decided here rather than by `window-all-closed`.
 */
const quitWhenNoSiteWindow = (): void => {
    if (state.isQuitting || canHideOnClose()) {
        return;
    }

    if (BrowserWindow.getAllWindows().every((win) => win === state.composer)) {
        app.quit();
    }
};

/**
 * A site page in its own window (a thread, a same-origin popup, New Chat for a page that does not listen): no state
 * file, no tray, and closing it really closes it. Each is opened by the user, so its reveal takes the focus.
 */
const openSiteWindow = (url: URL): BrowserWindow => {
    const win = new BrowserWindow({
        backgroundColor: siteBackground(VIBRANCY),
        height: DEFAULT_SIZE.height,
        minHeight: 560,
        minWidth: 420,
        show: false,
        title: "Neore",
        ...macTitleBar,
        ...vibrancy,
        ...hiddenMenuBar,
        webPreferences: siteWebPreferences(false),
        width: DEFAULT_SIZE.width,
    });

    guardSiteWindow(win, showWhenReady(win, { focusOnReveal: true }));
    reportLoadFailure(win.loadURL(url.href), "the page", log);

    return win;
};

/** The open window of each thread, by its URL. Asking again for a thread brings that window forward. */
const windowsByUrl = new Map<string, BrowserWindow>();

/**
 * A live page window that shows `url` now, wherever it was first opened: a page window keeps the key of its opening URL
 * after it navigates to another page inside the app.
 */
const pageWindowShowing = (url: URL): BrowserWindow | undefined => {
    for (const win of windowsByUrl.values()) {
        if (!win.isDestroyed() && win.webContents.getURL() === url.href) {
            return win;
        }
    }

    return undefined;
};

/**
 * `pageWindow`: a page navigates inside the app, so its window keeps its key after it moves to another page, and it
 * counts only while it still shows this URL. A thread window may be redirected (a public thread opens at its token URL),
 * so it keeps its key and is focused as before.
 */
const openOrFocusSiteWindow = (url: URL, pageWindow: boolean): void => {
    const shown = pageWindow ? pageWindowShowing(url) : undefined;

    if (shown !== undefined) {
        bringForward(shown);

        return;
    }

    const open = windowsByUrl.get(url.href);
    // A destroyed window's webContents can no longer be read, so liveness is checked before its URL is.
    const alive = open !== undefined && !open.isDestroyed();
    // Before its first navigation commits a window has no URL; it is the page being opened. Any later URL must be this one:
    // a window that has moved to another page is not focused for this page, even while it loads.
    const shownUrl = alive ? open.webContents.getURL() : "";
    const stillShows = !pageWindow || shownUrl === "" || shownUrl === "about:blank" || shownUrl === url.href;

    if (alive && stillShows) {
        bringForward(open);

        return;
    }

    const win = openSiteWindow(url);

    windowsByUrl.set(url.href, win);
    win.on("closed", () => {
        // Only this window's own entry: a window opened after it may already hold the URL.
        if (windowsByUrl.get(url.href) === win) {
            windowsByUrl.delete(url.href);
        }
    });
};

/**
 * The canvas artifact preview: model-written HTML, on its own page. It gets no preload, so it never has the
 * bridge; a link it opens leaves for the system browser. Its URL carries the whole artifact, which is longer
 * than Windows passes to the system browser, so the page cannot be handed over that way.
 */
const openArtifactWindow = (url: URL): void => {
    const win = new BrowserWindow({
        backgroundColor: siteBackground(false),
        height: DEFAULT_SIZE.height,
        minHeight: 560,
        minWidth: 420,
        show: false,
        title: "Neore preview",
        ...hiddenMenuBar,
        webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            sandbox: true,
            webSecurity: true,
            webviewTag: false,
        },
        width: DEFAULT_SIZE.width,
    });
    const contents = win.webContents;

    contents.setWindowOpenHandler(({ url: target }) => {
        openWebLinkExternally(URL.parse(target) ?? undefined);

        return { action: "deny" };
    });
    contents.on("will-navigate", (event) => event.preventDefault());
    contents.on("will-redirect", (event) => event.preventDefault());
    contents.on("will-attach-webview", (event) => event.preventDefault());
    showWhenReady(win, { focusOnReveal: true });
    reportLoadFailure(win.loadURL(url.href), "the page", log);
};

const createMainWindow = (): BrowserWindow => {
    // Restored only if it still lies on a connected display; otherwise the defaults, centred.
    const saved = restorableState(
        readWindowState(windowStateFile()),
        screen.getAllDisplays().map((display) => display.workArea),
    );
    const win = new BrowserWindow({
        backgroundColor: siteBackground(VIBRANCY),
        height: saved?.bounds.height ?? DEFAULT_SIZE.height,
        minHeight: 560,
        minWidth: 420,
        show: false,
        title: "Neore",
        ...macTitleBar,
        ...vibrancy,
        ...hiddenMenuBar,
        webPreferences: siteWebPreferences(true),
        width: saved?.bounds.width ?? DEFAULT_SIZE.width,
        x: saved?.bounds.x,
        y: saved?.bounds.y,
    });
    // `maximize` shows a hidden window on Windows and Linux, so it waits for the first paint too. It also activates the
    // window on Windows, so a reveal that must leave the focus where it is maximizes when the user comes to the window.
    const showMain = (focus: boolean): void => {
        if (!focus) {
            win.showInactive();

            if (saved?.maximized) {
                maximizeAtFocus.add(win);
                win.once("focus", () => {
                    if (maximizeAtFocus.delete(win)) {
                        win.maximize();
                    }
                });
            }

            return;
        }

        if (saved?.maximized) {
            win.maximize();
        }

        win.show();
    };
    const reveal = showWhenReady(win, { show: showMain });

    // Move and resize fire many times a second; one write after the last one is enough.
    const stateSaver = createDebouncer(() => saveWindowState(win), SAVE_DEBOUNCE_MS);

    win.on("move", () => stateSaver.call());
    win.on("resize", () => stateSaver.call());

    guardSiteWindow(win, reveal);
    win.webContents.on("before-input-event", (_event, input) => {
        if (isTyping(input)) {
            state.typedAt = Date.now();
        }
    });

    win.on("close", (event) => {
        // Saved here too: a hide keeps the window alive, but the next launch should still start where it was left.
        stateSaver.cancel();
        saveWindowState(win);

        if (state.isQuitting || !canHideOnClose()) {
            return;
        }

        event.preventDefault();

        if (!isRevealed(win)) {
            hiddenBeforeReveal.add(win);
        }

        win.hide();
    });

    win.on("closed", () => {
        stateSaver.cancel();
        state.mainWindow = undefined;
    });

    reportLoadFailure(win.loadURL(newChatUrl(origin).href), "the new chat page", log);
    state.mainWindow = win;

    return win;
};

const focusMain = (): void => {
    const { mainWindow } = state;

    if (mainWindow === undefined) {
        createMainWindow();

        return;
    }

    bringForward(mainWindow);
};

/**
 * A menu command goes to the site window in front. With none in front (the Quick Composer, a local window, a window on
 * the recovery page, or no window at all) the main window is brought forward and takes it, once its page listens.
 */
const sendMenuCommand = (command: MenuCommand): void => {
    const focused = BrowserWindow.getFocusedWindow();
    const target = focused !== null && siteWindows.has(focused) && isShowingSite(focused) ? focused : undefined;

    if (target === undefined) {
        focusMain();
    }

    const win = target ?? state.mainWindow;

    if (win !== undefined) {
        menuDelivery.deliver(win, command);
    }
};

const documentationUrl = (): URL => new URL("/docs", origin);

const linkHandler =
    appImage === undefined
        ? undefined
        : createLinkHandler({
              appImage,
              env: process.env,
              home: app.getPath("home"),
              log,
              run: async (program, args) => {
                  const { stdout } = await promisify(execFile)(program, args, { timeout: 10_000 });

                  return stdout;
              },
              userData: app.getPath("userData"),
          });

/** Changes who opens `neore://` links and shows it in the menu. A computer without the xdg tools keeps what it has. */
const updateLinks = guarded(async (change: () => Promise<LinkState>): Promise<void> => {
    try {
        state.links = await change();
    } catch (error) {
        log(`could not change who opens ${SCHEME_PREFIX} links: ${String(error)}`);
    }

    // Also after a failure: a click has already moved the check mark.
    installAppMenu();
});

const installAppMenu = (): void => {
    const { browser, links } = state;
    const canChoose = canChooseLinks(links);
    const panel = browser?.enabled() === true ? { onBrowserPanel: () => browser.toggle() } : {};

    Menu.setApplicationMenu(
        Menu.buildFromTemplate(
            buildAppMenuTemplate({
                appName: app.name,
                isPackaged: app.isPackaged,
                ...linkHandler !== undefined && {
                    links: {
                        isEnabled: canChoose,
                        isOurs: links === "ours",
                        toggle: () => updateLinks(async () => await (state.links === "ours" ? linkHandler.remove() : linkHandler.register(true))),
                    },
                },
                ...panel,
                onCommand: sendMenuCommand,
                onOpenDocumentation: () => openWebLinkExternally(documentationUrl()),
                platform: process.platform,
            }),
        ),
    );
};

/** Like `handOffCompose`: the files are held for `takePendingFiles`, and the event only tells the page to ask. */
const handOffFiles = (files: DroppedFile[]): void => {
    if (files.length === 0) {
        return;
    }

    state.pendingFiles = queueDroppedFiles(state.pendingFiles, files);
    focusMain();
    state.mainWindow?.webContents.send(CHANNEL.files);
};

/** The text is handed over through `takePendingCompose`; the event only tells the page to ask. */
const handOffCompose = (text: string): void => {
    state.pendingCompose = text;
    focusMain();
    state.mainWindow?.webContents.send(CHANNEL.compose);
};

/**
 * Like `handOffCompose`: a clicked notification's in-app path is held for `takePendingNavigate`, and the event only tells
 * the page to ask. The path was validated in `notifier.ts`.
 */
const handOffNavigate = (target: string): void => {
    state.pendingNavigate = target;
    focusMain();
    state.mainWindow?.webContents.send(CHANNEL.navigate);
};

/** A deep link's text goes into the composer for the user to read and send. The shell never sends it. */
const handOffDraft = (text: string, focus = true): void => {
    state.pendingDraft = text;

    if (focus) {
        focusMain();
    }

    state.mainWindow?.webContents.send(CHANNEL.draft);
};

const finishBrowserSignIn = (code: string, callbackState: string): void => {
    const pending = state.signInFlow;

    // Anything can send a callback, so one whose state is not the flow's is refused without ending the flow: the real one must still arrive.
    if (pending !== undefined && !isFlowState(pending, callbackState)) {
        log("dropped a sign-in callback that does not match the sign-in in progress");

        return;
    }

    // The flow is consumed whatever the outcome, so a replayed callback cannot retry it.
    state.signInFlow = undefined;

    try {
        state.pendingSignIn = completeSignIn(pending, code, callbackState);
    } catch (error) {
        // The message names the reason only; the code itself is never logged.
        log(`dropped a sign-in callback: ${error instanceof Error ? error.message : "unknown reason"}`);

        return;
    }

    focusMain();
    state.mainWindow?.webContents.send(CHANNEL.signIn);
};

const handleDeepLink = (raw: string): void => {
    if (!app.isReady() || state.mainWindow === undefined) {
        pendingDeepLinks.push(raw);

        return;
    }

    const link = URL.parse(raw) ?? undefined;

    if (link === undefined) {
        log("ignored a malformed deep link");

        return;
    }

    const callback = parseSignInCallback(link);

    if (callback !== undefined) {
        finishBrowserSignIn(callback.code, callback.state);

        return;
    }

    const action = parseDeepLink(origin, link);

    // Never log the URL: an `auth` link that failed the shape check still carries a code.
    if (action === undefined) {
        log("ignored a deep link");

        return;
    }

    if (action.kind === "compose") {
        handOffDraft(action.text);
    } else if (action.kind === "open") {
        reportLoadFailure(state.mainWindow.loadURL(action.url.href), "the page", log);
        focusMain();
    } else {
        focusMain();
    }
};

const createQuickComposer = (): BrowserWindow => {
    const win = new BrowserWindow({
        alwaysOnTop: true,
        frame: false,
        height: 168,
        resizable: false,
        show: false,
        skipTaskbar: true,
        title: "Quick Composer",
        webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            preload: path.join(__dirname, "quick-composer", "preload.cjs"),
            sandbox: true,
            webSecurity: true,
            webviewTag: false,
        },
        width: 620,
    });

    const contents = win.webContents;

    // The composer's page never navigates, so any navigation (a dropped link, a popup) is refused.
    contents.setWindowOpenHandler(() => {
        return { action: "deny" };
    });
    contents.on("will-navigate", (event) => event.preventDefault());
    contents.on("will-redirect", (event) => event.preventDefault());
    contents.on("will-attach-webview", (event) => event.preventDefault());

    win.on("blur", () => win.hide());
    win.on("close", (event) => {
        if (state.isQuitting) {
            return;
        }

        event.preventDefault();
        win.hide();
    });
    win.on("closed", () => {
        if (state.composer !== win) {
            return;
        }

        state.composer = undefined;
        state.composerOpening = undefined;
        shellProbe.quickComposer = false;
    });

    // A page that failed to load, or whose renderer died, never paints again: it is thrown away, and the next press
    // makes a new one instead of toggling a dead window. A failed load both fires `did-fail-load` and rejects
    // `loadURL`, so only the first report is logged.
    let discarded = false;
    const discard = (reason: string): void => {
        if (discarded) {
            return;
        }

        discarded = true;
        log(`Quick Composer discarded, a press opens a new one: ${reason}`);

        if (state.composer === win) {
            state.composer = undefined;
            state.composerOpening = undefined;
            shellProbe.quickComposer = false;
        }

        if (!win.isDestroyed()) {
            win.destroy();
        }
    };

    contents.on("did-fail-load", (_event, errorCode: number, description: string, _validatedUrl: string, isMainFrame: boolean) => {
        if (isMainFrame) {
            discard(`load failed (${errorCode} ${description})`);
        }
    });
    contents.on("render-process-gone", (_event, details: { reason: string }) => discard(`renderer gone (${details.reason})`));

    const load = async (): Promise<void> => {
        try {
            await win.loadURL(composerPage.href);
        } catch (error) {
            discard(`load failed (${String(error)})`);
        }
    };

    void load();
    state.composer = win;
    shellProbe.quickComposer = true;

    return win;
};

const revealQuickComposer = (composer: BrowserWindow): void => {
    composer.center();
    composer.show();
    composer.focus();
};

/**
 * The composer is created on its first use, not at start-up, so a launch spends no renderer on it while the site
 * loads. Until its `ready-to-show` it is never shown: its page focuses the prompt on the window's `focus`, which a
 * window shown before its script ran would miss. A press while it loads opens or closes it once it is ready.
 */
const toggleQuickComposer = (): void => {
    const { composer } = state;

    if (composer === undefined) {
        const created = createQuickComposer();
        const opening = { wanted: true };

        state.composerOpening = opening;
        created.once("ready-to-show", () => {
            // A composer discarded after a failed load may still report its paint: the window is gone for good.
            if (state.composer !== created) {
                return;
            }

            if (state.composerOpening === opening) {
                state.composerOpening = undefined;
            }

            if (opening.wanted) {
                revealQuickComposer(created);
            }
        });

        return;
    }

    if (state.composerOpening !== undefined) {
        state.composerOpening.wanted = !state.composerOpening.wanted;

        return;
    }

    if (composer.isVisible()) {
        composer.hide();

        return;
    }

    revealQuickComposer(composer);
};

/** A global shortcut can be taken by another app, and Wayland has none at all, so a failure is logged, never fatal. */
const registerQuickComposerShortcut = (): void => {
    if (!globalShortcut.register(QUICK_COMPOSER_SHORTCUT, toggleQuickComposer)) {
        log(`could not register ${QUICK_COMPOSER_SHORTCUT}`);
    }
};

/** Asks for a folder, then opens a terminal in it. A refusal (no such folder, no terminal here) is logged. */
const openTerminalFromTray = async (): Promise<void> => {
    try {
        await state.terminals?.open(null);
    } catch (error) {
        log(`could not open a terminal: ${String(error)}`);
    }
};

const trayNow = (): DictationTray =>
    dictationTray(state.dictationActivity, { cancel: () => state.dictation?.cancel(), finish: () => state.dictation?.finish() });

const trayIcon = (file: string) => nativeImage.createFromPath(path.join(__dirname, file)).resize({ height: 18 });

const buildTrayMenu = (): Menu => {
    const login = loginItemMenuState({
        isPackaged: app.isPackaged,
        openAtLogin: app.isPackaged && app.getLoginItemSettings().openAtLogin,
        platform: process.platform,
    });

    return Menu.buildFromTemplate([
        ...trayNow().items,
        { click: () => focusMain(), label: "Open Neore" },
        { accelerator: QUICK_COMPOSER_SHORTCUT, click: () => toggleQuickComposer(), label: "Quick Composer" },
        { click: () => startBrowserSignIn(), label: "Sign in with browser" },
        { click: () => state.dictation?.openSettings(), label: "Dictation settings…" },
        {
            click: () => {
                void openTerminalFromTray();
            },
            enabled: state.terminals?.availability.available === true,
            label: "Terminal…",
        },
        { type: "separator" },
        { checked: login.checked, click: () => toggleLoginItem(), enabled: login.enabled, label: "Start at login", type: "checkbox" },
        { type: "separator" },
        { click: () => app.quit(), label: "Quit Neore" },
    ]);
};

/** Flips the OS login item, then rebuilds the menu so the check mark follows what the OS now says. */
const toggleLoginItem = (): void => {
    app.setLoginItemSettings({ openAtLogin: !app.getLoginItemSettings().openAtLogin });
    state.tray?.setContextMenu(buildTrayMenu());
};

const showDictationActivity = (activity: DictationActivity | undefined): void => {
    state.dictationActivity = activity;

    const { icon, toolTip } = trayNow();

    state.tray?.setImage(trayIcon(icon));
    state.tray?.setToolTip(toolTip);
    state.tray?.setContextMenu(buildTrayMenu());
};

const createTray = (): void => {
    try {
        const { icon, toolTip } = trayNow();
        const tray = new Tray(trayIcon(icon));

        tray.setToolTip(toolTip);
        tray.setContextMenu(buildTrayMenu());
        tray.on("click", () => focusMain());

        state.tray = tray;
        shellProbe.tray = true;
    } catch (error) {
        log(`could not create the tray: ${String(error)}`);

        // Without a tray, closing the window quits the app and stops its agents (see `canHideOnClose`). macOS hides regardless, so it needs no notice.
        if (process.platform !== "darwin") {
            try {
                notifier.system(
                    "Neore has no tray icon",
                    "Closing the window will quit Neore and stop any running agent. Your desktop needs a system tray for Neore to keep running in the background.",
                );
            } catch (noticeError) {
                // A failed notice must not abort start-up: the shortcuts, dictation and update checks still have to run.
                log(`could not show the tray notice: ${String(noticeError)}`);
            }
        }
    }
};

/** Registers "Copy file". Its folder holds the user's files, so it is emptied at start (after a crash) and at quit. */
const registerCopyFile = (): void => {
    const copier = createFileCopier({
        directory: path.join(app.getPath("userData"), "copied-files"),
        fetch: (url, init) => net.fetch(url, init),
        log,
        markDownloaded: async (file) => {
            try {
                await markAsDownloaded(file, { now: Date.now, platform: process.platform, run: promisify(execFile), writeFile });
            } catch (error) {
                log(`could not mark a copied file as downloaded: ${String(error)}`);
            }
        },
        origins: () => [origin, backendOrigin()],
        platform: process.platform,
        writeClipboard: async (payload) => await clipboard.write([new ClipboardItem(payload)]),
    });

    copier.clear();
    app.on("will-quit", () => copier.clear());
    ipcMain.handle(CHANNEL.copyFile, createCopyFileHandler({ copy: copier.copy, isTrusted }));
};

const registerIpc = (): void => {
    registerCopyFile();

    ipcMain.handle(CHANNEL.agentQuotas, createAgentQuotasHandler({ isTrusted, list: () => state.quotas?.list(new Set(state.folders?.servers?.hosts().map((host) => host.deviceId))) ?? [] }));
    ipcMain.handle(CHANNEL.agentResets, createAgentResetsHandler({ isTrusted, list: async () => await state.resets?.list() ?? [] }));
    ipcMain.handle(CHANNEL.agentUsageWindow, createAgentUsageWindowHandler({ isTrusted, read: async () => await state.usageWindow?.read() ?? [] }));
    ipcMain.handle(
        CHANNEL.useAgentReset,
        createUseAgentResetHandler({
            isTrusted,
            use: async (event: IpcMainInvokeEvent, id) => {
                if (state.resets === undefined) {
                    throw new Error("use-agent-reset: not available");
                }

                return await state.resets.use(id, async (question) => await askOn(BrowserWindow.fromWebContents(event.sender), question));
            },
        }),
    );

    ipcMain.handle(CHANNEL.notify, (event, payload: unknown) => {
        if (!isTrusted(event)) {
            throw new Error("notify: untrusted sender");
        }

        notifier.fromPage(payload);
    });

    // Main window only: a thread window's bell reads the same count of waiting chats, but two windows publishing in turn
    // could leave an older count on the dock.
    ipcMain.handle(
        CHANNEL.setBadge,
        createSetBadgeHandler({
            isTrusted: isMainWindow,
            platform: process.platform,
            setBadgeCount: (count) => app.setBadgeCount(count),
        }),
    );

    const directPreviews = createDirectSetting(path.join(app.getPath("userData"), "preview.json"));
    const sharedPages = new SharedWindows({
        log,
        openViewer: async ({ direct, host, share, ticket }, events) =>
            await openViewer(
                { direct, host, share },
                {
                    ...events,
                    connect: connectDirect,
                    enter: async () => await enterRelay({ host, site: origin.origin, ticket }),
                    isDirectOn: directPreviews.get,
                    log,
                    stay: stayAtRelay,
                },
            ),
        openWindow: openPreviewWindow,
    });

    directPreviews.onChange(() => sharedPages.directChanged());

    // The page brings what the backend gave it for the share; all of it is checked (`readSharedPage`), and no window of the site is what opens.
    ipcMain.handle(CHANNEL.openSharedPreview, async (event, request: unknown): Promise<boolean> => {
        if (!isTrusted(event)) {
            throw new Error("open-shared-preview: untrusted sender");
        }

        const page = readSharedPage(request, previewDomain());

        return page !== undefined && await sharedPages.open(page);
    });

    ipcMain.handle(CHANNEL.openThreadWindow, (event, threadId: unknown): void => {
        if (!isTrusted(event)) {
            throw new Error("open-thread-window: untrusted sender");
        }

        const url = threadWindowUrl(origin, threadId);

        if (url === undefined) {
            throw new Error("open-thread-window: invalid thread id");
        }

        openOrFocusSiteWindow(url, false);
    });

    // The page names a computer, a folder id and a target id; the shell finds the path in its own consents and the program in its own table.
    const openFolder = createOpenFolderHandlers({
        env: nodeEnvironment(app.getPath("home")),
        folders: () => state.folders,
        io: nodeFolderIo,
        isTrusted,
        log,
        now: () => Date.now(),
        openPath: async (folder) => await openFolderPath(folder, async (target) => await shell.openPath(target)),
        pickFile: path.join(app.getPath("userData"), "open-folder.json"),
        spawner: nodeSpawner,
    });

    ipcMain.handle(CHANNEL.openFolder, openFolder.open);
    ipcMain.handle(CHANNEL.listOpenTargets, openFolder.list);

    ipcMain.handle(CHANNEL.openPageWindow, (event, pageId: unknown): void => {
        if (!isTrusted(event)) {
            throw new Error("open-page-window: untrusted sender");
        }

        const url = pageWindowUrl(origin, pageId);

        if (url === undefined) {
            throw new Error("open-page-window: invalid page id");
        }

        openOrFocusSiteWindow(url, true);
    });

    // Sent, not invoked: the page has nothing to wait for.
    ipcMain.on(CHANNEL.menuCommandsReady, (event): void => {
        if (!isTrusted(event)) {
            log("menu-commands-ready: ignored an untrusted sender");

            return;
        }

        const win = [...siteWindows].find((candidate) => !candidate.isDestroyed() && candidate.webContents === event.sender);

        if (win !== undefined) {
            menuDelivery.ready(win);
        }
    });

    // The page's last `onMenuCommand` subscriber left: its commands are held again, as for a page that has not listened.
    ipcMain.on(CHANNEL.menuCommandsUnready, (event): void => {
        if (!isTrusted(event)) {
            log("menu-commands-unready: ignored an untrusted sender");

            return;
        }

        const win = [...siteWindows].find((candidate) => !candidate.isDestroyed() && candidate.webContents === event.sender);

        if (win !== undefined) {
            menuDelivery.unready(win);
        }
    });

    ipcMain.handle(CHANNEL.getSystemAccentColor, (event): string | null => {
        if (!isTrusted(event)) {
            throw new Error("system-accent-color: untrusted sender");
        }

        return readSystemAccent();
    });

    ipcMain.handle(CHANNEL.takePendingCompose, (event): string | undefined => {
        if (!isMainWindow(event)) {
            return undefined;
        }

        const text = state.pendingCompose;

        state.pendingCompose = undefined;

        return text;
    });

    ipcMain.handle(CHANNEL.takePendingDraft, (event): string | undefined => {
        if (!isMainWindow(event)) {
            return undefined;
        }

        const text = state.pendingDraft;

        state.pendingDraft = undefined;

        return text;
    });

    ipcMain.handle(CHANNEL.takePendingNavigate, (event): string | undefined => {
        if (!isMainWindow(event)) {
            return undefined;
        }

        const target = state.pendingNavigate;

        state.pendingNavigate = undefined;

        return target;
    });

    ipcMain.handle(CHANNEL.takePendingFiles, (event): DroppedFile[] => {
        if (!isMainWindow(event)) {
            return [];
        }

        const files = state.pendingFiles ?? [];

        state.pendingFiles = undefined;

        return files;
    });

    // Notes on places of a page (`browser/pointing`): the main window alone, as for every hand-over.
    ipcMain.on(CHANNEL.pageNotesReady, (event): void => {
        if (isMainWindow(event)) {
            state.browser?.listenForPageNotes(true);
        }
    });

    ipcMain.on(CHANNEL.pageNotesUnready, (event): void => {
        if (isMainWindow(event)) {
            state.browser?.listenForPageNotes(false);
        }
    });

    ipcMain.handle(CHANNEL.takePageNotes, (event) => (isMainWindow(event) ? state.browser?.takePageNotes() : undefined));

    ipcMain.handle(CHANNEL.settlePageNotes, (event, payload: unknown): void => {
        if (isMainWindow(event)) {
            state.browser?.settlePageNotes(payload);
        }
    });

    ipcMain.handle(CHANNEL.startBrowserSignIn, (event): void => {
        if (!isTrusted(event)) {
            throw new Error("sign-in: untrusted sender");
        }

        startBrowserSignIn();
    });

    ipcMain.handle(CHANNEL.takePendingSignIn, (event): SignInHandoff | undefined => {
        if (!isMainWindow(event)) {
            return undefined;
        }

        const handoff = state.pendingSignIn;

        state.pendingSignIn = undefined;

        return handoff;
    });

    ipcMain.handle(CHANNEL.quickCompose, (event, payload: unknown): void => {
        if (!isFromComposer(event)) {
            throw new Error("quick-compose: untrusted sender");
        }

        const text = typeof payload === "string" ? clampText(payload, MAX_COMPOSE_CHARS) : "";

        if (text === "") {
            throw new Error("nothing to send");
        }

        state.composer?.hide();
        handOffCompose(text);
    });

    ipcMain.handle(CHANNEL.closeQuickComposer, (event): void => {
        if (!isFromComposer(event)) {
            throw new Error("quick-compose: untrusted sender");
        }

        state.composer?.hide();
    });

    // The terminal has no site-facing channel at all: it is opened from the device window or the tray menu.
    state.terminals = registerTerminalIpc({ openPage: openWebLink });
    shellProbe.terminalPids = () => state.terminals?.pids() ?? [];
    shellProbe.openTerminal = (folder) => state.terminals?.open(folder) ?? Promise.reject(new Error("no terminal"));
    const quotas = new AgentQuotas({ file: path.join(app.getPath("userData"), QUOTA_FILE), log: (message) => console.error(message) });

    state.quotas = quotas;

    const userData = app.getPath("userData");
    const agentPrices = new AgentPrices({ file: path.join(userData, PRICES_FILE), gatewayUrl: gatewayOrigin(), log });
    const estimates = new CostEstimates({ file: path.join(userData, ESTIMATES_FILE), log, prices: agentPrices });

    state.deviceReady = registerDeviceIpc({
        agentPrices,
        browser: state.browser,
        directPreviews,
        estimates,
        isTrusted: isMainWindow,
        notify: notifier.system,
        onFolders: (folders) => {
            state.folders = folders;
        },
        onResets: (resets) => {
            state.resets = resets;
        },
        onRunningWork: (running) => {
            state.runningWork = running;
        },
        onUsageWindow: (usageWindow) => {
            state.usageWindow = usageWindow;
        },
        // An agent's sign-in link, after the person clicked Open. Only `https`, and a failure is logged without the link.
        openLink: (url) => {
            if (URL.parse(url)?.protocol === "https:") {
                void openSignInLink(url);
            }
        },
        power: powerMonitor,
        quotas,
        simulators: state.simulators,
        terminal: state.terminals,
    });
};

const pendingUpdateFile = (): string => path.join(app.getPath("userData"), PENDING_UPDATE_FILE);

const rememberDownloadedUpdate = (version: string): void => {
    try {
        writePendingUpdate(pendingUpdateFile(), { version });
    } catch (error) {
        log(`could not record the downloaded update: ${String(error)}`);
    }
};

/**
 * A downloaded update is installed when the app quits. If this start is still on the older version, the install did not
 * happen (blocked, killed, no permission): say so once, with where to get the build by hand, instead of letting the person
 * believe they run the new one. An applied update clears the record.
 */
const noticeUnappliedUpdate = (): void => {
    try {
        const file = pendingUpdateFile();
        const outcome = decideUpdateOutcome(readPendingUpdate(file), app.getVersion());

        if (outcome.kind === "applied") {
            clearPendingUpdate(file);
        } else if (outcome.kind === "not-applied") {
            writePendingUpdate(file, { noticed: true, version: outcome.version });
            notifier.system(
                "Neore was not updated",
                `Version ${outcome.version} was downloaded but ${outcome.current} is still running. Install it from github.com/anolilab/neore/releases.`,
            );
        }
    } catch (error) {
        log(`could not check the downloaded update: ${String(error)}`);
    }
};

/** Records how this start's update went. A check or download that keeps failing is said once, not on each offline start. */
const createUpdateReport = (): { failed: () => void; succeeded: () => void } => {
    const start = createUpdateStart(path.join(app.getPath("userData"), UPDATE_FAILURES_FILE));

    return {
        failed: () => {
            try {
                if (start.failed()) {
                    notifier.system(
                        "Neore could not update",
                        `The update has failed on the last ${String(FAILED_STARTS_BEFORE_NOTICE)} starts. Install the latest version from github.com/anolilab/neore/releases.`,
                    );
                }
            } catch (error) {
                log(`could not record the failed update: ${String(error)}`);
            }
        },
        succeeded: () => {
            try {
                start.succeeded();
            } catch (error) {
                log(`could not clear the failed update count: ${String(error)}`);
            }
        },
    };
};

/**
 * Checks GitHub Releases on start and then again (`update-watch.ts`), and downloads a found update; it is applied on
 * the next launch. Dev builds never check: they have no release to compare with.
 * The feed is the `publish` block in `electron-builder.yml`.
 */
const checkForUpdates = async (): Promise<void> => {
    if (!app.isPackaged) {
        return;
    }

    noticeUnappliedUpdate();

    const report = createUpdateReport();

    try {
        const { autoUpdater } = await import("electron-updater");

        // A found update only counts as working once it is downloaded, so a check alone does not end the streak.
        autoUpdater.on("update-not-available", report.succeeded);
        autoUpdater.on("update-downloaded", (info) => {
            report.succeeded();
            rememberDownloadedUpdate(info.version);
            // Applied on the next launch; a restart mid-reply would lose the stream.
            notifier.system("Neore update installed", `Version ${info.version} will be used after you restart Neore.`);
        });
        autoUpdater.on("appimage-filename-updated", (file) => {
            try {
                linkHandler?.moved(file);
            } catch (error) {
                // The update itself goes on.
                log(`${SCHEME_PREFIX} links still open the old AppImage: ${String(error)}`);
            }
        });
        autoUpdater.on("error", (error) => {
            log(`update failed: ${error.message}`);
            report.failed();
        });

        watchForUpdates({
            failed: (error) => {
                log(`update check failed: ${String(error)}`);
                report.failed();
            },
            isOnline: () => net.isOnline(),
            onWake: (listener) => powerMonitor.on("resume", listener),
            updater: autoUpdater,
        });
    } catch (error) {
        log(`the updater could not start: ${String(error)}`);
        report.failed();
    }
};

/** Registers the scheme at runtime where no installer does: an AppImage, and a dev run on Linux and Windows. */
const registerScheme = (): void => {
    if (linkHandler !== undefined) {
        updateLinks(async () => await linkHandler.register(false));

        return;
    }

    if (app.isPackaged || (process.platform !== "linux" && process.platform !== "win32")) {
        return;
    }

    app.setAsDefaultProtocolClient(SCHEME, process.execPath, [path.resolve(process.argv[1] ?? ".")]);
};

const drainPendingDeepLinks = (): void => {
    const links = [...pendingDeepLinks];

    pendingDeepLinks.length = 0;

    for (const link of links) {
        handleDeepLink(link);
    }
};

const start = (): void => {
    // Electron grants every permission unless told otherwise. Only the site gets any, and the dictation window its microphone:
    // one policy answers for both sessions (`dictation/permissions.ts`), so they cannot drift apart.
    const dictation = createDictation({
        account: async () => await signedInSession(session.defaultSession.cookies, origin),
        canTakeDraft: () => state.mainWindow !== undefined && !state.mainWindow.isDestroyed() && isDraftTarget(origin, state.mainWindow.webContents.getURL()),
        handOffDraft,
        isSiteUrl: (url) => isTrustedUrl(origin, url),
        isTypingInNeore: (since) => state.mainWindow?.isFocused() === true && state.typedAt >= since,
        log,
        notify: notifier.system,
        onActivity: showDictationActivity,
        sitePermissions: ALLOWED_PERMISSIONS,
    });
    const ses = session.defaultSession;

    ses.setPermissionRequestHandler(dictation.policy.request);
    ses.setPermissionCheckHandler(dictation.policy.check);
    shellProbe.dictation = dictation.probe;
    state.dictation = dictation;
    guardRecording({ interrupt: dictation.interrupt, isRecording: dictation.isRecording, mainWindow: () => state.mainWindow });

    state.browser = createBrowser({
        confirm: async (question) => await askOn(undefined, question),
        focusMain,
        log,
        mainWindow: () => state.mainWindow,
        onEnabledChange: installAppMenu,
        onPageNotes: () => {
            focusMain();
            state.mainWindow?.webContents.focus();
            state.mainWindow?.webContents.send(CHANNEL.pageNotes);
        },
        openExternally: openWebLinkExternally,
    });

    state.simulators = createSimulatorPanel({
        agentsAllowed: () => state.folders?.simulatorTools?.() === true,
        log,
        sharedFolders: () => state.folders?.shared?.() ?? [],
    });

    if (!app.isPackaged) {
        shellProbe.agentBrowser = state.browser.agent;
        shellProbe.signOutBrowser = async () => await state.browser?.forgetPairing(null);
        shellProbe.openRecording = state.browser.recordings.open;
        shellProbe.simulators = state.simulators;
    }

    registerIpc();
    registerScheme();
    installAppMenu();

    // `accent-color-changed` is Windows and Linux only; macOS posts a distributed notification instead.
    if (process.platform === "darwin") {
        systemPreferences.subscribeNotification(MAC_ACCENT_NOTIFICATION, broadcastSystemAccent);
    } else {
        systemPreferences.on("accent-color-changed", broadcastSystemAccent);
    }

    createMainWindow();
    createTray();
    shellProbe.toggleQuickComposer = toggleQuickComposer;
    registerQuickComposerShortcut();
    dictation.register();
    // Never holds a shutdown up. Windows does not emit `before-quit` for one at all.
    powerMonitor.on("shutdown", () => quitGuard.systemShutdown());
    powerMonitor.on("resume", broadcastWake);
    quitOnSignals(quitGuard, process, process.platform);
    void checkForUpdates();

    // Windows and Linux pass a deep link on the command line at first launch.
    for (const argument of process.argv) {
        if (argument.toLowerCase().startsWith(SCHEME_PREFIX)) {
            pendingDeepLinks.push(argument);
        }
    }

    drainPendingDeepLinks();
};

// A second launch forwards its deep link here and exits (`second-instance`). `ready` still fires in it, so it must not
// start: the windows, the tray and the folders under `userData` are the running app's.
if (app.requestSingleInstanceLock()) {
    app.on("ready", start);
} else {
    app.quit();
}

// Every window is covered (the main window, thread and preview windows, the device window): whichever closes last ends the app.
app.on("browser-window-created", (_event, win) => {
    win.on("closed", quitWhenNoSiteWindow);
});

// macOS delivers deep links through this event, possibly before `ready`.
app.on("open-url", (event, url) => {
    event.preventDefault();
    handleDeepLink(url);
});

/** Each task starts after the one before it has finished, so work queued in order also finishes in order. */
const createInOrderRunner = () => {
    let previous: Promise<void> = Promise.resolve();

    return (task: () => Promise<void>): void => {
        previous = (async () => {
            await previous;
            await task();
        })();
    };
};

const runDropInOrder = createInOrderRunner();

/** Waits for `ready`, because the window a drop may open needs the app ready. A failure is logged; it never stops the next drop. */
const takeDroppedFile = async (filePath: string): Promise<void> => {
    try {
        await app.whenReady();
        handOffFiles(await readDroppedFiles([filePath]));
    } catch (error) {
        log(`could not take a dropped file: ${String(error)}`);
    }
};

// macOS: a file dragged onto the dock icon. Each drop is read in turn, so a file that reads faster cannot overtake an earlier one.
app.on("open-file", (event, filePath) => {
    event.preventDefault();
    runDropInOrder(() => takeDroppedFile(filePath));
});

app.on("second-instance", (_event, argv) => {
    for (const argument of argv) {
        if (argument.toLowerCase().startsWith(SCHEME_PREFIX)) {
            handleDeepLink(argument);
        }
    }

    focusMain();
});

const COMMAND_IN_TERMINAL = "A command is running in a terminal.";

/** `undefined` when nothing could be lost, so the quit is not delayed at all. A shell at its prompt is only found out by asking the system. */
const runningWork = (): Promise<string[]> | string[] | undefined => {
    const work = [...state.runningWork?.() ?? []];
    const terminal = state.terminals?.runningCommand();

    if (state.dictationActivity !== undefined) {
        work.push("A dictation is not finished yet.");
    }

    if (terminal === undefined) {
        return work.length === 0 ? undefined : work;
    }

    const withTerminal = async (): Promise<string[]> => ((await terminal) ? [...work, COMMAND_IN_TERMINAL] : work);

    return withTerminal();
};

const askToQuit = async (work: string[]): Promise<boolean> => {
    const options = {
        buttons: ["Keep running", "Quit anyway"],
        cancelId: 0,
        defaultId: 0,
        detail: `${work.join("\n")}\n\nQuitting stops this work.`,
        message: "Quit Neore while work is still running?",
        noLink: true,
        type: "warning" as const,
    };

    // Asked from the tray or the dock the app may be behind others. A sheet on a hidden window would not be seen.
    app.focus({ steal: true });

    const focused = BrowserWindow.getFocusedWindow();
    // The dictation window can close while the question is open, and would take a sheet on it along.
    const isPassing = focused === state.composer || (focused !== null && state.dictation?.isWindow(focused.webContents, focused.webContents.getURL()) === true);
    const result = await showNative(isPassing ? undefined : focused, options);

    return result.response === 1;
};

const quitGuard = createQuitGuard({
    ask: askToQuit,
    // Without a tray the quit may come from closing the last window: the work keeps running, so give it a window again.
    keepRunning: () => {
        if (!canHideOnClose() && BrowserWindow.getAllWindows().every((win) => win === state.composer)) {
            focusMain();
        }
    },
    log,
    quit: () => app.quit(),
    refocus: () => app.focus({ steal: true }),
    running: runningWork,
});

app.on("before-quit", (event) => {
    // Registered before every other `before-quit` listener; they leave a held quit alone (`defaultPrevented`).
    if (!quitGuard.holds(event)) {
        state.isQuitting = true;
    }
});

app.on("activate", () => {
    if (state.mainWindow === undefined) {
        createMainWindow();
    } else {
        focusMain();
    }
});
