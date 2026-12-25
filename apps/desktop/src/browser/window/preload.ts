/** Preload of the panel's own controls page only. A web page in a tab has no preload. Its only import is `electron` (`scripts/build.mjs`). */
import { contextBridge, ipcRenderer } from "electron";

import { BROWSER_CHANNEL, BROWSER_EVENT } from "../channels";
import type { BrowserControlsApi } from "./api";

const api: BrowserControlsApi = {
    activateTab: (id) => ipcRenderer.invoke(BROWSER_CHANNEL.activateTab, id),
    closePanel: () => ipcRenderer.invoke(BROWSER_CHANNEL.closePanel),
    closeTab: (id) => ipcRenderer.invoke(BROWSER_CHANNEL.closeTab, id),
    go: (id, action) => ipcRenderer.invoke(BROWSER_CHANNEL.go, id, action),
    navigate: (id, text) => ipcRenderer.invoke(BROWSER_CHANNEL.navigate, id, text),
    newTab: () => ipcRenderer.invoke(BROWSER_CHANNEL.newTab),
    onChanged: (handler) => {
        ipcRenderer.on(BROWSER_EVENT.changed, () => handler());
    },
    onFocusAddress: (handler) => {
        ipcRenderer.on(BROWSER_EVENT.focusAddress, () => handler());
    },
    openExternally: (id) => ipcRenderer.invoke(BROWSER_CHANNEL.openExternally, id),
    resize: (width, isDone) => ipcRenderer.invoke(BROWSER_CHANNEL.resize, width, isDone),
    view: () => ipcRenderer.invoke(BROWSER_CHANNEL.view),
};

contextBridge.exposeInMainWorld("neoreBrowser", api);
