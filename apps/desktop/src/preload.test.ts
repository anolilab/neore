/**
 * The site preload's menu-command subscription, with `electron` mocked: the main process is told when the page starts
 * listening and when its last subscriber leaves.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";

import { CAPABILITIES_ARG, CHANNEL, SITE_ORIGIN_ARG } from "./channels.js";

const SITE = "http://localhost:5173";

const electron = vi.hoisted(() => {
    return {
        exposed: {} as Record<string, unknown>,
        invoked: [] as { channel: string; payload: unknown }[],
        listeners: new Map<string, Set<unknown>>(),
        sent: [] as string[],
    };
});

vi.mock("electron", () => {
    return {
        contextBridge: {
            exposeInMainWorld: (key: string, api: unknown) => {
                electron.exposed[key] = api;
            },
        },
        ipcRenderer: {
            invoke: (channel: string, payload?: unknown) => {
                electron.invoked.push({ channel, payload });

                return Promise.resolve();
            },
            on: (channel: string, listener: unknown) => {
                const set = electron.listeners.get(channel) ?? new Set();

                set.add(listener);
                electron.listeners.set(channel, set);
            },
            removeListener: (channel: string, listener: unknown) => {
                electron.listeners.get(channel)?.delete(listener);
            },
            send: (channel: string) => {
                electron.sent.push(channel);
            },
        },
    };
});

type Subscribe = (handler: (command: string) => void) => () => void;

const onMenuCommand = (): Subscribe => (electron.exposed.neoreNative as { onMenuCommand: Subscribe }).onMenuCommand;
const menuListeners = (): number => electron.listeners.get(CHANNEL.menuCommand)?.size ?? 0;

describe("onMenuCommand", () => {
    beforeAll(async () => {
        process.argv.push(`${SITE_ORIGIN_ARG}${SITE}`, `${CAPABILITIES_ARG}menu-commands,wake`);
        vi.stubGlobal("document", { location: { origin: SITE } });

        await import("./preload.js");
    });

    it("says ready on each subscribe, and unready only when the last subscriber leaves, once", () => {
        const first = onMenuCommand()(() => {});
        const second = onMenuCommand()(() => {});

        expect(electron.sent).toStrictEqual([CHANNEL.menuCommandsReady, CHANNEL.menuCommandsReady]);
        expect(menuListeners()).toBe(2);

        first();
        first();
        expect(electron.sent).toStrictEqual([CHANNEL.menuCommandsReady, CHANNEL.menuCommandsReady]);
        expect(menuListeners()).toBe(1);

        second();
        expect(electron.sent).toStrictEqual([CHANNEL.menuCommandsReady, CHANNEL.menuCommandsReady, CHANNEL.menuCommandsUnready]);
        expect(menuListeners()).toBe(0);

        onMenuCommand()(() => {});
        expect(electron.sent.at(-1)).toBe(CHANNEL.menuCommandsReady);
    });
});

describe("onWake", () => {
    const onWake = () => (electron.exposed.neoreNative as { onWake?: (handler: () => void) => () => void }).onWake;

    it("calls the handler with nothing for each wake, and stops when unsubscribed", () => {
        const handler = vi.fn();
        const stop = onWake()?.(handler);

        expect(electron.listeners.get(CHANNEL.wake)?.size).toBe(1);

        const [listener] = [...(electron.listeners.get(CHANNEL.wake) ?? [])] as ((event: unknown, payload: unknown) => void)[];

        listener?.({}, "anything the sender adds");

        expect(handler).toHaveBeenCalledExactlyOnceWith();

        stop?.();
        expect(electron.listeners.get(CHANNEL.wake)?.size).toBe(0);
    });

    it("is not exposed by a shell that does not advertise `wake`", async () => {
        const argument = process.argv.findIndex((value) => value.startsWith(CAPABILITIES_ARG));
        const kept = process.argv[argument] as string;

        process.argv[argument] = `${CAPABILITIES_ARG}menu-commands`;
        vi.resetModules();
        await import("./preload.js");
        process.argv[argument] = kept;

        expect(onWake()).toBeUndefined();
    });
});

describe("notify", () => {
    const native = () =>
        electron.exposed.neoreNative as {
            notify: (title: string, body?: string, options?: { alwaysShow?: boolean; dedupeKey?: string; path?: string; tag?: string }) => Promise<void>;
            onNavigate: (handler: () => void) => () => void;
            takePendingNavigate: () => Promise<string | undefined>;
        };

    it("sends the path, dedupe key and alwaysShow along, and nothing of them without options", async () => {
        electron.invoked.length = 0;

        await native().notify("Reply ready", "done");
        await native().notify("A question is waiting for you", "Chat", { alwaysShow: true, dedupeKey: "n1", path: "/chat/abc" });

        expect(electron.invoked).toStrictEqual([
            {
                channel: CHANNEL.notify,
                payload: { alwaysShow: undefined, body: "done", dedupeKey: undefined, path: undefined, tag: undefined, title: "Reply ready" },
            },
            {
                channel: CHANNEL.notify,
                payload: {
                    alwaysShow: true,
                    body: "Chat",
                    dedupeKey: "n1",
                    path: "/chat/abc",
                    tag: undefined,
                    title: "A question is waiting for you",
                },
            },
        ]);
    });

    it("still relays the legacy `tag`, next to `dedupeKey` when a call carries both", async () => {
        electron.invoked.length = 0;

        await native().notify("Old page", undefined, { tag: "n1" });
        await native().notify("Both", undefined, { dedupeKey: "n2", tag: "n2" });

        expect(electron.invoked.map((call) => (call.payload as { dedupeKey?: string; tag?: string }))).toStrictEqual([
            expect.objectContaining({ dedupeKey: undefined, tag: "n1" }),
            expect.objectContaining({ dedupeKey: "n2", tag: "n2" }),
        ]);
    });

    it("subscribes to the navigate event and takes the held path", async () => {
        const stop = native().onNavigate(() => {});

        expect(electron.listeners.get(CHANNEL.navigate)?.size).toBe(1);

        stop();
        expect(electron.listeners.get(CHANNEL.navigate)?.size).toBe(0);

        electron.invoked.length = 0;
        await native().takePendingNavigate();

        expect(electron.invoked).toStrictEqual([{ channel: CHANNEL.takePendingNavigate, payload: undefined }]);
    });
});
