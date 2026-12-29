/**
 * On-device dictation in the Electron main process: the shortcut, the capture window, the model store and the helper.
 * The logic is in `controller.ts`; this file is the Electron side of it. It is opt-in (`settings.ts`, changed in the local
 * settings window): with the switch off the shortcut is not held and no window, download or helper ever starts.
 *
 * The capture window is a LOCAL page with its own sandboxed preload and its own in-memory session, which loads
 * nothing but its own files. Its audio goes to the main process in memory, to a helper process on stdin. Nothing is written to disk and
 * nothing leaves the machine. Downloading the model is the main process's job: this window has no network.
 */
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type { BrowserWindow as BrowserWindowInstance, IpcMainEvent, Session } from "electron";
import { app, BrowserWindow, clipboard, dialog, globalShortcut, ipcMain, net, powerMonitor, powerSaveBlocker, session, systemPreferences } from "electron";

import { SleepLock } from "../acp/keep-awake.js";
import { guarded } from "../guarded.js";
import { reportLoadFailure } from "../load-failure.js";
import type { ModelSpec } from "./catalog.js";
import { offeredModels, resolveModel, unsupportedReason } from "./catalog.js";
import type { CaptureFailure, LockedView } from "./channels.js";
import { CAPTURE_FAILURES, DICTATION_CHANNEL, DICTATION_EVENT } from "./channels.js";
import type { CaptureWindow, DictationActivity, DictationController } from "./controller.js";
import { createDictationController } from "./controller.js";
import { DICTATION_SHORTCUT, DICTATION_SHORTCUT_LABEL, isCancel, isChordPressedAgain, isChordRelease, shortestRepeatDelay } from "./hold.js";
import { insertDictation } from "./insert.js";
import { createModelStore } from "./model-store.js";
import type { PermissionPolicy } from "./permissions.js";
import { createPermissionPolicy, isDictationAsset, microphoneAllowed as osAllowsMicrophone, microphoneSettingsPath } from "./permissions.js";
import type { HelperCommand, Recognizer } from "./recognizer.js";
import { startRecognizer, sweepLeftoverFiles } from "./recognizer.js";
import { createSettingsStore } from "./settings.js";
import { createSettingsApi } from "./settings-api.js";
import { createSettingsWindow } from "./settings-window.js";

const WINDOW_DIR = path.join(__dirname, "dictation-window");
const PAGE = path.join(WINDOW_DIR, "dictation.html");
const PRELOAD = path.join(WINDOW_DIR, "preload.cjs");
/** An in-memory session (no `persist:` prefix): the page keeps nothing between dictations, and its rules are its own. */
const PARTITION = "dictation";
/** How long to wait for the page to hand over its last chunk after a stop. */
const STOP_TIMEOUT_MS = 1500;
/** Chromium on Linux knows a locked screen (the desktop's screen saver service, else X11's) but Electron sends no event for it, so it is asked. */
const SCREEN_LOCK_CHECK_MS = 5000;
const MAX_CHUNK_BYTES = 65_536;
/** After a cancel, how long a delete waits for the helper to let go of its model file. */
const HELPER_EXIT_WAIT_MS = 3000;

/** What the e2e suite drives and reads through `app.evaluate`. Test hooks exist only in an unpackaged build. */
export interface DictationProbe {
    audioBytes: number;
    begin?: () => void;
    cancel?: () => void;
    end?: () => void;
    helperPid: () => number | undefined;
    openSettings?: () => void;
    outcome: () => string | undefined;
    /** The shortcut's state as the main process sees it, so a test that expects it held can say why it is not. */
    shortcut: () => { held: boolean; platform: string; refused: boolean; registered: boolean; wanted: boolean };
    state: () => string;
    /** Replaces the recogniser and its model with these, skipping the model store and the OS microphone check (a CI runner has no microphone, and Windows reports it denied). */
    useTestEngine?: (engine: { args: string[]; command: string; modelPath: string }) => void;
}

export interface DictationOptions {
    /** Something that is another value once another account is signed in on the site; `undefined` when nobody is. */
    account: () => Promise<string | undefined>;
    /** Can the main window put text in its composer right now? */
    canTakeDraft: () => boolean;
    handOffDraft: (text: string, focus: boolean) => void;
    /** Is this a page of the site, on its trusted origin? */
    isSiteUrl: (url: string | undefined) => boolean;
    log: (message: string) => void;
    /** Shows a system notice; clicking it brings Neore forward. */
    notify: (title: string, body: string) => void;
    /** A locked recording began, went on to its text, or ended: a sign for when its window is out of sight. */
    onActivity: (activity: DictationActivity | undefined) => void;
    /** What a site page may be granted. */
    sitePermissions: ReadonlySet<string>;
}

export interface Dictation {
    cancel: () => void;
    /** Ends a recording and resolves once its microphone is off. Its text still comes. */
    endRecording: () => Promise<void>;
    finish: () => void;
    /** Is this the live capture window's own contents, asking from its own page? Feeds the permission policy. */
    isWindow: (webContents: unknown, url: string | undefined) => boolean;
    /** Opens the local settings window (the tray's item): the only way in, the site has none. */
    openSettings: () => void;
    /** The one permission policy, for the default session and the capture window's own. */
    policy: PermissionPolicy;
    probe: DictationProbe | undefined;
    /** Registers the channels, and the shortcut while the switch is on and the helper was built. */
    register: () => void;
}

/** electron-builder's `${os}` for this platform: the folder name `scripts/build-dictation-helper.mjs` writes. */
const BUILDER_OS: Partial<Record<NodeJS.Platform, string>> = { darwin: "mac", linux: "linux", win32: "win" };

const helperPath = (): string => {
    const executable = process.platform === "win32" ? "whisper-cli.exe" : "whisper-cli";

    return app.isPackaged
        ? path.join(process.resourcesPath, "dictation", executable)
        : path.join(__dirname, "..", "helper", `${BUILDER_OS[process.platform] ?? process.platform}-${process.arch}`, executable);
};

const toBuffer = (payload: unknown): Buffer | undefined => {
    let bytes: Uint8Array | undefined;

    if (payload instanceof ArrayBuffer) {
        bytes = new Uint8Array(payload);
    } else if (payload instanceof Uint8Array) {
        bytes = payload;
    }

    // 16-bit samples: an odd length is not audio, and one chunk is a few KiB, never megabytes.
    if (bytes === undefined || bytes.byteLength === 0 || bytes.byteLength % 2 !== 0 || bytes.byteLength > MAX_CHUNK_BYTES) {
        return undefined;
    }

    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
};

export const createDictation = (options: DictationOptions): Dictation => {
    const pageUrl = pathToFileURL(PAGE).href;
    const assetFolder = `${pathToFileURL(WINDOW_DIR).href}/`;
    const offered = offeredModels(process.platform, process.arch);
    const dictationFolder = path.join(app.getPath("userData"), "dictation");
    const settings = createSettingsStore(path.join(dictationFolder, "settings.json"), new Set(offered.map(({ spec }) => spec.id)));
    const models = createModelStore({ directory: path.join(dictationFolder, "models"), fetch: (url, init) => net.fetch(String(url), init) });
    const chosenModel = () => resolveModel(settings.get().model, process.platform, process.arch);
    let shortcutHeld = false;
    /** The OS refused the shortcut (another app holds it): settings says so instead of leaving the switch looking healthy. */
    let shortcutRefused = false;
    let capture: BrowserWindowInstance | undefined;
    let ended: (() => void) | undefined;
    /** While a locked recording runs the display stays on: nobody touches the computer, and a display that sleeps can lock the screen. */
    const awake = new SleepLock(
        {
            isStarted: (id) => powerSaveBlocker.isStarted(id),
            start: () => powerSaveBlocker.start("prevent-display-sleep"),
            stop: (id) => {
                powerSaveBlocker.stop(id);
            },
        },
        options.log,
    );
    let screenLockCheck: ReturnType<typeof setInterval> | undefined;
    /** Who was signed in when the current dictation opened its window. */
    let accountAtStart: Promise<string | undefined> = Promise.resolve(undefined);
    let recognizer: Recognizer | undefined;
    let testEngine: { args: string[]; command: string; modelPath: string } | undefined;
    let controller: DictationController | undefined;
    let secured: Session | undefined;
    const probe: DictationProbe = {
        audioBytes: 0,
        helperPid: () => recognizer?.pid,
        outcome: () => controller?.lastOutcome(),
        shortcut: () => {
            return {
                held: shortcutHeld,
                platform: `${process.platform}-${process.arch}`,
                refused: shortcutRefused,
                registered: globalShortcut.isRegistered(DICTATION_SHORTCUT),
                wanted: settings.get().enabled && hasHelper(),
            };
        },
        state: () => controller?.state() ?? "idle",
    };

    const policy = createPermissionPolicy({
        isDictationWindow: (webContents, url) => isWindow(webContents, url),
        isSiteUrl: options.isSiteUrl,
        sitePermissions: options.sitePermissions,
    });
    const liveWindow = (): BrowserWindowInstance | undefined => capture !== undefined && !capture.isDestroyed() ? capture : undefined;

    const isWindow = (webContents: unknown, url: string | undefined): boolean => {
        const win = liveWindow();

        return win !== undefined && webContents === win.webContents && url === pageUrl;
    };

    /** The frame behind an IPC call is the capture window's own top frame, on its own page. */
    const isFromWindow = (event: IpcMainEvent): boolean => {
        const win = liveWindow();

        return win !== undefined && event.sender === win.webContents && event.senderFrame != null && event.senderFrame === win.webContents.mainFrame && event.senderFrame.url === pageUrl;
    };

    /** Locks the window's session: nothing loads but its own files, and the policy decides every permission. */
    const secureSession = (): Session => {
        if (secured !== undefined) {
            return secured;
        }

        const ses = session.fromPartition(PARTITION);

        ses.webRequest.onBeforeRequest((details, callback) => {
            callback({ cancel: !isDictationAsset(assetFolder, details.url) });
        });
        ses.setPermissionRequestHandler(policy.request);
        ses.setPermissionCheckHandler(policy.check);
        secured = ses;

        return ses;
    };

    const openWindow = (): CaptureWindow => {
        secureSession();
        probe.audioBytes = 0;

        accountAtStart = options.account();

        const startedAt = Date.now();
        let locked = false;
        const win = new BrowserWindow({
            // One click on a button is enough while another app has the focus.
            acceptFirstMouse: true,
            alwaysOnTop: true,
            center: true,
            frame: false,
            fullscreenable: false,
            // Room for a locked recording from the start: a window cannot be resized later on every Linux desktop.
            height: 152,
            maximizable: false,
            minimizable: false,
            resizable: false,
            skipTaskbar: true,
            title: "Neore dictation",
            // Only a panel is shown over another app's full-screen window, and on every Space.
            ...process.platform === "darwin" && { type: "panel" },
            webPreferences: {
                autoplayPolicy: "no-user-gesture-required",
                backgroundThrottling: false,
                contextIsolation: true,
                nodeIntegration: false,
                partition: PARTITION,
                preload: PRELOAD,
                sandbox: true,
                spellcheck: false,
                webSecurity: true,
                webviewTag: false,
            },
            width: 300,
        });
        const { webContents } = win;

        webContents.setWindowOpenHandler(() => {
            return { action: "deny" };
        });
        webContents.on("will-navigate", (event) => event.preventDefault());
        webContents.on("will-redirect", (event) => event.preventDefault());
        webContents.on("will-attach-webview", (event) => event.preventDefault());
        // The window has the keyboard focus, so it sees the key come up: that is the release (`globalShortcut` reports presses only).
        webContents.on("before-input-event", (event, input) => {
            if (capture !== win) {
                return;
            }

            if (isChordRelease(input)) {
                controller?.release();
            } else if (isChordPressedAgain(input)) {
                controller?.keysWereUp();
            } else if (isCancel(input)) {
                event.preventDefault();
                controller?.cancel();
            }
        });
        const showLocked = (): void => {
            webContents.send(DICTATION_EVENT.locked, { shortcut: DICTATION_SHORTCUT_LABEL, startedAt } satisfies LockedView);
        };

        // The second tap can come before the page has loaded, which would lose the message.
        webContents.on("did-finish-load", () => {
            if (locked) {
                showLocked();
            }
        });
        webContents.on("render-process-gone", () => {
            if (capture === win) {
                controller?.captureFailed("lost");
            }
        });
        win.on("blur", () => {
            if (capture === win) {
                controller?.focusLost();
            }
        });
        // Hidden with the rest of the app (⌘H): a microphone that is on must be in sight.
        win.on("hide", () => {
            if (locked && !win.isDestroyed()) {
                win.showInactive();
            }
        });
        win.on("closed", () => {
            awake.report(win, false);

            // Our own `close` has let go of the window first.
            if (capture === win) {
                capture = undefined;
                controller?.windowClosed();
            }
        });
        reportLoadFailure(win.loadFile(PAGE), "the dictation window");

        if (process.platform === "darwin") {
            app.focus({ steal: true });
        }

        win.focus();
        capture = win;

        return {
            close: () => {
                if (capture === win) {
                    capture = undefined;
                }

                if (!win.isDestroyed()) {
                    win.destroy();
                }
            },
            lock: () => {
                locked = true;
                awake.report(win, true);

                if (process.platform === "linux") {
                    win.setVisibleOnAllWorkspaces(true);
                }

                showLocked();
            },
            stop: () =>
                new Promise<boolean>((resolve) => {
                    const timer = setTimeout(resolve, STOP_TIMEOUT_MS, false);

                    awake.report(win, false);
                    ended = () => {
                        clearTimeout(timer);
                        resolve(true);
                    };

                    if (!win.isDestroyed()) {
                        webContents.send(DICTATION_EVENT.stop);
                    }
                }),
            transcribing: () => {
                if (!win.isDestroyed()) {
                    webContents.send(DICTATION_EVENT.transcribing);
                }
            },
        };
    };

    const helper = (): HelperCommand => testEngine === undefined ? { args: [], command: helperPath() } : { args: testEngine.args, command: testEngine.command };

    // `getMediaAccessStatus` exists on macOS and Windows only; Linux has no OS gate and is never asked.
    const microphoneAllowed = (): Promise<boolean | "prompted"> => {
        if (testEngine !== undefined) {
            return Promise.resolve(true);
        }

        return osAllowsMicrophone({
            ask: () => systemPreferences.askForMediaAccess("microphone"),
            platform: process.platform,
            status: () => systemPreferences.getMediaAccessStatus("microphone"),
        });
    };

    const confirmDownload = async (spec: ModelSpec): Promise<boolean> => {
        const megabytes = Math.round(spec.bytes / 1_000_000);
        const { response } = await dialog.showMessageBox({
            buttons: ["Download", "Cancel"],
            cancelId: 1,
            defaultId: 0,
            detail: `${spec.label} is ${megabytes} MB. It is kept on this computer and recognises your voice here: no audio leaves it.`,
            message: "Download the on-device speech model?",
            type: "question",
        });

        return response === 0;
    };

    const unsupported = unsupportedReason(process.platform, process.arch);
    const hasHelper = (): boolean => unsupported === undefined && (testEngine !== undefined || existsSync(helperPath()));

    /** The shortcut is held only while the switch is on and the helper exists: off, other apps keep the key. */
    const syncShortcut = (): void => {
        const wanted = settings.get().enabled && hasHelper();

        if (wanted && !shortcutHeld) {
            shortcutHeld = globalShortcut.register(DICTATION_SHORTCUT, () => controller?.press());
            shortcutRefused = !shortcutHeld;

            if (shortcutRefused) {
                options.log(`dictation: could not register ${DICTATION_SHORTCUT}`);
            }
        } else if (!wanted) {
            if (shortcutHeld) {
                globalShortcut.unregister(DICTATION_SHORTCUT);
            }

            shortcutHeld = false;
            shortcutRefused = false;
        }
    };

    /** Cancels a dictation and waits (briefly) for its helper to exit: Windows will not delete a model file the helper still has open. */
    const cancelDictation = async (): Promise<void> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise((resolve) => {
            timer = setTimeout(resolve, HELPER_EXIT_WAIT_MS);
        });

        controller?.cancel();

        try {
            await Promise.race([recognizer?.exited(), timeout]);
        } finally {
            clearTimeout(timer);
        }
    };

    const showActivity = (activity: DictationActivity | undefined): void => {
        clearInterval(screenLockCheck);

        if (activity === "recording" && process.platform === "linux") {
            screenLockCheck = setInterval(() => {
                if (powerMonitor.getSystemIdleState(1) === "locked") {
                    controller?.interrupt();
                }
            }, SCREEN_LOCK_CHECK_MS);
        }

        options.onActivity(activity);
    };

    const settingsWindow = createSettingsWindow({
        api: createSettingsApi({
            cancelDictation,
            endRecording: () => controller?.interrupt(),
            hasHelper,
            models,
            offered,
            onEnabledChange: syncShortcut,
            onNotice: (message) => settingsWindow.changed(message),
            resolveModel: () => chosenModel().id,
            settings,
            shortcut: DICTATION_SHORTCUT_LABEL,
            shortcutRefused: () => shortcutRefused,
            unsupported,
        }),
        log: options.log,
    });

    const register = (): void => {
        controller = createDictationController({
            confirmDownload,
            enabled: () => settings.get().enabled,
            hasHelper,
            insert: guarded(async (text: string, mayFocus: boolean) => {
                const before = accountAtStart;

                await insertDictation(
                    {
                        canTakeDraft: options.canTakeDraft,
                        handOffDraft: options.handOffDraft,
                        isSameAccount: async () => await before === await options.account(),
                        notify: options.notify,
                        writeClipboard: (value) => clipboard.writeText(value),
                    },
                    text,
                    mayFocus,
                );
            }),
            log: options.log,
            microphoneAllowed,
            microphoneSettings: microphoneSettingsPath(process.platform),
            model: chosenModel,
            models: {
                // A download the shortcut started shows in an open settings window too.
                download: async (spec) => {
                    const running = models.download(spec);

                    settingsWindow.changed();

                    try {
                        return await running;
                    } finally {
                        settingsWindow.changed();
                    }
                },
                ensureVerified: async (spec) => testEngine?.modelPath ?? models.ensureVerified(spec),
                isDownloading: (spec) => models.isDownloading(spec),
                status: async (spec) => testEngine === undefined ? models.status(spec) : { bytes: 0, file: spec.file, state: "present", version: spec.version },
            },
            notify: options.notify,
            now: () => Date.now(),
            openWindow,
            repeatDelayMs: shortestRepeatDelay(process.platform),
            showActivity,
            startRecognizer: (modelPath) => {
                // The folder is ours (settings, models and, while words are in use, one argument file): if the helper ever wrote a file, this is where it would land.
                // The person's own words are read now, so a change applies to the next dictation. They go to the helper in a private file, never on its command line.
                const { language, words } = settings.get();
                const started = startRecognizer({ cwd: dictationFolder, helper: helper(), language, modelPath, words });

                recognizer = started;

                return started;
            },
        });

        const fromWindow = (handler: (event: IpcMainEvent, payload: unknown) => void) => (event: IpcMainEvent, payload: unknown) => {
            if (isFromWindow(event)) {
                handler(event, payload);
            } else {
                options.log("dictation: ignored a message from a sender that is not the capture window");
            }
        };

        ipcMain.on(
            DICTATION_CHANNEL.audio,
            fromWindow((_event, payload) => {
                const chunk = toBuffer(payload);

                if (chunk !== undefined && controller?.addAudio(chunk) === true) {
                    probe.audioBytes += chunk.length;
                }
            }),
        );
        ipcMain.on(
            DICTATION_CHANNEL.ended,
            fromWindow(() => ended?.()),
        );
        ipcMain.on(
            DICTATION_CHANNEL.finish,
            fromWindow(() => controller?.finish()),
        );
        ipcMain.on(
            DICTATION_CHANNEL.cancel,
            fromWindow(() => controller?.cancel()),
        );
        ipcMain.on(
            DICTATION_CHANNEL.failed,
            fromWindow((_event, payload) => {
                if (CAPTURE_FAILURES.includes(payload as CaptureFailure)) {
                    controller?.captureFailed(payload as CaptureFailure);
                }
            }),
        );

        void (async () => {
            try {
                await mkdir(dictationFolder, { mode: 0o700, recursive: true });
                await models.sweepPartials();
            } catch (error) {
                options.log(`dictation: could not prepare its folder: ${String(error)}`);
            }
        })();

        if (!app.isPackaged) {
            Object.assign(probe, {
                begin: () => controller?.press(),
                cancel: () => controller?.cancel(),
                end: () => controller?.release(),
                openSettings: settingsWindow.open,
                useTestEngine: (replacement: { args: string[]; command: string; modelPath: string }) => {
                    testEngine = replacement;
                },
            });
        }

        settingsWindow.register();
        // Before the shortcut exists, so a dictation cannot be started and have its own argument file swept.
        sweepLeftoverFiles(dictationFolder);

        if (unsupported !== undefined) {
            options.log(`dictation: unsupported on ${process.platform} ${process.arch}, so the shortcut is not registered`);
        } else if (!existsSync(helperPath())) {
            options.log("dictation: the speech helper is not part of this build, so the shortcut is not registered");
        }

        syncShortcut();

        // `lock-screen` exists on macOS and Windows; `user-did-resign-active` is macOS switching to another account.
        powerMonitor.on("suspend", () => controller?.interrupt());
        powerMonitor.on("lock-screen", () => controller?.interrupt());
        powerMonitor.on("user-did-resign-active", () => controller?.interrupt());

        app.on("will-quit", () => {
            controller?.cancel();
            recognizer?.kill({ removeNow: true });
            globalShortcut.unregister(DICTATION_SHORTCUT);
        });
    };

    return {
        cancel: () => controller?.cancel(),
        endRecording: async () => await controller?.endRecording(),
        finish: () => controller?.finish(),
        isWindow,
        openSettings: settingsWindow.open,
        policy,
        probe: app.isPackaged ? undefined : probe,
        register,
    };
};
