/** Preload of the window that shows a recording. Sandboxed: only `electron` can be required, so `scripts/build.mjs` bundles this to one CJS file. */
import { contextBridge, ipcRenderer } from "electron";

import { RECORDING_CHANNEL } from "../channels";
import type { RecordingApi } from "./api";

const api: RecordingApi = {
    load: () => ipcRenderer.invoke(RECORDING_CHANNEL.load),
    picture: (index) => ipcRenderer.invoke(RECORDING_CHANNEL.picture, index),
    save: (video) => ipcRenderer.invoke(RECORDING_CHANNEL.save, video),
};

contextBridge.exposeInMainWorld("neoreRecording", api);
