/** Links between coding agents and registered servers, against real loopback servers. */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { goOnWithout } from "../state-file";
import { InferenceHost } from "./host";
import type { LinkableAgent, LinkedStart } from "./links";
import { RequestLog } from "./log";
import { InferenceServers } from "./registry";
import { handleInferenceRequest } from "./requests";
import type { TestHandler, TestServer } from "./testing";
import { startServer } from "./testing";

const ASK = JSON.stringify({ messages: [], model: "small", stream: false });
const SESSION_URL = /^http:\/\/127\.0\.0\.1:\d+\/[\da-f-]{36}\/v1$/u;
const REPLY = JSON.stringify({ choices: [{ message: { content: "pong" } }] });

let folder: string;
let box: TestServer;
let host: InferenceHost;
let servers: InferenceServers;
let log: RequestLog;
let serverId: string;
let agents: LinkableAgent[];

const serve: TestHandler = ({ url }, response) => {
    if (url === "/v1/models") {
        response.end(JSON.stringify({ data: [{ id: "small" }] }));
    } else if (url === "/v1/chat/completions") {
        response.end(REPLY);
    } else {
        response.writeHead(404).end("404 page not found");
    }
};

const open = (): void => {
    servers = new InferenceServers({
        confirm: async () => true,
        file: path.join(folder, "servers.json"),
        interfaces: () => {
            return {};
        },
        onChange: () => undefined,
        vault: { decrypt: String, encrypt: String, isAvailable: () => true },
    });
    log = new RequestLog(path.join(folder, "log.json"));
    host = new InferenceHost({
        links: { agents: () => agents, file: path.join(folder, "links.json"), piFolder: path.join(folder, "pi") },
        log,
        servers,
        siteOrigin: "https://neore.test",
    });
};
const request = async (message: Parameters<typeof handleInferenceRequest>[1]) => await handleInferenceRequest({ host, log, servers }, message);
const urlOf = (start: LinkedStart | undefined): string => {
    const config = JSON.parse(start?.env["OPENCODE_CONFIG_CONTENT"] ?? "{}") as { provider: { neore: { options: { baseURL: string } } } };

    return config.provider.neore.options.baseURL;
};
const post = async (url: string) => await fetch(`${url}/chat/completions`, { body: ASK, method: "POST" });

beforeEach(async () => {
    folder = mkdtempSync(path.join(tmpdir(), "neore-links-"));
    agents = [
        { args: ["acp"], command: "/agents/opencode", envNames: [], key: "opencode", label: "OpenCode" },
        { args: ["codex-acp"], command: "npx", envNames: [], key: "codex", label: "Codex" },
        { args: [], command: "claude-agent-acp", envNames: [], key: "claude", label: "Claude" },
    ];
    box = await startServer(serve);
    open();
    servers.setEnabled(true);
    serverId = await servers.add({ address: box.baseUrl, key: "server-key", name: "box" });
    await request({ action: "agents", enabled: true });
});

afterEach(async () => {
    host.close();
    await box.close();
    rmSync(folder, { force: true, recursive: true });
});

describe("linking", () => {
    it("lists only the agents that take a server, and keeps a link over a restart, with no address and no key in the file", async () => {
        const view = await request({ action: "link", agentKey: "opencode", id: serverId, model: "small" });

        expect(view.agentLinks).toStrictEqual({
            agents: [
                { key: "opencode", label: "OpenCode", link: { model: "small", serverId } },
                { key: "codex", label: "Codex" },
            ],
            enabled: true,
        });

        const file = readFileSync(path.join(folder, "links.json"), "utf8");

        expect(file).not.toContain("server-key");
        expect(file).not.toContain("127.0.0.1");

        host.close();
        open();
        expect(host.links.isLinked("opencode")).toBe(true);
    });

    it("does nothing while either switch is off, and starts the agent with its own settings then", async () => {
        await request({ action: "link", agentKey: "opencode", id: serverId, model: "small" });
        await request({ action: "agents", enabled: false });

        expect(host.links.isLinked("opencode")).toBe(false);
        await expect(host.links.start("opencode")).resolves.toBeUndefined();
        await expect(host.links.link("opencode", serverId, "small")).rejects.toThrow("turn on");

        await request({ action: "agents", enabled: true });
        servers.setEnabled(false);
        expect(host.links.isLinked("opencode")).toBe(false);
    });

    it("refuses what could not work, and says why", async () => {
        await expect(host.links.link("claude", serverId, "small")).rejects.toThrow("cannot be linked");
        await expect(host.links.link("opencode", serverId, "other")).rejects.toThrow("does not serve this model");
        await expect(host.links.link("codex", serverId, "small")).rejects.toThrow("Responses API");

        agents[0] = { ...agents[0], envNames: ["OPENCODE_CONFIG_CONTENT"] } as LinkableAgent;
        await expect(host.links.link("opencode", serverId, "small")).rejects.toThrow("its own OPENCODE_CONFIG_CONTENT variable");

        await box.close();
        await expect(host.links.link("opencode", serverId, "small")).rejects.toThrow("this agent has its own OPENCODE_CONFIG_CONTENT variable, which a link would");
        expect(host.links.view().agents.every(({ link }) => link === undefined)).toBe(true);
    });

    it("drops a link when it is unlinked, and refuses to start the agent once its server was removed", async () => {
        await request({ action: "link", agentKey: "opencode", id: serverId, model: "small" });
        await request({ action: "unlink", agentKey: "opencode" });
        expect(host.links.isLinked("opencode")).toBe(false);

        await request({ action: "link", agentKey: "opencode", id: serverId, model: "small" });
        await request({ action: "remove", id: serverId });
        expect(host.links.isLinked("opencode")).toBe(true);
        await expect(host.links.start("opencode")).rejects.toThrow("was removed on your computer");
    });

    it.each(["links.json", "servers.json"])(
        "starts no agent that may be linked while %s is lost, over restarts too, until the person says otherwise",
        async (name) => {
            await request({ action: "link", agentKey: "opencode", id: serverId, model: "small" });
            vi.spyOn(console, "error").mockImplementation(() => {});
            writeFileSync(path.join(folder, name), "{ torn");

            for (let start = 0; start < 2; start += 1) {
                host.close();
                open();

                expect(host.links.isLinked("opencode")).toBe(true);
                // eslint-disable-next-line no-await-in-loop -- one start of the app after the other
                await expect(host.links.start("opencode")).rejects.toThrow("could not read which server");
                // One that cannot be linked never had a link.
                expect(host.links.isLinked("claude")).toBe(false);
            }

            goOnWithout();

            expect(host.links.isLinked("opencode")).toBe(false);
            await expect(host.links.start("opencode")).resolves.toBeUndefined();
        },
    );

    it("starts only the agent that is linked again after its links were lost, and no other, over restarts too", async () => {
        await request({ action: "link", agentKey: "opencode", id: serverId, model: "small" });
        vi.spyOn(console, "error").mockImplementation(() => {});
        writeFileSync(path.join(folder, "links.json"), "{ torn");
        host.close();
        open();

        await request({ action: "agents", enabled: true });
        await expect(host.links.start("opencode")).rejects.toThrow("could not read which server");

        await request({ action: "link", agentKey: "opencode", id: serverId, model: "small" });

        for (let start = 0; start < 2; start += 1) {
            // eslint-disable-next-line no-await-in-loop -- one start of the app after the other
            expect(urlOf(await host.links.start("opencode"))).toMatch(SESSION_URL);
            // eslint-disable-next-line no-await-in-loop -- as above
            await expect(host.links.start("codex")).rejects.toThrow("could not read which server");
            host.close();
            open();
        }

        goOnWithout();

        expect(host.links.isLinked("opencode")).toBe(true);
        await expect(host.links.start("codex")).resolves.toBeUndefined();
    });

    it("leaves the link as it was when the change could not be saved", async () => {
        await request({ action: "link", agentKey: "opencode", id: serverId, model: "small" });

        const file = path.join(folder, "links.json");

        rmSync(file);
        mkdirSync(path.join(file, "x"), { recursive: true });

        expect(() => {
            host.links.unlink("opencode");
        }).toThrow();
        expect(host.links.isLinked("opencode")).toBe(true);
    });

    it("stops a start that a variable set since would send to the cloud", async () => {
        await host.links.link("opencode", serverId, "small");
        agents[0] = { ...agents[0], envNames: ["OPENCODE_CONFIG_CONTENT"] } as LinkableAgent;

        await expect(host.links.start("opencode")).rejects.toThrow("remove the variable or the link");
    });
});

describe("a session of a linked agent", () => {
    beforeEach(async () => {
        await host.links.link("opencode", serverId, "small");
    });

    it("gets a loopback address and no key, which leads to the server with its key until the session ends", async () => {
        const start = await host.links.start("opencode");
        const url = urlOf(start);

        expect(url).toMatch(SESSION_URL);
        expect(JSON.stringify(start?.env)).not.toContain("server-key");
        expect(url).not.toContain(String(box.port));

        const answer = await post(url);

        expect(await answer.text()).toBe(REPLY);
        expect(box.requests.at(-1)?.headers.authorization).toBe("Bearer server-key");
        await vi.waitFor(() => expect(log.statsOf(serverId).requests).toBe(1));

        start?.link.close();
        await expect(post(url)).resolves.toMatchObject({ status: 404 });
    });

    it("is ready at once while the server runs", async () => {
        const start = await host.links.start("opencode");
        const waits: boolean[] = [];

        start?.link.listen((isWaiting) => {
            waits.push(isWaiting);
        });

        await expect(start?.link.ready(new AbortController().signal)).resolves.toBeUndefined();
        expect(waits).toStrictEqual([]);
    });

    it("says that the server broke off, sends nothing more in that turn, and starts the next one afresh", async () => {
        const start = await host.links.start("opencode");
        const url = urlOf(start);

        await box.close();

        const { port } = box;

        box = await startServer((asked, response) => {
            if (asked.url === "/v1/models") {
                serve(asked, response);
            } else {
                response.writeHead(200).write("data: {}\n\n", () => {
                    response.destroy();
                });
            }
        }, port);

        const broken = await post(url);

        await expect(broken.text()).rejects.toThrow("terminated");
        await vi.waitFor(() => expect(start?.link.failure).toContain("broke off"));

        const asked = box.requests.length;
        const again = await post(url);

        expect(again.status).toBe(424);
        expect(box.requests).toHaveLength(asked);

        await expect(start?.link.ready(new AbortController().signal)).resolves.toBeUndefined();
        expect(start?.link.failure).toBeUndefined();
    });

    it("does not blame a new turn for a request of the last one that breaks off late", async () => {
        const start = await host.links.start("opencode");
        const { port } = box;
        const held: { breakOff?: () => void } = {};

        await box.close();
        box = await startServer((asked, response) => {
            if (asked.url === "/v1/models") {
                serve(asked, response);
            } else {
                response.writeHead(200).write("data: {}\n\n");
                held.breakOff = () => {
                    response.destroy();
                };
            }
        }, port);
        await start?.link.ready(new AbortController().signal);

        const late = await post(urlOf(start));

        await start?.link.ready(new AbortController().signal);
        held.breakOff?.();
        await expect(late.text()).rejects.toThrow("terminated");
        await vi.waitFor(() => expect(log.statsOf(serverId).failed).toBe(1));
        expect(start?.link.failure).toBeUndefined();
    });

    it("says so when the server was removed under it", async () => {
        const start = await host.links.start("opencode");

        await request({ action: "remove", id: serverId });
        await expect(start?.link.ready(new AbortController().signal)).resolves.toContain("no longer in use");
    });
});

describe("a turn while the server is down", () => {
    let clock: number;

    const down = async () => {
        await host.links.link("opencode", serverId, "small");
        await box.close();
        // The last answer is old, as after a pause of the person's.
        servers.setEnabled(false);
        servers.setEnabled(true);
        clock = Date.now();

        const { AgentLinks } = await import("./links");
        const naps: { wake?: () => void } = {};
        const links = new AgentLinks({
            agents: () => agents,
            file: path.join(folder, "links.json"),
            log,
            now: () => clock,
            piFolder: folder,
            router: host.router,
            servers,
            sleep: async (ms, signal) => {
                clock += ms;
                await new Promise<void>((resolve) => {
                    naps.wake = resolve;
                    signal.addEventListener("abort", () => {
                        resolve();
                    });
                });
            },
        });
        const start = await links.start("opencode");

        return { link: start?.link, links, naps };
    };

    it("waits, and goes on when the server is back", async () => {
        const { link, links, naps } = await down();
        const ready = link?.ready(new AbortController().signal);

        await vi.waitFor(() => expect(naps.wake).toBeDefined());
        box = await startServer(serve, box.port);
        naps.wake?.();

        await expect(ready).resolves.toBeUndefined();
        links.close();
    });

    it("gives up within ten minutes, with a reason", async () => {
        const { link, links, naps } = await down();
        const ready = link?.ready(new AbortController().signal);

        await vi.waitFor(() => expect(naps.wake).toBeDefined());
        clock += 10 * 60_000;
        naps.wake?.();

        await expect(ready).resolves.toContain("did not come back within 10 minutes");
        links.close();
    });

    it("ends the wait when the turn is stopped", async () => {
        const { link, links, naps } = await down();
        const stop = new AbortController();
        const ready = link?.ready(stop.signal);

        await vi.waitFor(() => expect(naps.wake).toBeDefined());
        stop.abort();

        await expect(ready).resolves.toBeUndefined();
        links.close();
    });
});
