/**
 * What the site preload hands the page for its own questions to this computer (`hostLocal`): each member only with its own
 * capability, and nothing at all without either. `electron` is mocked; the preload is loaded again for each set of capabilities.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CAPABILITIES_ARG, SITE_ORIGIN_ARG } from "./channels.js";
import { DEVICE_CHANNEL } from "./device/channels.js";

const SITE = "http://localhost:5173";

const electron = vi.hoisted(() => {
    return {
        exposed: {} as Record<string, unknown>,
        invoked: [] as { channel: string; payload: unknown }[],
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
            on: () => {},
            removeListener: () => {},
            send: () => {},
        },
    };
});

interface Exposed {
    hostLocal?: { hostFiles?: (request: unknown) => Promise<unknown>; mcpImport?: (request: unknown) => Promise<unknown> };
}

const load = async (capabilities: string): Promise<Exposed> => {
    vi.resetModules();
    // The preload reads the first matching argument: a load after another one starts from the original list.
    process.argv.length = argvLength;
    electron.exposed = {};
    electron.invoked = [];
    process.argv.push(`${SITE_ORIGIN_ARG}${SITE}`, `${CAPABILITIES_ARG}${capabilities}`);
    vi.stubGlobal("document", { location: { origin: SITE } });
    await import("./preload.js");

    return electron.exposed.neoreNative as Exposed;
};

let argvLength = 0;

beforeEach(() => {
    argvLength = process.argv.length;
});

afterEach(() => {
    process.argv.length = argvLength;
    vi.unstubAllGlobals();
});

describe("hostLocal", () => {
    it("has the files question only with the `host-files` capability, and sends it on its own channel", async () => {
        const native = await load("device,host-files");
        const request = { op: "read", rel: "a.ts", ticket: { payload: "{}", signature: "s" } };

        expect(native.hostLocal?.mcpImport).toBeUndefined();

        await native.hostLocal?.hostFiles?.(request);
        expect(electron.invoked).toStrictEqual([{ channel: DEVICE_CHANNEL.hostFiles, payload: request }]);
    });

    it("has the MCP question only with the `mcp-import` capability", async () => {
        const native = await load("device,mcp-import");

        expect(native.hostLocal?.hostFiles).toBeUndefined();
        expect(typeof native.hostLocal?.mcpImport).toBe("function");
    });

    it("has no `hostLocal` at all with neither", async () => {
        const neither = await load("device,notifications");

        expect(neither.hostLocal).toBeUndefined();
    });
});
