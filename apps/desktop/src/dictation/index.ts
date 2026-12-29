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

import type { IpcMainEvent } from "electron";
import { app, clipboard, globalShortcut, ipcMain, net, powerMonitor, systemPreferences } from "electron";

import { showNative } from "../ask-native.js";
import { guarded } from "../guarded.js";
import { createCaptureWindows } from "./capture-window.js";
import type { ModelSpec } from "./catalog.js";
import { offeredModels, resolveModel, unsupportedReason } from "./catalog.js";
import type { CaptureFailure } from "./channels.js";
import { CAPTURE_FAILURES, DICTATION_CHANNEL } from "./channels.js";
import type { DictationActivity, DictationController, InsertHow } from "./controller.js";
import { createDictationController } from "./controller.js";
import { DICTATION_SHORTCUT, DICTATION_SHORTCUT_LABEL, shortestRepeatDelay } from "./hold.js";
import { insertDictation } from "./insert.js";
import { createModelStore } from "./model-store.js";
import type { PermissionPolicy } from "./permissions.js";
import { createPermissionPolicy, microphoneAllowed as osAllowsMicrophone, microphoneSettingsPath } from "./permissions.js";
import type { HelperCommand, Recognizer } from "./recognizer.js";
import { startRecognizer, sweepLeftoverFiles } from "./recognizer.js";
import { createSettingsStore } from "./settings.js";
import { createSettingsApi } from "./settings-api.js";
import { createSettingsWindow } from "./settings-window.js";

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
    /** Is the person in the main window, and have they typed in it since then? */
    isTypingInNeore: (since: number) => boolean;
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
    finish: () => void;
    /** Ends a recording and resolves once its microphone is off. Its text still comes. */
    interrupt: () => Promise<void>;
    /** A recording runs, held or locked, or its text is being made. */
    isRecording: () => boolean;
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
    const offered = offeredModels(process.platform, process.arch);
    const dictationFolder = path.join(app.getPath("userData"), "dictation");
    const settings = createSettingsStore(path.join(dictationFolder, "settings.json"), new Set(offered.map(({ spec }) => spec.id)));
    const models = createModelStore({ directory: path.join(dictationFolder, "models"), fetch: (url, init) => net.fetch(String(url), init) });
    const chosenModel = () => resolveModel(settings.get().model, process.platform, process.arch);
    let shortcutHeld = false;
    /** The OS refused the shortcut (another app holds it): settings says so instead of leaving the switch looking healthy. */
    let shortcutRefused = false;
    let screenLockCheck: ReturnType<typeof setInterval> | undefined;
    /** Who was signed in when the current dictation opened its window. */
    let accountAtStart: Promise<string | undefined> = Promise.resolve(undefined);
    let recognizer: Recognizer | undefined;
    let testEngine: { args: string[]; command: string; modelPath: string } | undefined;
    let controller: DictationController | undefined;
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
        isDictationWindow: (webContents, url) => windows.isWindow(webContents, url),
        isSiteUrl: options.isSiteUrl,
        sitePermissions: options.sitePermissions,
    });
    const windows = createCaptureWindows({ controller: () => controller, log: options.log, policy });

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
        const { response } = await showNative(undefined, {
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

    /** Waits (briefly) for the helper to exit: Windows will not delete a model file the helper still has open. */
    const helperExit = async (): Promise<void> => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise((resolve) => {
            timer = setTimeout(resolve, HELPER_EXIT_WAIT_MS);
        });

        try {
            await Promise.race([recognizer?.exited(), timeout]);
        } finally {
            clearTimeout(timer);
        }
    };

    const releaseModel = async (id: string): Promise<boolean> => {
        if (controller?.releaseModel(id) === false) {
            return false;
        }

        // While another model's dictation runs there is no helper to wait for.
        if (controller?.state() === "idle") {
            await helperExit();
        }

        return true;
    };

    const interrupt = async (): Promise<void> => {
        await controller?.interrupt();
    };

    const showActivity = (activity: DictationActivity | undefined): void => {
        clearInterval(screenLockCheck);

        if (activity === "recording" && process.platform === "linux") {
            screenLockCheck = setInterval(() => {
                if (powerMonitor.getSystemIdleState(1) === "locked") {
                    void interrupt();
                }
            }, SCREEN_LOCK_CHECK_MS);
        }

        options.onActivity(activity);
    };

    const settingsWindow = createSettingsWindow({
        api: createSettingsApi({
            hasHelper,
            interruptDictation: interrupt,
            models,
            offered,
            onEnabledChange: syncShortcut,
            onNotice: (message) => settingsWindow.changed(message),
            releaseModel,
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
            insert: guarded(async (text: string, how: InsertHow) => {
                const before = accountAtStart;

                await insertDictation(
                    {
                        canTakeDraft: options.canTakeDraft,
                        handOffDraft: options.handOffDraft,
                        isSameAccount: async () => await before === await options.account(),
                        isTypingInNeore: options.isTypingInNeore,
                        notify: options.notify,
                        writeClipboard: (value) => clipboard.writeText(value),
                    },
                    text,
                    how,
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
            openWindow: () => {
                probe.audioBytes = 0;
                accountAtStart = options.account();

                return windows.open();
            },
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
            if (windows.isFrom(event)) {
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
            fromWindow(windows.ended),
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
        powerMonitor.on("suspend", guarded(interrupt));
        powerMonitor.on("lock-screen", guarded(interrupt));
        powerMonitor.on("user-did-resign-active", guarded(interrupt));

        app.on("will-quit", () => {
            controller?.cancel();
            recognizer?.kill({ removeNow: true });
            globalShortcut.unregister(DICTATION_SHORTCUT);
        });
    };

    return {
        cancel: () => controller?.cancel(),
        finish: () => controller?.finish(),
        interrupt,
        isRecording: () => controller?.state() === "recording" || controller?.state() === "transcribing",
        isWindow: windows.isWindow,
        openSettings: settingsWindow.open,
        policy,
        probe: app.isPackaged ? undefined : probe,
        register,
    };
};
