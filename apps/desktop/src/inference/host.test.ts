import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { InferenceHost } from "./host";
import { RequestLog } from "./log";
import { InferenceServers } from "./registry";
import { handleInferenceRequest } from "./requests";
import type { TestServer } from "./testing";
import { routes, startServer } from "./testing";

const SITE = "https://neore.test";

let folder: string;
let upstream: TestServer;
const hosts: InferenceHost[] = [];

const start = () => {
    const servers = new InferenceServers({
        confirm: async () => true,
        file: path.join(folder, "servers.json"),
        interfaces: () => {
            return {};
        },
        onChange: () => undefined,
        vault: { decrypt: String, encrypt: String, isAvailable: () => true },
    });
    const log = new RequestLog(path.join(folder, "log.json"));
    const host = new InferenceHost({
        links: { agents: () => [], file: path.join(folder, "links.json"), piFolder: path.join(folder, "pi") },
        log,
        servers,
        siteOrigin: SITE,
    });

    hosts.push(host);

    return { host, log, servers };
};

/** A model list asked as Neore's page would. `fetch` in Node sets no Origin of its own. */
const models = async (url: string): Promise<number | "closed"> => {
    try {
        const response = await fetch(`${url}/models`, { headers: { origin: SITE } });

        await response.body?.cancel();

        return response.status;
    } catch {
        return "closed";
    }
};

beforeEach(async () => {
    folder = mkdtempSync(path.join(tmpdir(), "neore-host-"));
    upstream = await startServer(routes({ "/v1/models": { data: [{ id: "llama" }] } }));
});

afterEach(async () => {
    for (const host of hosts) {
        host.close();
    }

    hosts.length = 0;

    await upstream.close();
    rmSync(folder, { force: true, recursive: true });
});

describe(InferenceHost, () => {
    it("opens no address and names no server until both switches are on, and closes it when one goes off", async () => {
        const parts = start();
        const { host } = parts;

        await handleInferenceRequest(parts, { action: "enable", enabled: true });
        await handleInferenceRequest(parts, { action: "add", server: { address: upstream.baseUrl, name: "box" } });
        await expect(host.chatServers()).resolves.toBeNull();

        const view = await handleInferenceRequest(parts, { action: "chats", enabled: true });
        const offered = await host.chatServers();
        const base = `${String(offered?.origin)}/s/${String(view.servers[0]?.id)}/v1`;

        expect(offered?.servers).toStrictEqual([{ id: view.servers[0]?.id, models: ["llama"], name: "box" }]);
        expect(JSON.stringify(offered)).not.toContain(String(upstream.port));
        await expect(models(base)).resolves.toBe(200);

        await handleInferenceRequest(parts, { action: "enable", enabled: false });
        await expect(models(base)).resolves.toBe("closed");
        await expect(host.chatServers()).resolves.toBeNull();
    });

    it("keeps its address over a restart, so an endpoint saved in the account still works", async () => {
        const parts = start();

        await handleInferenceRequest(parts, { action: "enable", enabled: true });
        await handleInferenceRequest(parts, { action: "chats", enabled: true });

        const before = await parts.host.chatServers();

        parts.host.close();

        const after = await start().host.chatServers();

        expect(after?.origin).toBe(before?.origin);
    });

    it("forgets a removed server as another one's fallback", async () => {
        const parts = start();

        await handleInferenceRequest(parts, { action: "enable", enabled: true });
        await handleInferenceRequest(parts, { action: "add", server: { address: upstream.baseUrl, name: "a" } });

        const { servers } = await handleInferenceRequest(parts, { action: "add", server: { address: "127.0.0.1:1", name: "b" } });
        const [a, b] = servers.map(({ id }) => id);

        await handleInferenceRequest(parts, { action: "update", change: { fallbackId: b }, id: String(a) });
        expect(parts.servers.fallbackOf(String(a))).toBe(b);
        await expect(handleInferenceRequest(parts, { action: "update", change: { fallbackId: a }, id: String(a) })).rejects.toThrow("another server");
        await handleInferenceRequest(parts, { action: "remove", id: String(b) });
        expect(parts.servers.view().servers[0]).not.toHaveProperty("fallbackId");
    });
});
