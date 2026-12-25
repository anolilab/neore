/** Preload of the simulator window's own page only. Its only import is `electron` (`scripts/build.mjs`). */
import { contextBridge, ipcRenderer } from "electron";

import { SIMULATOR_CHANNEL, SIMULATOR_EVENT } from "../channels";
import type { SimulatorApi } from "./api";

const api: SimulatorApi = {
    act: (id, step) => ipcRenderer.invoke(SIMULATOR_CHANNEL.act, id, step),
    frame: (id) => ipcRenderer.invoke(SIMULATOR_CHANNEL.frame, id),
    hold: (id, isHeld) => ipcRenderer.invoke(SIMULATOR_CHANNEL.hold, id, isHeld),
    list: () => ipcRenderer.invoke(SIMULATOR_CHANNEL.list),
    onChanged: (handler) => {
        ipcRenderer.on(SIMULATOR_EVENT.changed, () => handler());
    },
    start: (id) => ipcRenderer.invoke(SIMULATOR_CHANNEL.start, id),
    stop: (id) => ipcRenderer.invoke(SIMULATOR_CHANNEL.stop, id),
};

contextBridge.exposeInMainWorld("neoreSimulator", api);
