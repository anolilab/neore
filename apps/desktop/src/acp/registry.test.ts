/* eslint-disable sonarjs/no-hardcoded-ip -- the addresses are the cases */
import { describe, expect, it, vi } from "vitest";

import { REGISTRY_FIXTURE, SHA } from "./fixtures/registry";
import { isPrivateHost } from "./private-host";
import { AgentRegistry, archiveFormat, fetchHttps, parseRegistry, platformKey, REGISTRY_URL, resolveInstall } from "./registry";

const jsonResponse = (body: unknown, init: ResponseInit = {}): Response => Response.json(body, { headers: { "content-type": "application/json" }, ...init });

describe("registry format", () => {
    it("keeps the entries that match the schema and drops the rest", () => {
        expect(parseRegistry(REGISTRY_FIXTURE).map((agent) => agent.id)).toEqual(["amp-acp", "cortex-code", "thing"]);
    });

    it("names the publisher from authors, else from the repository owner, else says it is unknown", () => {
        const [amp, cortex, thing] = parseRegistry(REGISTRY_FIXTURE);

        expect(amp.publisher).toBe("Ada Lovelace, Grace Hopper");
        expect(cortex.publisher).toBe("snowflake");
        expect(thing.publisher).toBe("unknown publisher");
    });

    it("refuses a file that is not a registry", () => {
        // Two entries that share an id cannot be told apart at install time, so neither is offered.
        const twin = { description: "x", distribution: { binary: {} }, id: "twin", license: "MIT", name: "Twin", version: "1.0.0" };

        expect(parseRegistry({ agents: [twin, { ...twin, name: "Twin again" }, { ...twin, id: "solo" }] }).map((agent) => agent.id)).toEqual(["solo"]);
        expect(() => parseRegistry({ agents: "no" })).toThrow("format Neore does not know");
        expect(() => parseRegistry(null)).toThrow("format Neore does not know");
    });

    it("maps this machine to the registry's platform keys", () => {
        expect(platformKey("darwin", "arm64")).toBe("darwin-aarch64");
        expect(platformKey("linux", "x64")).toBe("linux-x86_64");
        expect(platformKey("win32", "x64")).toBe("windows-x86_64");
        expect(platformKey("freebsd", "x64")).toBeUndefined();
        expect(platformKey("linux", "ia32")).toBeUndefined();
    });

    it("tells the download formats apart by the URL path", () => {
        expect(archiveFormat("https://x.test/a.tar.gz?token=1")).toBe("tar.gz");
        expect(archiveFormat("https://x.test/a.TGZ")).toBe("tar.gz");
        expect(archiveFormat("https://x.test/a.zip")).toBe("zip");
        expect(archiveFormat("https://x.test/agent-linux")).toBe("raw");
        expect(archiveFormat("https://x.test/a%2Ezip")).toBe("zip");
        expect(archiveFormat("https://x.test/a%2Etar%2Egz")).toBe("tar.gz");
        expect(archiveFormat("https://x.test/a.tar.bz2")).toBeUndefined();
        expect(archiveFormat("https://x.test/a.dmg")).toBeUndefined();
    });
});

describe("what can be installed", () => {
    const [amp, cortex, thing] = parseRegistry(REGISTRY_FIXTURE);

    it("needs a binary for this platform with a published checksum over https", () => {
        const resolved = resolveInstall(amp, "linux-x86_64");

        expect(resolved).toMatchObject({ format: "zip", sha256: SHA });
        expect(resolveInstall(amp, "darwin-aarch64")).toMatchObject({ format: "tar.gz", sha256: SHA });
        expect(resolveInstall(amp, "windows-aarch64")).toMatch("No download for this platform");
        expect(resolveInstall(cortex, "darwin-aarch64")).toMatch("no checksum");
        expect(resolveInstall(thing, "darwin-aarch64")).toMatchObject({ kind: "npm", name: "thing", version: "1.0.0" });
        expect(resolveInstall(amp, "windows-x86_64")).toMatch("cannot unpack");
        expect(resolveInstall(amp, undefined)).toMatch("not supported");
    });

    it("lists an entry the core would refuse as not installable, with the reason", () => {
        const target = amp.binary["linux-x86_64"];
        const variant = (change: Partial<typeof target>, agent: Partial<typeof amp> = {}) => resolveInstall({ ...amp, ...agent, binary: { "linux-x86_64": { ...target, ...change } } }, "linux-x86_64");

        expect(variant({})).toMatchObject({ format: "zip" });
        expect(variant({}, { version: "latest" })).toMatch("plain version number");
        expect(variant({}, { version: "1..2" })).toMatch("plain version number");
        expect(variant({}, { publisher: "x".repeat(201) })).toMatch("publisher");
        expect(variant({ args: [..."a".repeat(51)] })).toMatch("arguments");
        expect(variant({ args: ["x".repeat(1001)] })).toMatch("arguments");
        expect(variant({ cmd: "../agent" })).toMatch("inside the download");
        expect(variant({ cmd: "/bin/sh" })).toMatch("inside the download");
        expect(variant({ cmd: String.raw`C:\agent.exe` })).toMatch("inside the download");
        expect(variant({ archive: `https://example.com/${"a".repeat(1000)}.zip` })).toMatch("too long");

        for (const name of ["NODE_OPTIONS", "path", "NEORE_X", "ld_preload", "1BAD", "has space"]) {
            expect(variant({ env: { [name]: "x" } }), name).toMatch(`It sets ${name}`);
        }

        expect(variant({ env: { DEMO_MODE: "x".repeat(8 * 1024 + 1) } })).toMatch("It sets DEMO_MODE");
        expect(variant({ env: { DEMO_MODE: "acp" } })).toMatchObject({ format: "zip" });

        const raw = { archive: "https://example.com/tool", cmd: "bin/tool" };

        expect(variant(raw)).toMatch("inside the download");
        expect(variant({ ...raw, cmd: "./tool" })).toMatchObject({ format: "raw" });
    });

    it("refuses a download that is not https", () => {
        const plain = { ...amp, binary: { "linux-x86_64": { ...amp.binary["linux-x86_64"], archive: "http://example.com/a.zip" } } }; // eslint-disable-line unicorn/prefer-https -- the case under test

        expect(resolveInstall(plain, "linux-x86_64")).toMatch("not served over https");
    });
});

describe("npm agents", () => {
    const thing = parseRegistry(REGISTRY_FIXTURE)[2];
    const withNpx = (npx: Partial<NonNullable<typeof thing.npx>>, agent: Partial<typeof thing> = {}) => resolveInstall({ ...thing, ...agent, npx: { args: [], env: {}, package: "thing@1.0.0", ...npx } }, "linux-x86_64");

    it("pins an npx entry at the exact version it names, scoped names included", () => {
        expect(withNpx({})).toMatchObject({ args: [], kind: "npm", name: "thing", version: "1.0.0" });
        expect(withNpx({ package: "@acme/agent-cli@2.3.4-beta.1" })).toMatchObject({ name: "@acme/agent-cli", version: "2.3.4-beta.1" });
        expect(withNpx({ args: ["--acp"], env: { DEMO_MODE: "acp" } })).toMatchObject({ args: ["--acp"], env: { DEMO_MODE: "acp" } });
    });

    it("refuses a package that names no exact version, so nothing is resolved on the day it runs", () => {
        for (const spec of ["thing", "thing@latest", "thing@^1.0.0", "thing@1", "thing@>=1.0.0", "@acme/agent", "thing@1..2", "../x@1.0.0", "Thing@1.0.0"]) {
            expect(withNpx({ package: spec }), spec).toMatch("exact version");
        }
    });

    it("refuses what the core would refuse after the person has confirmed", () => {
        expect(withNpx({ package: "thing-Cli@1.0.0" })).toMatch("exact version");
        expect(withNpx({ package: "@Acme/thing@1.0.0" })).toMatch("exact version");
        expect(withNpx({ package: `thing@1.0.0-${"a".repeat(35)}` })).toMatch("exact version");
        expect(withNpx({ package: `thing@1.0.0-${"a".repeat(34)}` })).toMatchObject({ kind: "npm" });
        expect(withNpx({ args: "-v ".repeat(49).trim().split(" ") })).toMatchObject({ kind: "npm" });
        expect(withNpx({ args: "-v ".repeat(50).trim().split(" ") })).toMatch("49 arguments");
    });

    it("bounds all of an entry's variables together, as the core does", () => {
        const variables = (count: number, size: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`V${String(index)}`, "x".repeat(size)]));

        expect(withNpx({ env: variables(50, 1) })).toMatchObject({ kind: "npm" });
        expect(withNpx({ env: variables(51, 1) })).toMatch("variables are longer");
        expect(withNpx({ env: variables(5, 8000) })).toMatch("variables are longer");
    });

    it("applies the same limits to its arguments and variables as to a download", () => {
        expect(withNpx({ env: { NODE_OPTIONS: "--require x" } })).toMatch("It sets NODE_OPTIONS");
        expect(withNpx({ args: ["x".repeat(1001)] })).toMatch("arguments");
        expect(withNpx({}, { publisher: "x".repeat(201) })).toMatch("publisher");
    });

    it("prefers a verifiable binary download, and falls back to npm when the binary has no checksum or platform", () => {
        const [amp, cortex] = parseRegistry(REGISTRY_FIXTURE);
        const npx = { args: [], env: {}, package: "thing@1.0.0" };

        expect(resolveInstall({ ...amp, npx }, "linux-x86_64")).toMatchObject({ kind: "binary" });
        expect(resolveInstall({ ...amp, npx }, "linux-riscv64")).toMatchObject({ kind: "npm" });
        expect(resolveInstall({ ...cortex, npx }, "darwin-aarch64")).toMatchObject({ kind: "npm" });
    });

    it("is not offered on Windows, and an empty entry keeps its refusal with the reason", () => {
        expect(resolveInstall({ ...thing, npx: { args: [], env: {}, package: "thing@1.0.0" } }, "windows-x86_64")).toMatch("Windows");
        expect(resolveInstall({ ...thing, distributions: [], npx: undefined }, "linux-x86_64")).toMatch("no distribution");
    });

    it("reads the npx distribution from the registry file", () => {
        expect(thing.npx).toEqual({ args: [], env: {}, package: "thing@1.0.0" });
        expect(parseRegistry({ agents: [{ distribution: { npx: { package: 7 } }, id: "bad", name: "Bad", version: "1.0.0" }] })[0].npx).toBeUndefined();
    });
});

describe("Python agents", () => {
    const [entry] = parseRegistry({
        agents: [{ description: "", distribution: { uvx: { args: ["-x"], env: { MODEL: "a" }, package: "Acme.Agent==1.2.3" } }, id: "acme", name: "Acme", version: "1.2.3" }],
    });
    const withUvx = (name: string, over: Partial<typeof entry> = {}) => resolveInstall({ ...entry, uvx: { args: [], env: {}, package: name }, ...over }, "linux-x86_64");

    it("pins a uvx entry at the exact version it names, in either spelling the registry uses", () => {
        expect(resolveInstall(entry, "darwin-aarch64")).toMatchObject({ args: ["-x"], env: { MODEL: "a" }, kind: "uv", name: "Acme.Agent", version: "1.2.3" });
        expect(withUvx("acme@0.1.44")).toMatchObject({ kind: "uv", name: "acme", version: "0.1.44" });
        expect(withUvx("acme==2.0rc1")).toMatchObject({ version: "2.0rc1" });
    });

    it.each(["acme", "acme>=1.0", "acme@latest", "acme==1.*", "acme[extra]==1.0", "git+https://example.org/x@1.0", "--index==1.0", "a/b==1.0"])("refuses %s, which is no exact version of a plain package", (name) => {
        expect(withUvx(name)).toMatch("does not name an exact version");
    });

    it("is not offered on Windows, holds the core's limits, and gives way to a package npm can install", () => {
        expect(resolveInstall(entry, "windows-x86_64")).toMatch("Windows");
        expect(resolveInstall({ ...entry, uvx: { args: [], env: { PYTHONPATH: "/x" }, package: "acme==1.0" } }, "linux-x86_64")).toMatch("It sets PYTHONPATH");
        expect(withUvx("acme==1.0", { npx: { args: [], env: {}, package: "acme@1.0.0" } })).toMatchObject({ kind: "npm" });
        expect(withUvx("acme==1.0", { npx: { args: [], env: {}, package: "acme@latest" } })).toMatchObject({ kind: "uv" });
    });
});

describe("AgentRegistry", () => {
    const registryWith = (respond: () => Response | Promise<Response>, now = () => 0) => {
        const fetchSpy = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => respond());

        return { fetchSpy, registry: new AgentRegistry({ arch: "x64", fetch: fetchSpy as unknown as typeof fetch, now, platform: "linux" }) };
    };

    it("reads the official registry with a deadline and lists what this machine can install", async () => {
        const { fetchSpy, registry } = registryWith(() => jsonResponse(REGISTRY_FIXTURE));
        const listings = await registry.search("");

        expect(fetchSpy).toHaveBeenCalledTimes(1);
        expect(fetchSpy.mock.calls[0][0]).toBe(REGISTRY_URL);
        expect(fetchSpy.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
        expect(listings.map(({ id, installable }) => [id, installable])).toEqual([["amp-acp", true], ["cortex-code", false], ["thing", true]]);
        expect(listings[0]).toMatchObject({ license: "Apache-2.0", publisher: "Ada Lovelace, Grace Hopper", version: "0.10.0" });
        expect(listings[1].reason).toMatch("no checksum");
    });

    it("lists an npm agent with the reason when node and npm are not here", async () => {
        const fetchSpy = vi.fn(async () => jsonResponse(REGISTRY_FIXTURE));
        const registry = new AgentRegistry({ arch: "x64", fetch: fetchSpy as unknown as typeof fetch, hasNpmTools: () => false, platform: "linux" });
        const listings = await registry.search("");

        expect(listings.map(({ id, installable }) => [id, installable])).toEqual([["amp-acp", true], ["cortex-code", false], ["thing", false]]);
        expect(listings[2].reason).toMatch("Node.js and npm were not found");
    });

    it("lists a Python agent with the reason when uv is not here", async () => {
        const file = { agents: [{ distribution: { uvx: { package: "acme==1.0" } }, id: "acme", name: "Acme", version: "1.0" }] };
        const fetchSpy = (async () => Response.json(file)) as unknown as typeof fetch;
        const listed = async (hasUv: boolean) => await new AgentRegistry({ arch: "x64", fetch: fetchSpy, hasUv: () => hasUv, platform: "linux" }).search("");

        await expect(listed(true)).resolves.toMatchObject([{ installable: true }]);
        await expect(listed(false)).resolves.toMatchObject([{ installable: false, reason: expect.stringContaining("uv was not found") as string }]);
    });

    it("lists nothing as installable where coding agents cannot run", async () => {
        const fetchSpy = vi.fn(async () => jsonResponse(REGISTRY_FIXTURE));
        const registry = new AgentRegistry({ arch: "x64", fetch: fetchSpy as unknown as typeof fetch, platform: "linux", supported: false });
        const listings = await registry.search("");

        expect(listings.some((listing) => listing.installable)).toBe(false);
        expect(listings[0].reason).toMatch("not supported");
    });

    it("answers a second search from the last answer for a minute, then reads the registry again", async () => {
        let now = 0;
        const { fetchSpy, registry } = registryWith(() => jsonResponse(REGISTRY_FIXTURE), () => now);

        await registry.search("");
        now = 59_000;
        const found = await registry.search("thing");

        expect(found.map((entry) => entry.id)).toEqual(["thing"]);
        expect(fetchSpy).toHaveBeenCalledTimes(1);

        now = 61_000;
        await registry.search("");
        expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it("filters by name, id and description", async () => {
        const { registry } = registryWith(() => jsonResponse(REGISTRY_FIXTURE));

        const ids = async (query: string) => {
            const found = await registry.search(query);

            return found.map((entry) => entry.id);
        };

        expect(await ids("AMP")).toEqual(["amp-acp"]);
        expect(await ids("npx")).toEqual(["thing"]);
    });

    it("fails on an error status, a redirect off https and an answer that is too large", async () => {
        await expect(registryWith(() => new Response("", { status: 503 })).registry.search("")).rejects.toThrow("answered 503");

        const toHttp = () => new Response(null, { headers: { location: ["http", "://evil.test/registry.json"].join("") }, status: 302 });

        await expect(registryWith(toHttp).registry.search("")).rejects.toThrow("redirected away from https");
        await expect(registryWith(() => new Response("x".repeat(6 * 1024 * 1024))).registry.search("")).rejects.toThrow("larger than expected");
    });

    it("installs only what the last search listed, at the version it listed", async () => {
        let now = 0;
        const { registry } = registryWith(() => jsonResponse(REGISTRY_FIXTURE), () => now);

        expect(() => registry.resolve("amp-acp", "0.10.0")).toThrow("Search the registry again");

        await registry.search("");

        expect(registry.resolve("amp-acp", "0.10.0")).toMatchObject({ kind: "binary", sha256: SHA });
        expect(() => registry.resolve("amp-acp", "0.9.0")).toThrow("Search again");
        expect(() => registry.resolve("missing", "1.0.0")).toThrow("Search again");
        expect(() => registry.resolve("cortex-code", "1.0.0")).toThrow("no checksum");

        now = 16 * 60_000;
        expect(() => registry.resolve("amp-acp", "0.10.0")).toThrow("Search the registry again");
    });

    it("never reads the registry on its own", async () => {
        vi.useFakeTimers();

        try {
            const { fetchSpy, registry } = registryWith(() => jsonResponse(REGISTRY_FIXTURE));

            await vi.advanceTimersByTimeAsync(7 * 24 * 60 * 60 * 1000);
            expect(fetchSpy).not.toHaveBeenCalled();
            expect(() => registry.resolve("amp-acp", "0.10.0")).toThrow();
        } finally {
            vi.useRealTimers();
        }
    });
});

describe("a download that points inward", () => {
    it("knows the private and loopback hosts", () => {
        for (const host of [
            "localhost",
            "app.localhost",
            "printer.local",
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "[::1]",
            "[fd00::1]",
            "[fe80::1]",
            new URL("https://[::ffff:127.0.0.1]/").hostname,
        ]) {
            expect(isPrivateHost(host), host).toBe(true);
        }

        for (const host of ["cdn.agentclientprotocol.com", "github.com", "8.8.8.8", "172.32.0.1", "100.128.0.1", "[2606:4700::1]"]) {
            expect(isPrivateHost(host), host).toBe(false);
        }
    });

    it("can be held to one host on every hop, checked before the hop is requested", async () => {
        const fetchImpl = vi.fn(async () => new Response(null, { headers: { location: "https://mirror.example.com/x" }, status: 302 }));

        await expect(fetchHttps(fetchImpl, "https://registry.npmjs.org/x", {}, "registry.npmjs.org")).rejects.toThrow("redirected away");
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        await expect(fetchHttps(fetchImpl, "https://other.example.com/x", {}, "registry.npmjs.org")).rejects.toThrow("redirected away");
        expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it("is refused before it is requested, as the first address and as a redirect", async () => {
        const fetchImpl = vi.fn(async () => new Response(null, { headers: { location: "https://169.254.169.254/latest" }, status: 302 }));

        await expect(fetchHttps(fetchImpl, "https://127.0.0.1/agent.zip", {})).rejects.toThrow("private network");
        expect(fetchImpl).not.toHaveBeenCalled();
        await expect(fetchHttps(fetchImpl, "https://downloads.example.com/agent.zip", {})).rejects.toThrow("private network");
        expect(fetchImpl).toHaveBeenCalledTimes(1);
    });
});
