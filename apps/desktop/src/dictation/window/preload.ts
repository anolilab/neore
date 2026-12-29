/**
 * Preload of the dictation window only (the site's preload never sees it). It carries audio and a few signals out to the main
 * process, and what to show back: no network, no file access, no text of a dictation. Sandboxed: its only import is `electron`
 * (`scripts/build.mjs` checks that).
 */
import { contextBridge, ipcRenderer } from "electron";

import type { LockedView } from "../channels";
import { DICTATION_CHANNEL, DICTATION_EVENT } from "../channels";
import type { DictationWindowApi } from "./api";

const api: DictationWindowApi = {
    audio: (chunk) => ipcRenderer.send(DICTATION_CHANNEL.audio, chunk),
    cancel: () => ipcRenderer.send(DICTATION_CHANNEL.cancel),
    ended: () => ipcRenderer.send(DICTATION_CHANNEL.ended),
    failed: (failure) => ipcRenderer.send(DICTATION_CHANNEL.failed, failure),
    finish: () => ipcRenderer.send(DICTATION_CHANNEL.finish),
    onLocked: (handler) => {
        ipcRenderer.on(DICTATION_EVENT.locked, (_event, view: LockedView) => handler(view));
    },
    onStop: (handler) => {
        ipcRenderer.once(DICTATION_EVENT.stop, () => handler());
    },
    onTranscribing: (handler) => {
        ipcRenderer.once(DICTATION_EVENT.transcribing, () => handler());
    },
};

contextBridge.exposeInMainWorld("neoreDictation", api);
