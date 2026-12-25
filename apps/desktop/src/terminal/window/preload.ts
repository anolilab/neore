/**
 * Preload of the LOCAL terminal window only. It exposes the terminal commands and nothing else.
 * Sandboxed: only `electron` can be required, so `scripts/build.mjs` bundles this to one CJS file.
 */
import { contextBridge, ipcRenderer } from "electron";

import { TERMINAL_CHANNEL, TERMINAL_EVENT } from "../channels";
import type { TerminalExit, TerminalWindowApi } from "./api";

const subscribe = <Payload>(channel: string, handler: (payload: Payload) => void): () => void => {
    const listener = (_event: unknown, payload: Payload) => handler(payload);

    ipcRenderer.on(channel, listener);

    return () => ipcRenderer.removeListener(channel, listener);
};

const api: TerminalWindowApi = {
    ack: (chars) => ipcRenderer.invoke(TERMINAL_CHANNEL.ack, chars),
    allowProgramCopy: () => ipcRenderer.invoke(TERMINAL_CHANNEL.allowProgramCopy),
    copy: (text) => ipcRenderer.invoke(TERMINAL_CHANNEL.copy, text),
    input: (data) => ipcRenderer.invoke(TERMINAL_CHANNEL.input, data),
    onData: (handler) => subscribe<string>(TERMINAL_EVENT.data, handler),
    onExit: (handler) => subscribe<TerminalExit>(TERMINAL_EVENT.exit, handler),
    onScreenReader: (handler) => subscribe<boolean>(TERMINAL_EVENT.screenReader, handler),
    openPage: (address) => ipcRenderer.invoke(TERMINAL_CHANNEL.openPage, address),
    paste: () => ipcRenderer.invoke(TERMINAL_CHANNEL.paste),
    programCopy: (text) => ipcRenderer.invoke(TERMINAL_CHANNEL.programCopy, text),
    resize: (cols, rows) => ipcRenderer.invoke(TERMINAL_CHANNEL.resize, { cols, rows }),
    screenReader: () => ipcRenderer.invoke(TERMINAL_CHANNEL.screenReader),
    start: (cols, rows) => ipcRenderer.invoke(TERMINAL_CHANNEL.start, { cols, rows }),
};

contextBridge.exposeInMainWorld("neoreTerminal", api);
