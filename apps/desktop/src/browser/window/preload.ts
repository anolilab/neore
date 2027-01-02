/** Preload of the panel's own controls page only. A web page in a tab has no preload. Its only import is `electron` (`scripts/build.mjs`). */
import { contextBridge, ipcRenderer } from "electron";

import { BROWSER_CHANNEL, BROWSER_EVENT } from "../channels";
import type { BrowserControlsApi } from "./api";

const api: BrowserControlsApi = {
    activateTab: (id) => ipcRenderer.invoke(BROWSER_CHANNEL.activateTab, id),
    answer: (tabId, questionId, answer) => ipcRenderer.invoke(BROWSER_CHANNEL.answer, tabId, questionId, answer),
    closePanel: () => ipcRenderer.invoke(BROWSER_CHANNEL.closePanel),
    closeTab: (id) => ipcRenderer.invoke(BROWSER_CHANNEL.closeTab, id),
    distrust: (id) => ipcRenderer.invoke(BROWSER_CHANNEL.distrust, id),
    find: (id, text, forward) => ipcRenderer.invoke(BROWSER_CHANNEL.find, id, text, forward),
    go: (id, action) => ipcRenderer.invoke(BROWSER_CHANNEL.go, id, action),
    hold: (id, isHeld) => ipcRenderer.invoke(BROWSER_CHANNEL.hold, id, isHeld),
    navigate: (id, text) => ipcRenderer.invoke(BROWSER_CHANNEL.navigate, id, text),
    newTab: () => ipcRenderer.invoke(BROWSER_CHANNEL.newTab),
    notesDiscard: () => ipcRenderer.invoke(BROWSER_CHANNEL.notesDiscard),
    notesHandOver: () => ipcRenderer.invoke(BROWSER_CHANNEL.notesHandOver),
    onChanged: (handler) => {
        ipcRenderer.on(BROWSER_EVENT.changed, () => handler());
    },
    onDropKeyboard: (handler) => {
        ipcRenderer.on(BROWSER_EVENT.dropKeyboard, () => handler());
    },
    onFind: (handler) => {
        ipcRenderer.on(BROWSER_EVENT.find, () => handler());
    },
    onFocusAddress: (handler) => {
        ipcRenderer.on(BROWSER_EVENT.focusAddress, () => handler());
    },
    openExternally: (id) => ipcRenderer.invoke(BROWSER_CHANNEL.openExternally, id),
    point: (isOn) => ipcRenderer.invoke(BROWSER_CHANNEL.point, isOn),
    resize: (width, isDone) => ipcRenderer.invoke(BROWSER_CHANNEL.resize, width, isDone),
    revokeAccess: (id) => ipcRenderer.invoke(BROWSER_CHANNEL.revokeAccess, id),
    setHeight: (height) => ipcRenderer.invoke(BROWSER_CHANNEL.height, height),
    view: () => ipcRenderer.invoke(BROWSER_CHANNEL.view),
};

contextBridge.exposeInMainWorld("neoreBrowser", api);
