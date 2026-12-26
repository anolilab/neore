/**
 * The simulator window in the Electron main process: the iOS simulators and Android emulators of this computer, one of them live, which the
 * person starts, stops, clicks and types in; and the same devices for agents, each action after a question (`agent-simulators.ts`).
 *
 * The site has no channel to it. Its page is a LOCAL one with its own sandboxed preload and an in-memory session that loads its own files
 * alone; every handler checks that the sender is that page. It asks for one picture after the other, the next when the last is drawn, and
 * for none while it is hidden. No tool runs until the person opens it, or an agent they allowed asks.
 */
import { homedir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type { IpcMainInvokeEvent } from "electron";
import { app, BrowserWindow, ipcMain, nativeImage, session } from "electron";

import { isOwnFrame } from "../trust.js";
import { AdbServer } from "./adb-server.js";
import type { SimulatorQuestion } from "./agent-simulators.js";
import { AgentSimulators } from "./agent-simulators.js";
import { AndroidEmulators } from "./android.js";
import { appOf } from "./app-id.js";
import { clearBuildCopies, readBuild, withBuildCopy } from "./build-copy.js";
import { SIMULATOR_CHANNEL, SIMULATOR_EVENT } from "./channels.js";
import type { Device, DeviceList, ScreenSize } from "./devices.js";
import { IosSimulators } from "./ios.js";
import type { OpenPicture } from "./picture.js";
import { makeSmall } from "./picture.js";
import { runTool, startTool } from "./run-tool.js";
import { SimulatorError } from "./simulator-error.js";
import { Simulators } from "./simulators.js";
import { findTools, isShared } from "./tools.js";
import { readStep } from "./window-input.js";
import { reportLoadFailure } from "../load-failure.js";

const WINDOW_DIR = path.join(__dirname, "simulator-window");
const PAGE = path.join(WINDOW_DIR, "simulator.html");
const PRELOAD = path.join(WINDOW_DIR, "preload.cjs");
/** In memory (no `persist:` prefix), and its own. */
const PARTITION = "simulator-window";

/** What the window shows. */
export interface SimulatorView extends DeviceList {
    /** Whether agents may use the devices, each time after a question. */
    agents: boolean;
    /** The devices the person holds back from agents. */
    held: string[];
    /** The device to show first: the one an agent works on, when the window was opened for it. */
    select?: string;
    /** Which agent works on which device now. */
    work: { agent: string; device: string }[];
}

export interface Frame extends ScreenSize {
    png: Uint8Array;
}

export interface SimulatorPanel {
    /** Answers a question of the core about an agent's call; undefined for one that takes no answer. */
    agent: (question: SimulatorQuestion) => Promise<object | undefined>;
    /** Ends what agents did here for an account that no longer has this computer. */
    forgetAgents: () => void;
    open: () => void;
}

export interface SimulatorPanelOptions {
    /** Whether the person lets agents use the simulators now. */
    agentsAllowed: () => boolean;
    log: (message: string) => void;
    /** The folders an agent may write in, read when they are needed. */
    sharedFolders: () => string[];
}

const openPicture: OpenPicture = (png) => {
    const image = nativeImage.createFromBuffer(png);

    return ({ height, width }, quality) => image.resize({ height, quality: "better", width }).toJPEG(quality);
};

const wait = async (ms: number, signal: AbortSignal): Promise<void> => {
    await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);

        signal.addEventListener(
            "abort",
            () => {
                clearTimeout(timer);
                resolve();
            },
            { once: true },
        );
    });
};

export const createSimulatorPanel = (options: SimulatorPanelOptions): SimulatorPanel => {
    const copies = path.join(app.getPath("userData"), "simulator-builds");
    const pageUrl = pathToFileURL(PAGE).href;
    const assets = `${pathToFileURL(WINDOW_DIR).href}/`;
    const state: { isSecured: boolean; select?: string; win?: BrowserWindow } = { isSecured: false };
    /** Of the list the window has: a picture and a click name one of these. */
    const known = new Map<string, Device>();
    const sizes = new Map<string, ScreenSize>();
    const work = new Map<string, string>();
    const tools = () => findTools({ env: process.env, home: homedir(), platform: process.platform, shared: options.sharedFolders() });
    const adbServer = new AdbServer(() => tools().adb);
    const simulators = new Simulators({
        android: new AndroidEmulators(tools, runTool, startTool, { beforeAdb: async () => await adbServer.watch(), now: Date.now }),
        ios: new IosSimulators(tools, runTool, { now: Date.now, platform: process.platform }),
    });

    clearBuildCopies(copies);
    app.on("will-quit", () => adbServer.stop());

    const changed = (): void => {
        const contents = state.win?.webContents;

        if (contents !== undefined && !contents.isDestroyed()) {
            contents.send(SIMULATOR_EVENT.changed);
        }
    };

    const secure = (): void => {
        if (state.isSecured) {
            return;
        }

        const ses = session.fromPartition(PARTITION);

        ses.webRequest.onBeforeRequest((details, callback) => {
            callback({ cancel: !details.url.startsWith(assets) || details.url.includes("..") });
        });
        ses.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
        ses.setPermissionCheckHandler(() => false);
        state.isSecured = true;
    };

    /** `hasFocus` when the person asked for it: a window opened for an agent never takes the keyboard. */
    const open = (hasFocus: boolean): void => {
        const live = state.win;

        if (live !== undefined && !live.isDestroyed()) {
            if (hasFocus) {
                if (live.isMinimized()) {
                    live.restore();
                }

                live.show();
                live.focus();
            }

            return;
        }

        secure();

        const win = new BrowserWindow({
            height: 860,
            minHeight: 420,
            minWidth: 520,
            show: false,
            title: "Neore — simulators",
            webPreferences: {
                contextIsolation: true,
                nodeIntegration: false,
                partition: PARTITION,
                preload: PRELOAD,
                sandbox: true,
                spellcheck: false,
                webSecurity: true,
                webviewTag: false,
            },
            width: 760,
        });
        const { webContents } = win;

        webContents.setWindowOpenHandler(() => {
            return { action: "deny" };
        });
        webContents.on("will-navigate", (event) => event.preventDefault());
        webContents.on("will-redirect", (event) => event.preventDefault());
        webContents.on("will-attach-webview", (event) => event.preventDefault());
        win.on("page-title-updated", (event) => event.preventDefault());
        win.once("ready-to-show", () => {
            if (hasFocus) {
                win.show();
            } else {
                win.showInactive();
            }
        });
        win.on("closed", () => {
            state.win = undefined;
            state.select = undefined;
            sizes.clear();
        });
        reportLoadFailure(win.loadFile(PAGE), "the simulator window");
        state.win = win;
    };

    const agents = new AgentSimulators(simulators, {
        appOf,
        copyBuild: async (build, use) => {
            // An agent can write in a folder it was given: a copy there would not be ours.
            if (isShared(app.getPath("userData"), options.sharedFolders())) {
                throw new SimulatorError("Neore's own data is inside a folder shared with agents, so nothing can be installed.");
            }

            await withBuildCopy(build, copies, use);
        },
        makeSmall: (picture) => makeSmall(picture, openPicture),
        now: Date.now,
        onWork: (device, agent) => {
            if (agent === undefined) {
                work.delete(device.id);
            } else {
                work.set(device.id, agent);
                state.select ??= device.id;
                open(false);
            }

            changed();
        },
        readBuild,
        wait,
    });

    const handle = <Result>(channel: string, handler: (...args: unknown[]) => Result): void => {
        ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
            if (!isOwnFrame(event, state.win?.webContents, pageUrl)) {
                throw new Error("simulator: not the simulator window");
            }

            return handler(...args);
        });
    };
    const deviceOf = (id: unknown): Device => {
        const device = known.get(String(id));

        if (device === undefined) {
            throw new SimulatorError("That device is gone.");
        }

        return device;
    };

    handle(SIMULATOR_CHANNEL.list, async (): Promise<SimulatorView> => {
        const list = await simulators.list();

        known.clear();

        for (const device of list.devices) {
            known.set(device.id, device);
        }

        return {
            ...list,
            agents: options.agentsAllowed(),
            held: list.devices.filter(({ id }) => agents.isHeld(id)).map(({ id }) => id),
            select: state.select,
            work: [...work].map(([device, agent]) => {
                return { agent, device };
            }),
        };
    });
    handle(SIMULATOR_CHANNEL.frame, async (id): Promise<Frame | null> => {
        const device = deviceOf(id);

        // Nobody looks: nothing is drawn, whatever the page thinks.
        if (device.state !== "running" || state.win?.isVisible() !== true || state.win.isMinimized()) {
            return null;
        }

        const { png, size } = await simulators.picture(device);

        sizes.set(device.id, size);

        return { ...size, png };
    });
    handle(SIMULATOR_CHANNEL.act, async (id, step) => {
        const device = deviceOf(id);

        await simulators.act(device, readStep(step, sizes.get(device.id)));
    });
    handle(SIMULATOR_CHANNEL.start, async (id) => {
        await simulators.start(deviceOf(id));
        options.log("[simulator] a device was started");
    });
    handle(SIMULATOR_CHANNEL.stop, async (id) => {
        await simulators.stop(deviceOf(id));
        options.log("[simulator] a device was stopped");
    });
    handle(SIMULATOR_CHANNEL.hold, (id, isHeld) => {
        agents.hold(deviceOf(id).id, isHeld === true);
        changed();
    });

    return {
        agent: async (question) => await agents.answer(question),
        forgetAgents: () => agents.reset(),
        open: () => open(true),
    };
};
