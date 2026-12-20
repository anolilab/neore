/**
 * The site preload's folder opener, with `electron` mocked: it exists only with the `open-folder` capability, and it passes the
 * three ids through and nothing else, whatever the page hands it.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";

import { CAPABILITIES_ARG, CHANNEL, SITE_ORIGIN_ARG } from "./channels.js";

const SITE = "http://localhost:5173";

const electron = vi.hoisted(() => {
    return { exposed: {} as Record<string, unknown>, invoked: [] as { channel: string; payload: unknown }[] };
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
            on: () => {},
            removeListener: () => {},
            send: () => {},
        },
    };
});

interface OpenFolderBridge {
    listOpenTargets?: (request: { deviceId: string }) => Promise<unknown>;
    openFolder?: (request: { deviceId: string; folderId: string; target: string }) => Promise<unknown>;
}

const bridge = (): OpenFolderBridge => electron.exposed.neoreNative as OpenFolderBridge;

describe("the open-folder preload methods", () => {
    beforeAll(async () => {
        process.argv.push(`${SITE_ORIGIN_ARG}${SITE}`, `${CAPABILITIES_ARG}open-folder,notifications`);
        vi.stubGlobal("document", { location: { origin: SITE } });

        await import("./preload.js");
    });

    it("sends the three ids and drops anything else the page adds", async () => {
        await bridge().openFolder?.({ deviceId: "d1", folderId: "a1".repeat(8), path: "/etc", program: "calc.exe", target: "vscode" } as never);

        expect(electron.invoked.at(-1)).toStrictEqual({
            channel: CHANNEL.openFolder,
            payload: { deviceId: "d1", folderId: "a1".repeat(8), target: "vscode" },
        });
    });

    it("lists targets by the computer's id alone", async () => {
        await bridge().listOpenTargets?.({ deviceId: "d1", path: "/etc" } as never);

        expect(electron.invoked.at(-1)).toStrictEqual({ channel: CHANNEL.listOpenTargets, payload: { deviceId: "d1" } });
    });
});

describe("a preload without the capability", () => {
    it("exposes neither method", async () => {
        vi.resetModules();
        electron.exposed = {};
        // The site the preload trusts is set here, not left to the other suite's `beforeAll`: this test must pass run alone.
        process.argv = process.argv.filter((value) => !value.startsWith(CAPABILITIES_ARG) && !value.startsWith(SITE_ORIGIN_ARG));
        process.argv.push(`${SITE_ORIGIN_ARG}${SITE}`, `${CAPABILITIES_ARG}notifications`);
        vi.stubGlobal("document", { location: { origin: SITE } });

        await import("./preload.js");

        expect(bridge()).toBeDefined();
        expect(bridge().openFolder).toBeUndefined();
        expect(bridge().listOpenTargets).toBeUndefined();
    });
});
