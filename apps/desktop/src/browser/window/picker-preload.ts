/** Preload of the picker page only, the view of ours over a page that is pointed at. Its only import is `electron` (`scripts/build.mjs`). */
import { contextBridge, ipcRenderer } from "electron";

import { PICKER_CHANNEL, PICKER_EVENT } from "../channels";
import type { PickerApi, PickerOutline } from "./picker-api";

const api: PickerApi = {
    cancel: (id) => ipcRenderer.invoke(PICKER_CHANNEL.cancel, id),
    done: () => ipcRenderer.invoke(PICKER_CHANNEL.done),
    handOver: () => ipcRenderer.invoke(PICKER_CHANNEL.handOver),
    hover: (place) => ipcRenderer.invoke(PICKER_CHANNEL.hover, place),
    onChanged: (handler) => {
        ipcRenderer.on(PICKER_EVENT.changed, () => handler());
    },
    onOutline: (handler) => {
        ipcRenderer.on(PICKER_EVENT.outline, (_event, outline: PickerOutline | undefined) => handler(outline));
    },
    pick: (place) => ipcRenderer.invoke(PICKER_CHANNEL.pick, place),
    remove: (id) => ipcRenderer.invoke(PICKER_CHANNEL.remove, id),
    save: (id, note) => ipcRenderer.invoke(PICKER_CHANNEL.save, id, note),
    state: () => ipcRenderer.invoke(PICKER_CHANNEL.state),
    wheel: (dx, dy) => ipcRenderer.invoke(PICKER_CHANNEL.wheel, dx, dy),
};

contextBridge.exposeInMainWorld("neorePicker", api);
