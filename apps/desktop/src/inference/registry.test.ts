/* eslint-disable sonarjs/no-clear-text-protocols, sonarjs/no-hardcoded-ip -- addresses on a private network are what is under test */
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ServerEndpoint } from "./client";
import type { FoundServer } from "./find";
import type { ServerProbe } from "./probe";
import type { InferenceServersOptions } from "./registry";
import { FRESH_MS, InferenceServers } from "./registry";

let folder: string;
let clock: number;

const probeOf = (models: string[], overrides: Partial<ServerProbe> = {}): ServerProbe => {
    return {
        checkedAt: clock,
        kind: "Ollama",
        models: models.map((id) => {
            return { id };
        }),
        state: models.length === 0 ? "empty" : "ready",
        ...overrides,
    };
};

const setup = (overrides: Partial<InferenceServersOptions> = {}) => {
    const confirm = vi.fn(async () => true);
    const probe = vi.fn(async (_endpoint: ServerEndpoint) => probeOf(["llama3.2:3b"]));
    const file = path.join(folder, "inference-servers.json");
    const servers = new InferenceServers({
        confirm,
        file,
        interfaces: () => {
            return { en0: [{ address: "192.168.1.7", cidr: null, family: "IPv4", internal: false, mac: "", netmask: "" }] };
        },
        now: () => clock,
        onChange: () => undefined,
        probe,
        vault: { decrypt: (sealed) => sealed.slice("sealed:".length), encrypt: (key) => `sealed:${key}`, isAvailable: () => true },
        ...overrides,
    });

    return { confirm, file, probe, servers };
};

const enabled = (overrides: Partial<InferenceServersOptions> = {}) => {
    const built = setup(overrides);

    built.servers.setEnabled(true);

    return built;
};

beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), "neore-inference-"));
    clock = 1000;
});

afterEach(() => {
    rmSync(folder, { force: true, recursive: true });
});

describe(InferenceServers, () => {
    it("is off until the person turns it on, and then asks, searches and adds nothing", async () => {
        const { confirm, probe, servers } = setup();

        expect(servers.view().enabled).toBe(false);
        await expect(servers.add({ address: "192.168.1.20:11434", name: "" })).rejects.toThrow("turn inference servers on");
        await expect(servers.find()).rejects.toThrow("turn inference servers on");
        await servers.refresh();
        expect(probe).not.toHaveBeenCalled();
        expect(confirm).not.toHaveBeenCalled();
    });

    it("keeps a server with its key sealed, in a file only this account reads, and finds both after a restart", async () => {
        const { file, probe, servers } = enabled();
        const id = await servers.add({ address: "192.168.1.20:11434", key: "secret-key", name: " GPU\nbox " });

        expect(probe).toHaveBeenCalledWith({ baseUrl: "http://192.168.1.20:11434/v1", key: "secret-key" }, expect.anything());
        expect(servers.view().servers).toMatchObject([{ hasKey: true, isFresh: true, name: "GPU box", probe: { state: "ready" } }]);
        expect(JSON.stringify(servers.view())).not.toContain("secret-key");
        expect(readFileSync(file, "utf8")).not.toContain('"secret-key"');
        // eslint-disable-next-line no-bitwise -- the permission bits
        expect(statSync(file).mode & 0o777).toBe(0o600);
        expect(setup().servers.endpointOf(id)).toStrictEqual({ baseUrl: "http://192.168.1.20:11434/v1", key: "secret-key" });
    });

    it("gives no address or key to anyone while it is off, and has both again when turned on", async () => {
        const { servers } = enabled();
        const id = await servers.add({ address: "192.168.1.20:11434", key: "k", name: "" });

        servers.setEnabled(false);
        expect(servers.endpointOf(id)).toBeUndefined();
        await expect(servers.probeOf(id)).resolves.toBeUndefined();
        servers.setEnabled(true);
        expect(servers.endpointOf(id)).toMatchObject({ key: "k" });
    });

    it("refuses a key where the system has no secret storage", async () => {
        const { servers } = enabled({ vault: { decrypt: String, encrypt: String, isAvailable: () => false } });

        await expect(servers.add({ address: "192.168.1.20:1234", key: "k", name: "" })).rejects.toThrow("no secret storage");
        expect(servers.view().servers).toHaveLength(0);
    });

    it("sends a kept key to a new address only after the person agrees", async () => {
        const { confirm, servers } = enabled();
        const id = await servers.add({ address: "192.168.1.20:11434", key: "k", name: "box" });

        confirm.mockResolvedValueOnce(false);
        await servers.update(id, { address: "192.168.1.30:11434" });
        expect(servers.endpointOf(id)?.baseUrl).toBe("http://192.168.1.20:11434/v1");

        await servers.update(id, { address: "192.168.1.30:11434" });
        expect(servers.endpointOf(id)).toStrictEqual({ baseUrl: "http://192.168.1.30:11434/v1", key: "k" });
        await servers.update(id, { key: "" });
        expect(servers.view().servers[0]?.hasKey).toBe(false);
    });

    it("never names a server after its address: the site learns the name", async () => {
        const { servers } = enabled();

        await servers.add({ address: "192.168.1.20:11434", name: "" });
        await servers.add({ address: "gpu-box.local:8000", name: " " });
        expect(servers.view().servers.map(({ name }) => name)).toStrictEqual(["Model server 1", "Model server 2"]);
    });

    it("keeps a key that was replaced while the question about the old one was open", async () => {
        const { confirm, servers } = enabled();
        const id = await servers.add({ address: "192.168.1.20:11434", key: "old", name: "box" });

        confirm.mockImplementationOnce(async () => {
            await servers.update(id, { key: "new" });

            return true;
        });
        await servers.update(id, { address: "192.168.1.30:11434" });
        expect(servers.endpointOf(id)).toStrictEqual({ baseUrl: "http://192.168.1.30:11434/v1", key: "new" });
    });

    it("asks again once an answer is old, once for several questions at a time", async () => {
        const { probe, servers } = enabled();
        const id = await servers.add({ address: "192.168.1.20:11434", name: "" });

        await servers.probeOf(id);
        expect(probe).toHaveBeenCalledTimes(1);
        clock += FRESH_MS;
        expect(servers.view().servers[0]?.isFresh).toBe(false);
        await Promise.all([servers.probeOf(id), servers.probeOf(id), servers.refresh(id)]);
        expect(probe).toHaveBeenCalledTimes(2);
    });

    it("drops the answer of an address the server has left since", async () => {
        let answerLate: ((probe: ServerProbe) => void) | undefined;
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the desktop's tsconfig `lib` does not have it
        const late = new Promise<ServerProbe>((resolve) => {
            answerLate = resolve;
        });
        const { probe, servers } = enabled();
        const id = await servers.add({ address: "192.168.1.20:11434", name: "" });

        probe.mockReturnValueOnce(late);

        const old = servers.refresh(id);

        probe.mockResolvedValueOnce(probeOf(["qwen3:8b"]));
        await servers.update(id, { address: "192.168.1.30:11434" });
        answerLate?.(probeOf([], { state: "down" }));
        await old;

        expect(servers.view().servers[0]?.probe).toMatchObject({ models: [{ id: "qwen3:8b" }], state: "ready" });
    });

    it("searches only the networks the person agreed to, and recognises a lost server by its model", async () => {
        const find = vi.fn(async (): Promise<FoundServer[]> => [
            { baseUrl: "http://192.168.1.35:9000/v1", models: ["llama3.2:3b"], needsKey: false },
            { baseUrl: "http://192.168.1.40:9000/v1", models: ["other"], needsKey: false },
        ]);
        const { confirm, servers } = enabled({ find });
        const serverId = await servers.add({ address: "192.168.1.20:9000", name: "box" });

        confirm.mockResolvedValueOnce(false);
        // eslint-disable-next-line unicorn/no-array-callback-reference -- the registry's own search, not an array's
        await expect(servers.find(serverId)).resolves.toBeNull();
        expect(find).not.toHaveBeenCalled();
        // eslint-disable-next-line unicorn/no-array-callback-reference -- see above
        await expect(servers.find(serverId)).resolves.toMatchObject([{ known: { id: serverId, name: "box" } }, { baseUrl: "http://192.168.1.40:9000/v1" }]);
        expect(confirm).toHaveBeenLastCalledWith(expect.objectContaining({ detail: expect.stringContaining("192.168.1.0/24") as string }));
        expect(find).toHaveBeenCalledWith(expect.objectContaining({ ports: [9000] }));
    });

    it("starts off from a damaged file instead of failing", () => {
        writeFileSync(path.join(folder, "inference-servers.json"), '{"enabled": true, "servers": [{"id": 1}');
        expect(setup().servers.view()).toMatchObject({ enabled: false, servers: [] });
    });
});
