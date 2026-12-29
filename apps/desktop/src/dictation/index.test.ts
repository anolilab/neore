/** The Electron side of a dictation: which event of the window and the system reaches the controller, and what happens to the window and the microphone. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DICTATION_CHANNEL, DICTATION_EVENT } from "./channels.js";
import type { Dictation } from "./index.js";
import type { Transcript } from "./recognizer.js";

type Listener = (...args: unknown[]) => void;

interface FakeWindow {
    destroy: () => void;
    destroyed: boolean;
    emit: (event: string, ...args: unknown[]) => void;
    options: Record<string, unknown>;
    sent: string[];
    showInactive: ReturnType<typeof vi.fn>;
    webContents: { emit: (event: string, ...args: unknown[]) => void; mainFrame: { url: string } };
}

const fake = vi.hoisted(() => {
    return {
        account: "somebody",
        copied: [] as string[],
        drafts: [] as string[],
        idleState: "active",
        ipc: new Map<string, (...args: unknown[]) => void>(),
        power: new Map<string, () => void>(),
        /** What the engine hears, once it is set; it does not answer before. */
        text: undefined as string | undefined,
        userData: "",
        windows: [] as unknown[],
    };
});

const windowAt = (index: number): FakeWindow => fake.windows.at(index) as FakeWindow;

vi.mock("electron", () => {
    const emitter = () => {
        const listeners = new Map<string, Listener[]>();

        return {
            emit: (event: string, ...args: unknown[]) => {
                const called = listeners.get(event) ?? [];

                for (const listener of called) {
                    listener(...args);
                }
            },
            on: (event: string, listener: Listener) => {
                listeners.set(event, [...listeners.get(event) ?? [], listener]);
            },
        };
    };
    const BrowserWindow = function BrowserWindow(options: Record<string, unknown>) {
        const window = {
            ...emitter(),
            destroy: () => {
                window.destroyed = true;
                window.emit("closed");
            },
            destroyed: false,
            focus: () => {},
            isDestroyed: () => window.destroyed,
            loadFile: async (file: string) => {
                window.webContents.mainFrame.url = pathToFileURL(file).href;
            },
            options,
            sent: [] as string[],
            setVisibleOnAllWorkspaces: () => {},
            showInactive: vi.fn(),
            webContents: {
                ...emitter(),
                mainFrame: { url: "" },
                send: (channel: string) => {
                    window.sent.push(channel);
                },
                setWindowOpenHandler: () => {},
            },
        };

        fake.windows.push(window);

        return window;
    };

    return {
        app: { focus: () => {}, getPath: () => fake.userData, isPackaged: false, on: () => {} },
        BrowserWindow,
        clipboard: {
            writeText: async (text: string) => {
                fake.copied.push(text);
            },
        },
        dialog: {},
        globalShortcut: { isRegistered: () => false, register: () => true, unregister: () => {} },
        ipcMain: { handle: () => {}, on: (channel: string, listener: Listener) => fake.ipc.set(channel, listener) },
        net: {},
        powerMonitor: { getSystemIdleState: () => fake.idleState, on: (event: string, listener: () => void) => fake.power.set(event, listener) },
        powerSaveBlocker: { isStarted: () => true, start: () => 1, stop: () => {} },
        session: { fromPartition: () => { return { setPermissionCheckHandler: () => {}, setPermissionRequestHandler: () => {}, webRequest: { onBeforeRequest: () => {} } }; } },
        systemPreferences: {},
    };
});

vi.mock("./recognizer.js", () => {
    return {
        startRecognizer: () => {
            return {
                exited: async () => {},
                kill: () => {},
                onEarlyExit: () => {},
                pid: 1,
                transcribe: async () => fake.text === undefined ? await new Promise<Transcript>(() => {}) : { segments: [fake.text], text: fake.text },
            };
        },
        sweepLeftoverFiles: () => {},
    };
});

const platform = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;
const arch = Object.getOwnPropertyDescriptor(process, "arch") as PropertyDescriptor;

const start = async (os_: NodeJS.Platform): Promise<Dictation & { probe: NonNullable<Dictation["probe"]> }> => {
    // The one that is offered dictation on every system: on an x64 runner a Mac would be an Intel Mac, where no window opens.
    Object.defineProperties(process, { arch: { value: "arm64" }, platform: { value: os_ } });
    vi.resetModules();

    const { createDictation } = await import("./index.js");
    const dictation = createDictation({
        account: async () => fake.account,
        canTakeDraft: () => true,
        handOffDraft: (text) => {
            fake.drafts.push(text);
        },
        isSiteUrl: () => false,
        isTypingInNeore: () => false,
        log: () => {},
        notify: () => {},
        onActivity: () => {},
        sitePermissions: new Set(),
    });

    dictation.register();
    dictation.probe?.useTestEngine?.({ args: [], command: "none", modelPath: "none" });

    return dictation as Dictation & { probe: NonNullable<Dictation["probe"]> };
};

const key = (window: FakeWindow, type: "keyDown" | "keyUp", name: string): ReturnType<typeof vi.fn> => {
    const preventDefault = vi.fn();

    window.webContents.emit("before-input-event", { preventDefault }, { isAutoRepeat: false, key: name, type });

    return preventDefault;
};

const press = async (dictation: Dictation): Promise<void> => {
    dictation.probe?.begin?.();
    await vi.advanceTimersByTimeAsync(50);
};

/** Two taps, the release of the first seen by the window, and a second of sound. */
const lock = async (dictation: Dictation): Promise<FakeWindow> => {
    await press(dictation);

    const window = windowAt(-1);

    key(window, "keyUp", "Shift");
    await press(dictation);
    fake.ipc.get(DICTATION_CHANNEL.audio)?.(senderOf(window), new Uint8Array(32_000));

    return window;
};

const senderOf = (window: FakeWindow) => {
    return { sender: window.webContents, senderFrame: window.webContents.mainFrame };
};

beforeEach(() => {
    vi.useFakeTimers();
    fake.userData = mkdtempSync(path.join(os.tmpdir(), "neore-dictation-index-"));
    mkdirSync(path.join(fake.userData, "dictation"));
    writeFileSync(path.join(fake.userData, "dictation", "settings.json"), JSON.stringify({ enabled: true }));
    Object.assign(fake, { account: "somebody", copied: [], drafts: [], idleState: "active", text: undefined, windows: [] });
});

afterEach(() => {
    vi.useRealTimers();
    Object.defineProperties(process, {
        arch,
        platform,
    });
    rmSync(fake.userData, { force: true, recursive: true });
});

describe("the keys the window sees", () => {
    it("locks after a key-up, or a key of the chord that goes down anew, and not without either where a held shortcut repeats", async () => {
        const dictation = await start("linux");

        await press(dictation);
        await press(dictation);
        expect(windowAt(-1).sent).not.toContain(DICTATION_EVENT.locked);

        key(windowAt(-1), "keyDown", "Control");
        await press(dictation);
        expect(windowAt(-1).sent).toContain(DICTATION_EVENT.locked);

        dictation.cancel();
        await vi.advanceTimersByTimeAsync(2000);
        expect((await lock(dictation)).sent).toContain(DICTATION_EVENT.locked);
    });

    it("cancels on Escape and keeps it from the page", async () => {
        const dictation = await start("linux");
        const window = await lock(dictation);

        expect(key(window, "keyDown", "Escape")).toHaveBeenCalledOnce();
        expect(dictation.probe.outcome()).toBe("cancelled");
        expect(window.destroyed).toBe(true);
    });

    it("ignores what an earlier window still sends", async () => {
        const dictation = await start("darwin");
        const earlier = await lock(dictation);

        dictation.cancel();
        await vi.advanceTimersByTimeAsync(2000);
        await lock(dictation);
        key(earlier, "keyDown", "Escape");
        earlier.emit("closed");
        earlier.webContents.emit("render-process-gone");

        expect(dictation.probe.state()).toBe("recording");
    });
});

describe("a locked recording's window", () => {
    it("is a panel on macOS, the one kind that is seen over another app's full screen", async () => {
        const dictation = await start("darwin");

        await press(dictation);
        expect(windowAt(-1).options).toMatchObject({ alwaysOnTop: true, type: "panel" });
    });

    it("is told of the lock again once its page has loaded", async () => {
        const window = await lock(await start("darwin"));

        window.webContents.emit("did-finish-load");
        expect(window.sent.filter((channel) => channel === DICTATION_EVENT.locked)).toHaveLength(2);
    });

    it("keeps the recording when the focus goes elsewhere, and comes back when it is hidden", async () => {
        const dictation = await start("darwin");

        await press(dictation);
        windowAt(-1).emit("hide");
        expect(windowAt(-1).showInactive).not.toHaveBeenCalled();

        await press(dictation);
        windowAt(-1).emit("blur");
        windowAt(-1).emit("hide");
        expect(windowAt(-1).showInactive).toHaveBeenCalledOnce();
        expect(dictation.probe.state()).toBe("recording");
    });
});

describe("the end of a locked recording", () => {
    it.each(["suspend", "lock-screen", "user-did-resign-active"])("comes with the system's %s", async (event) => {
        const window = await lock(await start("darwin"));

        fake.power.get(event)?.();
        expect(window.sent.at(-1)).toBe(DICTATION_EVENT.stop);
    });

    it("comes with a locked screen on Linux, which is asked for", async () => {
        const window = await lock(await start("linux"));

        await vi.advanceTimersByTimeAsync(5000);
        expect(window.sent).not.toContain(DICTATION_EVENT.stop);

        // Sound goes on: this is not the end of a silent microphone.
        fake.ipc.get(DICTATION_CHANNEL.audio)?.(senderOf(window), new Uint8Array(32_000));
        fake.idleState = "locked";
        await vi.advanceTimersByTimeAsync(5000);
        expect(window.sent.at(-1)).toBe(DICTATION_EVENT.stop);
    });

    it("comes with a crash of the page", async () => {
        const dictation = await start("darwin");
        const window = await lock(dictation);

        window.webContents.emit("render-process-gone");
        expect(dictation.probe.state()).toBe("transcribing");
    });

    it("keeps the window for the wait when the page let go of the microphone, and destroys it when the page does not answer", async () => {
        const dictation = await start("darwin");
        const answering = await lock(dictation);

        dictation.finish();
        fake.ipc.get(DICTATION_CHANNEL.ended)?.(senderOf(answering));
        await vi.advanceTimersByTimeAsync(2000);
        expect(answering.sent.at(-1)).toBe(DICTATION_EVENT.transcribing);
        expect(answering.destroyed).toBe(false);

        dictation.cancel();
        await vi.advanceTimersByTimeAsync(2000);

        const silent = await lock(dictation);

        dictation.finish();
        await vi.advanceTimersByTimeAsync(1499);
        expect(silent.destroyed).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(silent.destroyed).toBe(true);
        expect(silent.sent).not.toContain(DICTATION_EVENT.transcribing);
        expect(dictation.probe.state()).toBe("transcribing");
    });
});

describe("the text of a dictation", () => {
    it.each([
        ["goes to the chat of the account it was spoken in", "somebody", ["my words"], []],
        ["goes to the clipboard when another account signed in meanwhile", "somebody else", [], ["my words"]],
    ])("%s", async (_name, accountAtEnd, drafts, copied) => {
        const dictation = await start("darwin");

        fake.text = "my words";

        const window = await lock(dictation);

        fake.account = accountAtEnd;
        dictation.finish();
        fake.ipc.get(DICTATION_CHANNEL.ended)?.(senderOf(window));
        await vi.advanceTimersByTimeAsync(100);

        expect(dictation.probe.outcome()).toBe("inserted");
        expect([fake.drafts, fake.copied]).toStrictEqual([drafts, copied]);
    });
});
