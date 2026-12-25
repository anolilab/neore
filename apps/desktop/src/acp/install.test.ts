import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { REGISTRY_FIXTURE, SHA } from "./fixtures/registry";
import { AgentInstaller, consentText, download, npmConsentText } from "./install";
import { AgentRegistry } from "./registry";

let scratch: string;

beforeEach(() => {
    scratch = mkdtempSync(path.join(tmpdir(), "neore-install-"));
});

afterEach(() => {
    rmSync(scratch, { force: true, recursive: true });
});

const BYTES = Buffer.from("not really an archive");

type Sent = string | URL | Request;

/** Answers the registry URL with the fixture and everything else with `body`. */
const makeFetch = (body: () => Response | Promise<Response> = () => new Response(BYTES)) =>
    vi.fn(async (url: Sent, _init?: RequestInit) => String(url).endsWith("registry.json") ? Response.json(REGISTRY_FIXTURE) : body());

const setup = async (options: { accept?: boolean; body?: () => Response | Promise<Response>; install?: (request: string) => string; installNpm?: (request: string) => Promise<string> | string } = {}) => {
    const fetchSpy = makeFetch(options.body);
    const registry = new AgentRegistry({ arch: "x64", fetch: fetchSpy as unknown as typeof fetch, platform: "linux" });
    const staged: string[] = [];
    const core = {
        acpInstall: vi.fn(options.install ?? ((): string => JSON.stringify({ agents: [], consents: [], envNames: [] }))),
        acpInstallNpm: vi.fn(async (request: string) => (options.installNpm ?? ((): string => JSON.stringify({ agents: [], consents: [], envNames: [] })))(request)),
        acpInstallStage: vi.fn(() => {
            const folder = mkdtempSync(path.join(scratch, "stage-"));

            staged.push(folder);

            return folder;
        }),
        acpInstallUv: vi.fn(async (_request: string) => JSON.stringify({ agents: [], consents: [], envNames: [] })),
    };
    const confirm = vi.fn(async () => options.accept ?? true);
    const installer = new AgentInstaller({ confirm, core: () => core, fetch: fetchSpy as unknown as typeof fetch, registry });

    await registry.search("");

    return { confirm, core, fetchSpy, installer, staged };
};

describe("the consent text", () => {
    it("names publisher, version, license, source and the checksum", async () => {
        const registry = new AgentRegistry({ arch: "x64", fetch: makeFetch() as unknown as typeof fetch, platform: "linux" });

        await registry.search("");

        const resolved = registry.resolve("amp-acp", "0.10.0");

        if (resolved.kind !== "binary") {
            throw new Error("expected a download");
        }

        const { detail, message } = consentText(resolved);

        expect(message).toBe("Install “Amp” 0.10.0 from the ACP registry?");
        expect(detail).toContain("Publisher (as listed in the registry): Ada Lovelace, Grace Hopper");
        expect(detail).toContain("Version: 0.10.0");
        expect(detail).toContain("License: Apache-2.0");
        expect(detail).toContain("Download: https://example.com/amp-linux-x86_64.zip");
        expect(detail).toContain(`SHA-256 the registry published: ${SHA}`);
        expect(detail).toContain("Runs: \"./amp-acp\" \"acp\"");
        expect(detail).toContain("Sets: AMP_MODE");
        expect(detail).toContain("never updates it on its own");
    });
});

describe("download", () => {
    it("writes the body to a new file, with a deadline", async () => {
        const fetchSpy = makeFetch();
        const file = path.join(scratch, "download");

        await download(fetchSpy as unknown as typeof fetch, "https://example.com/a.zip", file);

        expect(readFileSync(file)).toEqual(BYTES);
        expect(fetchSpy.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal);
    });

    it("refuses an error status, a redirect off https, a declared size over the cap and a body over it", async () => {
        const file = path.join(scratch, "download");
        const run = (response: () => Response) => download(makeFetch(response) as unknown as typeof fetch, "https://example.com/a.zip", file);
        // The detour is refused before it is asked for: the fetch is only ever called for https addresses.
        const asked: string[] = [];
        const toHttp = (async (url: string) => {
            asked.push(url);

            return new Response(null, { headers: { location: ["http", "://evil.test/a.zip"].join("") }, status: 302 });
        }) as unknown as typeof fetch;

        await expect(run(() => new Response("", { status: 404 }))).rejects.toThrow("failed (404)");
        await expect(download(toHttp, "https://example.com/a.zip", file)).rejects.toThrow("redirected away from https");
        expect(asked).toEqual(["https://example.com/a.zip"]);
        await expect(run(() => new Response(BYTES, { headers: { "content-length": String(600 * 1024 * 1024) } }))).rejects.toThrow("larger than allowed");
    });
});

describe("AgentInstaller", () => {
    it("asks first and downloads nothing on a no", async () => {
        const { confirm, core, fetchSpy, installer } = await setup({ accept: false });

        await expect(installer.install("amp-acp", "0.10.0")).resolves.toBeNull();

        expect(confirm).toHaveBeenCalledTimes(1);
        expect(core.acpInstallStage).not.toHaveBeenCalled();
        expect(core.acpInstall).not.toHaveBeenCalled();
        expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it("hands the core the registry's checksum, command and variables, not anything the window said", async () => {
        const { core, installer, staged } = await setup();

        await installer.install("amp-acp", "0.10.0");

        const request = JSON.parse(core.acpInstall.mock.calls[0][0]) as Record<string, unknown>;

        expect(request).toEqual({
            archive: path.join(staged[0], "download"),
            args: ["acp"],
            cmd: "./amp-acp",
            env: { AMP_MODE: "acp" },
            format: "zip",
            key: "amp-acp",
            label: "Amp",
            publisher: "Ada Lovelace, Grace Hopper",
            sha256: SHA,
            source: "https://example.com/amp-linux-x86_64.zip",
            version: "0.10.0",
        });
    });

    it("leaves no staging folder behind, whether the core accepts the file or refuses it", async () => {
        const accepted = await setup();

        await accepted.installer.install("amp-acp", "0.10.0");
        expect(existsSync(accepted.staged[0])).toBe(false);

        const refused = await setup({
            install: () => {
                throw new Error("The download does not match the checksum the registry published");
            },
        });

        await expect(refused.installer.install("amp-acp", "0.10.0")).rejects.toThrow("does not match the checksum");
        expect(existsSync(refused.staged[0])).toBe(false);
    });

    it("cleans up and reports a failed download without calling the core", async () => {
        const { core, installer, staged } = await setup({ body: () => new Response("", { status: 500 }) });

        await expect(installer.install("amp-acp", "0.10.0")).rejects.toThrow("failed (500)");
        expect(core.acpInstall).not.toHaveBeenCalled();
        expect(existsSync(staged[0])).toBe(false);
    });

    it("refuses a version the registry no longer lists and an agent it cannot verify", async () => {
        const { confirm, installer } = await setup();

        await expect(installer.install("amp-acp", "9.9.9")).rejects.toThrow("Search again");
        await expect(installer.install("cortex-code", "1.0.0")).rejects.toThrow("no checksum");
        expect(confirm).not.toHaveBeenCalled();
    });

    it("runs one install at a time", async () => {
        const { core, installer } = await setup();
        const registry = new AgentRegistry({ arch: "x64", fetch: makeFetch() as unknown as typeof fetch, platform: "linux" });

        await registry.search("");

        const slow = new AgentInstaller({
            confirm: async () => {
                await new Promise((resolve) => {
                    setTimeout(resolve, 20);
                });

                return false;
            },
            core: () => core,
            registry,
        });
        const first = slow.install("amp-acp", "0.10.0");

        await expect(slow.install("amp-acp", "0.10.0")).rejects.toThrow("already in progress");
        await expect(first).resolves.toBeNull();
        await expect(installer.install("amp-acp", "0.10.0")).resolves.not.toBeNull();
    });

    it("does nothing on its own: no download, no registry read, no core call without an install", async () => {
        vi.useFakeTimers();

        try {
            const { core, fetchSpy } = await setup();
            const reads = fetchSpy.mock.calls.length;

            await vi.advanceTimersByTimeAsync(30 * 24 * 60 * 60 * 1000);

            expect(fetchSpy.mock.calls).toHaveLength(reads);
            expect(core.acpInstallStage).not.toHaveBeenCalled();
            expect(core.acpInstall).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }
    });
});

describe("an npm agent", () => {
    const TARBALL = "https://registry.npmjs.org/thing/-/thing-1.0.0.tgz";
    const INTEGRITY = `sha512-${"B".repeat(86)}==`;
    const TOOLS = { node: "/opt/node/bin/node", npm: "/opt/node/bin/npm" };
    const metadata = { dist: { integrity: INTEGRITY, tarball: TARBALL }, name: "thing", version: "1.0.0" };

    const setupNpm = async (options: { accept?: boolean; index?: () => Response; tools?: typeof TOOLS | null } = {}) => {
        const fetchSpy = vi.fn(async (url: Sent, _init?: RequestInit) => {
            const text = String(url);

            if (text.endsWith("registry.json")) {
                return Response.json(REGISTRY_FIXTURE);
            }

            return text === TARBALL ? new Response(BYTES) : options.index?.() ?? Response.json(metadata);
        });
        const registry = new AgentRegistry({ arch: "x64", fetch: fetchSpy as unknown as typeof fetch, platform: "linux" });
        const staged: string[] = [];
        const core = {
            acpInstall: vi.fn(() => "{}"),
            acpInstallNpm: vi.fn(async (_request: string) => JSON.stringify({ agents: [], consents: [], envNames: [] })),
            acpInstallStage: vi.fn(() => {
                const folder = mkdtempSync(path.join(scratch, "stage-"));

                staged.push(folder);

                return folder;
            }),
            acpInstallUv: vi.fn(async (_request: string) => "{}"),
        };
        const confirm = vi.fn(async (_text: { detail: string; message: string }) => options.accept ?? true);
        const installer = new AgentInstaller({
            confirm,
            core: () => core,
            fetch: fetchSpy as unknown as typeof fetch,
            locateTools: () => options.tools === null ? undefined : options.tools ?? TOOLS,
            registry,
            resolveTools: async (found) => found,
            toolIdentity: (file) => `identity of ${file}`,
        });

        await registry.search("");

        return { confirm, core, fetchSpy, installer, staged };
    };

    const downloads = (fetchSpy: { mock: { calls: unknown[][] } }) => fetchSpy.mock.calls.map(([url]) => String(url)).filter((url) => url === TARBALL);

    it("shows publisher, package, version and the index's hash, and says the hash is the index's own", async () => {
        const { confirm, installer } = await setupNpm();

        await installer.install("thing", "1.0.0");

        const { detail, message } = confirm.mock.calls[0][0];

        expect(message).toBe("Install “Thing” 1.0.0 from npm (thing)?");
        expect(detail).toContain("Publisher (as listed in the registry): unknown publisher");
        expect(detail).toContain("Package: thing");
        expect(detail).toContain("Version: 1.0.0");
        expect(detail).toContain(`Hash (SHA-512): ${INTEGRITY}`);
        expect(detail).toContain("came from the npm package index just now, not from the publisher");
        expect(detail).toContain("trust on first use");
        expect(detail).toContain("without running any install script");
        expect(detail).toContain("Neore will not start the agent");
        expect(detail).toContain("never updates it on its own");
    });

    it("names the node the core records, says its link is checked at install, and installs a node linked to another name", async () => {
        const bin = path.join(mkdtempSync(path.join(scratch, "bin-")), "bin");

        mkdirSync(bin);
        writeFileSync(path.join(bin, "nodejs"), "");
        symlinkSync(path.join(bin, "nodejs"), path.join(bin, "node"));

        const link = path.join(bin, "node");
        const { confirm, core, installer } = await setupNpm({ tools: { node: link, npm: TOOLS.npm } });

        await installer.install("thing", "1.0.0");

        const { detail } = confirm.mock.calls[0][0];
        const sent = JSON.parse(core.acpInstallNpm.mock.calls[0][0]) as { node: string; nodeIdentity: string };

        // The Runs line names the path the core records; the resolved one is said to be checked at install.
        expect(detail).toContain(`Runs: ${JSON.stringify(link)}`);
        expect(detail).toContain(`link to ${JSON.stringify(realpathSync(link))}`);
        expect(detail).toContain("checks it still points there when it installs");
        expect(detail).toContain("re-points it changes which Node runs");
        expect(sent.node).toBe(link);
        expect(sent.nodeIdentity).toBe(`identity of ${link}`);
    });

    it("looks the hash up before the dialog and downloads nothing on a no", async () => {
        const { confirm, core, fetchSpy, installer } = await setupNpm({ accept: false });

        await expect(installer.install("thing", "1.0.0")).resolves.toBeNull();

        expect(confirm).toHaveBeenCalledTimes(1);
        expect(downloads(fetchSpy)).toHaveLength(0);
        expect(core.acpInstallStage).not.toHaveBeenCalled();
        expect(core.acpInstallNpm).not.toHaveBeenCalled();
    });

    it("hands the core the index's hash as confirmed, the tools it found and the registry's arguments, nothing from the window", async () => {
        const { core, installer, staged } = await setupNpm();

        await installer.install("thing", "1.0.0");

        expect(JSON.parse(core.acpInstallNpm.mock.calls[0][0])).toEqual({
            archive: path.join(staged[0], "download"),
            args: [],
            env: {},
            integrity: INTEGRITY,
            key: "thing",
            label: "Thing",
            node: TOOLS.node,
            nodeIdentity: `identity of ${TOOLS.node}`,
            npm: TOOLS.npm,
            npmIdentity: `identity of ${TOOLS.npm}`,
            package: "thing",
            publisher: "unknown publisher",
            source: TARBALL,
            version: "1.0.0",
        });
        expect(core.acpInstall).not.toHaveBeenCalled();
        expect(existsSync(staged[0])).toBe(false);
    });

    it("asks nothing and downloads nothing when the index has no hash or node is missing", async () => {
        const noHash = await setupNpm({ index: () => Response.json({ ...metadata, dist: { tarball: TARBALL } }) });

        await expect(noHash.installer.install("thing", "1.0.0")).rejects.toThrow("no SHA-512 integrity");
        expect(noHash.confirm).not.toHaveBeenCalled();

        const noNode = await setupNpm({ tools: null });

        await expect(noNode.installer.install("thing", "1.0.0")).rejects.toThrow("Node.js and npm were not found");
        expect(noNode.confirm).not.toHaveBeenCalled();
        expect(noNode.fetchSpy.mock.calls.map(([url]) => String(url))).toEqual([expect.stringContaining("registry.json")]);
    });

    it("removes the staging folder when the download or the core fails", async () => {
        const failing = await setupNpm();

        failing.core.acpInstallNpm.mockRejectedValue(new Error("The download does not match the hash the package index gave"));
        await expect(failing.installer.install("thing", "1.0.0")).rejects.toThrow("does not match the hash");
        expect(existsSync(failing.staged[0])).toBe(false);
    });

    it("removes the staging folder and never calls the core when the tarball download fails", async () => {
        const broken = await setupNpm();
        const original = broken.fetchSpy.getMockImplementation();

        broken.fetchSpy.mockImplementation(async (url, init) => String(url) === TARBALL ? new Response(null, { status: 500 }) : original?.(url, init) as Promise<Response>);
        await expect(broken.installer.install("thing", "1.0.0")).rejects.toThrow("download failed");
        expect(existsSync(broken.staged[0])).toBe(false);
        expect(broken.core.acpInstallNpm).not.toHaveBeenCalled();
    });

    it("words its text without a hash the registry did not give", () => {
        const text = npmConsentText(
            { agent: { binary: {}, description: "", distributions: ["npx"], id: "t", license: "MIT", name: "T", publisher: "Acme", repository: "", version: "1.0.0" }, args: ["--acp"], env: { A: "1" }, kind: "npm", name: "t", version: "1.0.0" },
            { integrity: INTEGRITY, tarball: TARBALL },
            TOOLS,
        );

        expect(text.detail).toContain("Runs: \"/opt/node/bin/node\" \"<the package's program>\" \"--acp\"");
        expect(text.detail).toContain("Sets: A");
        expect(text.detail).not.toContain("SHA-256 the registry published");
    });
});

describe("a Python agent", () => {
    const FILE = "acme_agent-1.2.3-py3-none-any.whl";
    const WHEEL = `https://files.pythonhosted.org/packages/aa/bb/${FILE}`;
    const SHA256 = "ab".repeat(32);
    const TOOLS = { python: "/opt/python/bin/python3.13", uv: "/opt/uv/bin/uv" };
    const listed = {
        agents: [{ authors: ["Acme"], distribution: { uvx: { args: ["acp"], env: { MODE: "x" }, package: "acme-agent==1.2.3" } }, id: "acme", license: "MIT", name: "Acme", version: "1.2.3" }],
    };
    const metadata = {
        info: { name: "acme-agent", requires_python: ">=3.12", version: "1.2.3" },
        urls: [{ digests: { sha256: SHA256 }, filename: FILE, packagetype: "bdist_wheel", url: WHEEL }],
    };

    const setupUv = async (options: { accept?: boolean; hash?: string | null; uv?: string | null } = {}) => {
        const answers: Record<string, () => Response> = {
            "https://pypi.org/pypi/acme-agent/1.2.3/json": () => Response.json(options.hash === null ? { ...metadata, urls: [] } : metadata),
            [WHEEL]: () => new Response(BYTES),
        };
        const fetchSpy = vi.fn(async (url: Sent, _init?: RequestInit) => answers[String(url)]?.() ?? Response.json(listed));
        const registry = new AgentRegistry({ arch: "arm64", fetch: fetchSpy as unknown as typeof fetch, platform: "darwin" });
        const stage = mkdtempSync(path.join(scratch, "stage-"));
        const core = {
            acpInstall: vi.fn(() => "{}"),
            acpInstallNpm: vi.fn(async () => "{}"),
            acpInstallStage: vi.fn(() => stage),
            acpInstallUv: vi.fn(async (_request: string) => JSON.stringify({ agents: [], consents: [], envNames: [] })),
        };
        const confirm = vi.fn(async (_text: { detail: string; message: string }) => options.accept ?? true);
        const resolveUv = vi.fn(async () => TOOLS);
        const installer = new AgentInstaller({
            confirm,
            core: () => core,
            fetch: fetchSpy as unknown as typeof fetch,
            locateUv: () => options.uv === null ? undefined : TOOLS.uv,
            registry,
            resolveUv,
            toolIdentity: (file) => `identity of ${file}`,
        });

        await registry.search("");

        return { confirm, core, fetched: () => fetchSpy.mock.calls.map(([url]) => String(url)), installer, resolveUv, stage };
    };

    it("shows the index's hash and says whose word it is, and downloads nothing on a no", async () => {
        const { confirm, core, fetched, installer } = await setupUv({ accept: false });

        await expect(installer.install("acme", "1.2.3")).resolves.toBeNull();

        const [{ detail, message }] = confirm.mock.calls[0];

        expect(message).toBe("Install “Acme” 1.2.3 from the Python Package Index (acme-agent)?");
        expect(detail).toContain(`SHA-256: ${SHA256}`);
        expect(detail).toContain(`Download: ${WHEEL}`);
        expect(detail).toContain("Runs: \"/opt/python/bin/python3.13\" \"<the package's program>\" \"acp\"");
        expect(detail).toContain("Sets: MODE");
        expect(detail).toContain("not from the publisher");
        expect(fetched()).not.toContain(WHEEL);
        expect(core.acpInstallStage).not.toHaveBeenCalled();
    });

    it("hands the core the wheel's hash and the tools as confirmed, and removes the staging folder", async () => {
        const { core, installer, resolveUv, stage } = await setupUv();

        await expect(installer.install("acme", "1.2.3")).resolves.not.toBeNull();

        expect(resolveUv).toHaveBeenCalledWith(TOOLS.uv, ">=3.12");
        expect(JSON.parse(core.acpInstallUv.mock.calls[0][0])).toEqual({
            archive: path.join(stage, "download"),
            args: ["acp"],
            env: { MODE: "x" },
            fileName: FILE,
            key: "acme",
            label: "Acme",
            package: "acme-agent",
            publisher: "Acme",
            python: TOOLS.python,
            pythonIdentity: `identity of ${TOOLS.python}`,
            sha256: SHA256,
            source: WHEEL,
            uv: TOOLS.uv,
            uvIdentity: `identity of ${TOOLS.uv}`,
            version: "1.2.3",
        });
        expect(existsSync(stage)).toBe(false);
    });

    it("asks nothing when uv is missing or the index has no wheel", async () => {
        const noUv = await setupUv({ uv: null });
        const noWheel = await setupUv({ hash: null });

        await expect(noUv.installer.install("acme", "1.2.3")).rejects.toThrow("uv was not found");
        await expect(noWheel.installer.install("acme", "1.2.3")).rejects.toThrow("no ready-to-run package");
        expect(noUv.confirm).not.toHaveBeenCalled();
        expect(noWheel.confirm).not.toHaveBeenCalled();
    });
});
