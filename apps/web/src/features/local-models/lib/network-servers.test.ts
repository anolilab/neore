/* eslint-disable sonarjs/no-clear-text-protocols -- loopback and private addresses are what is under test */
import { afterEach, describe, expect, it, vi } from "vitest";

import { currentBaseUrl, endpointKey, isNetworkServer, liveBaseUrl, offeredNetworkServers } from "./network-servers";

const ID = "3f2b8c1e-1111-4222-8333-444455556666";
const SAVED = `http://127.0.0.1:50001/s/${ID}/v1`;

const install = (answer: unknown, capabilities = ["inference-servers"]) => {
    vi.stubGlobal("neoreNative", {
        capabilities,
        hostLocal: { inferenceServers: async () => answer },
        notify: vi.fn(),
        onCompose: vi.fn(),
        takePendingCompose: vi.fn(),
    });
};

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("a saved network server", () => {
    it("follows the app to its new address, and no other endpoint does", () => {
        expect(currentBaseUrl(SAVED, "http://127.0.0.1:50002")).toBe(`http://127.0.0.1:50002/s/${ID}/v1`);
        expect(currentBaseUrl(SAVED, undefined)).toBe(SAVED);
        expect(currentBaseUrl("http://localhost:11434/v1", "http://127.0.0.1:50002")).toBe("http://localhost:11434/v1");
        expect(isNetworkServer("http://localhost:11434/v1")).toBe(false);
        expect(isNetworkServer("not a url")).toBe(false);
    });

    it("is the same endpoint on another port", () => {
        expect(endpointKey(SAVED)).toBe(endpointKey(`http://127.0.0.1:50002/s/${ID}/v1`));
        expect(endpointKey("http://127.0.0.1:1234/v1")).toBe(endpointKey("http://localhost:1234/v1"));
        expect(endpointKey("http://localhost:1234/v1")).not.toBe(endpointKey("http://localhost:11434/v1"));
    });
});

describe(liveBaseUrl, () => {
    it("is where the app answers now, and nothing when it does not: never the saved port", async () => {
        install({ origin: "http://127.0.0.1:50002", servers: [] });
        await expect(liveBaseUrl(SAVED)).resolves.toBe(`http://127.0.0.1:50002/s/${ID}/v1`);
        install(null);
        await expect(liveBaseUrl(SAVED)).resolves.toBeUndefined();
        vi.unstubAllGlobals();
        await expect(liveBaseUrl(SAVED)).resolves.toBeUndefined();
    });
});

describe(offeredNetworkServers, () => {
    const servers = [{ id: ID, models: ["llama", 1], name: "GPU box" }];

    it("lists what the app offers under its loopback address", async () => {
        install({ origin: "http://127.0.0.1:50001", servers: [...servers, { id: 1 }] });
        await expect(offeredNetworkServers()).resolves.toStrictEqual([{ baseUrl: SAVED, models: ["llama"], name: "GPU box" }]);
    });

    it.each([
        ["an address that is not this computer", { origin: "http://192.168.1.2:80", servers }],
        ["an address with a path behind it", { origin: "https://127.0.0.1:80@evil.test", servers }],
        ["nothing, while the person offers none", null],
    ])("takes no server from %s", async (_label, answer) => {
        install(answer);
        await expect(offeredNetworkServers()).resolves.toStrictEqual([]);
    });

    it("does not ask a shell that cannot offer any", async () => {
        install({ origin: "http://127.0.0.1:50001", servers }, []);
        await expect(offeredNetworkServers()).resolves.toStrictEqual([]);
    });
});
