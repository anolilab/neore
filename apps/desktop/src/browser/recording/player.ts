/** The windows that show a recording. Each is a local page of its own, in a session of its own that loads its own files alone, and is told one recording. */
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type { IpcMainInvokeEvent, WebContents } from "electron";
import { app, BrowserWindow, dialog, ipcMain, session } from "electron";

import { isOwnFrame } from "../../trust.js";
import { RECORDING_CHANNEL } from "./channels.js";
import type { RecordingStore } from "./store.js";

const WINDOW_DIR = path.join(__dirname, "recording-window");
const PAGE = path.join(WINDOW_DIR, "player.html");
/** In memory: no `persist:` prefix. */
const PARTITION = "browser-recording";
const MAX_VIDEO_BYTES = 512 * 1024 * 1024;

export interface RecordingPlayer {
    /** Closes the windows of recordings that are no longer there. */
    closeGone: () => Promise<void>;
    open: (id: string) => Promise<void>;
}

export const createPlayer = (store: RecordingStore): RecordingPlayer => {
    const pageUrl = pathToFileURL(PAGE).href;
    const assets = `${pathToFileURL(WINDOW_DIR).href}/`;
    const windows = new Map<WebContents, { id: string; win: BrowserWindow }>();
    const ready = { value: false };

    const prepare = (): void => {
        if (ready.value) {
            return;
        }

        ready.value = true;

        const ses = session.fromPartition(PARTITION);

        ses.webRequest.onBeforeRequest((details, callback) => {
            callback({ cancel: !details.url.startsWith(assets) || details.url.includes("..") });
        });
        ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
        ses.setPermissionCheckHandler(() => false);

        const handle = <Result>(channel: string, handler: (id: string, win: BrowserWindow, argument: unknown) => Promise<Result>): void => {
            ipcMain.handle(channel, async (event: IpcMainInvokeEvent, argument: unknown) => {
                const known = windows.get(event.sender);

                if (known === undefined || !isOwnFrame(event, known.win.webContents, pageUrl)) {
                    throw new Error("recording: not a window of a recording");
                }

                return await handler(known.id, known.win, argument);
            });
        };

        handle(RECORDING_CHANNEL.load, async (id) => {
            const recording = await store.read(id);

            if (recording === undefined) {
                throw new Error("recording: it is gone");
            }

            return recording;
        });
        handle(RECORDING_CHANNEL.picture, async (id, _win, index) => {
            const picture = typeof index === "number" ? await store.picture(id, index) : undefined;

            if (picture === undefined) {
                throw new Error("recording: no such picture");
            }

            return picture;
        });
        handle(RECORDING_CHANNEL.save, async (_id, win, video) => {
            if (!(video instanceof Uint8Array) || video.length === 0 || video.length > MAX_VIDEO_BYTES) {
                throw new TypeError("recording: no video");
            }

            const { canceled, filePath } = await dialog.showSaveDialog(win, {
                defaultPath: path.join(app.getPath("downloads"), "browser-recording.webm"),
                filters: [{ extensions: ["webm"], name: "WebM video" }],
            });

            if (canceled || filePath === "") {
                return false;
            }

            await writeFile(filePath, video, { mode: 0o600 });

            return true;
        });
    };

    return {
        closeGone: async () => {
            const recordings = await store.list();
            const kept = new Set(recordings.map(({ id }) => id));

            for (const { id, win } of windows.values()) {
                if (!kept.has(id) && !win.isDestroyed()) {
                    win.close();
                }
            }
        },
        open: async (id) => {
            if ((await store.read(id)) === undefined) {
                throw new Error("That recording is gone.");
            }

            for (const { id: shown, win } of windows.values()) {
                if (shown === id) {
                    win.show();
                    win.focus();

                    return;
                }
            }

            prepare();

            const win = new BrowserWindow({
                height: 760,
                minHeight: 360,
                minWidth: 480,
                title: "Recording",
                webPreferences: {
                    contextIsolation: true,
                    nodeIntegration: false,
                    partition: PARTITION,
                    preload: path.join(WINDOW_DIR, "preload.cjs"),
                    sandbox: true,
                    webSecurity: true,
                    webviewTag: false,
                },
                width: 1000,
            });
            const { webContents } = win;

            windows.set(webContents, { id, win });
            webContents.setWindowOpenHandler(() => {
                return { action: "deny" };
            });
            webContents.on("will-navigate", (event) => event.preventDefault());
            webContents.on("will-redirect", (event) => event.preventDefault());
            webContents.on("will-attach-webview", (event) => event.preventDefault());
            win.on("closed", () => windows.delete(webContents));
            await win.loadFile(PAGE);
        },
    };
};
