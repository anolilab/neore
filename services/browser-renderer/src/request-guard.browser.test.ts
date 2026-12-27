/**
 * The guard in a real Chromium: which addresses are ever asked for, however a page gets to them. Each case connects to the browser as the
 * Worker does, over CDP, so a page can be one that an earlier connection opened.
 */
import type { Server } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import type { Browser as WorkerBrowser, Page as WorkerPage } from "@cloudflare/playwright";
import type { Browser, Page } from "playwright";
import { chromium } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Judge, RequestGuard } from "./request-guard";
import { guardRequests, siteRefusal } from "./request-guard";

const REFUSED = 'Domain "blocked.test" is blocked by your settings';

/** Asks for what it is told to, and then for `/settled`. */
const ASKING = `onmessage = ({ data }) => fetch(data).catch(() => undefined).then(() => fetch("/settled"));`;
const SERVICE_WORKER = `${ASKING} oninstall = () => skipWaiting(); onactivate = (event) => event.waitUntil(clients.claim());`;

const listening = async (server: Server): Promise<number> => {
    await new Promise<void>((resolve) => {
        server.listen(0, resolve);
    });

    return (server.address() as AddressInfo).port;
};

const freePort = async (): Promise<number> => {
    const server = createServer();
    const port = await listening(server);

    await new Promise((resolve) => {
        server.close(resolve);
    });

    return port;
};

describe("guardRequests", () => {
    let launched: Browser;
    let connection: Browser;
    let debugPort: number;
    let guard: RequestGuard;
    let page: Page;
    let server: Server;
    let port: number;
    let asked: string[] = [];

    const at = (host: string, path: string): string => `http://${host}:${String(port)}${path}`;
    const refusedHits = (): string[] => asked.filter((hit) => hit.startsWith("blocked.test"));
    const anywhere = (url: string): string | null => siteRefusal(url, { block: ["blocked.test"] });
    const pagesOnly: Judge = (url, isDocument) => (isDocument ? anywhere(url) : null);

    /** A call of the Worker's: connects, and guards the page the browser has, or a new one. */
    const connect = async (judge: Judge): Promise<void> => {
        connection = await chromium.connectOverCDP(`http://127.0.0.1:${String(debugPort)}`);

        const [context] = connection.contexts();

        if (context === undefined) {
            throw new Error("The browser has no context");
        }

        page = context.pages()[0] ?? (await context.newPage());
        guard = await guardRequests(connection as unknown as WorkerBrowser, page as unknown as WorkerPage, judge);
        expect(guard.unguarded).toBeUndefined();
    };

    beforeAll(async () => {
        server = createServer((request, response) => {
            const host = request.headers.host?.split(":", 1)[0] ?? "";
            const path = request.url ?? "/";

            asked.push(`${host}${path}`);
            response.setHeader("access-control-allow-origin", "*");

            const redirects: Record<string, string> = { "/away": at("blocked.test", "/landed"), "/chain": "/away", "/on": at("other.test", "/fine") };
            const location = redirects[path];

            if (location !== undefined) {
                response.writeHead(302, { location }).end();

                return;
            }

            const scripts: Record<string, string> = { "/service-worker.js": SERVICE_WORKER, "/worker.js": ASKING };
            const script = scripts[path];

            if (script !== undefined) {
                response.writeHead(200, { "content-type": "text/javascript" }).end(script);

                return;
            }

            const pages: Record<string, string> = {
                "/direct": `<a id="popup" target="_blank" href="${at("blocked.test", "/landed")}">popup</a>`,
                "/frame": `<iframe src="${at("other.test", "/inner")}"></iframe>`,
                "/inner": `<script>location.href = "/away";</script>`,
                "/links": `<a id="away" href="/away">away</a><a id="popup" target="_blank" href="/away">popup</a><a id="fine" target="_blank" href="/fine">fine</a><form action="/away" method="post"><button>send</button></form>`,
                "/made": `<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw="><script>fetch(URL.createObjectURL(new Blob(["made here"]))).then((r) => r.text()).then((t) => { document.title = t; });</script>`,
                "/picture": `<img src="${at("blocked.test", "/picture.png")}">`,
                "/workers": `<script>window.worker = new Worker("/worker.js"); navigator.serviceWorker.register("/service-worker.js"); navigator.serviceWorker.ready.then(() => { document.title = "ready"; });</script>`,
            };

            response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>${pages[path] ?? "fine"}`);
        });
        port = await listening(server);
        debugPort = await freePort();
        // A site per process, so the cross-site frame is a target of its own.
        launched = await chromium.launch({
            args: [`--remote-debugging-port=${String(debugPort)}`, "--host-resolver-rules=MAP *.test 127.0.0.1", "--site-per-process"],
        });
    });

    beforeEach(async () => {
        await connect(pagesOnly);
        asked = [];
    });

    afterEach(async () => {
        await page.close();
        await connection.close();
    });

    afterAll(async () => {
        await launched.close();
        server.close();
    });

    it.each(["/away", "/chain"])("stops a redirect to a blocked site before it is asked for (%s)", async (path) => {
        await expect(page.goto(at("start.test", path))).rejects.toThrow("ERR_BLOCKED_BY_CLIENT");

        expect(asked.at(-1)).toBe("start.test/away");
        expect(guard.refusal()).toBe(REFUSED);
    });

    it("stops one a frame of another site's process, a click, a sent form and a popup lead to", async () => {
        await page.goto(at("start.test", "/frame"));
        await expect.poll(() => asked).toContain("other.test/away");

        for (const target of ["#away", "button"]) {
            await page.goto(at("start.test", "/links"));
            asked = [];
            await page.click(target);
            await expect.poll(() => page.url()).toContain("chrome-error:");
            expect(asked).toStrictEqual(["start.test/away"]);
        }

        await page.goto(at("start.test", "/links"));
        asked = [];

        const [popup] = await Promise.all([page.waitForEvent("popup"), page.click("#popup")]);

        await expect.poll(() => popup.url()).toContain("chrome-error:");
        expect(asked).toStrictEqual(["start.test/away"]);
        await popup.close();
    });

    it("lets through a redirect to another site, what a blocked site serves inside a page, and what a page makes itself", async () => {
        await page.goto(at("start.test", "/on"));
        expect(page.url()).toBe(at("other.test", "/fine"));

        await page.goto(at("start.test", "/picture"));
        expect(asked).toContain("blocked.test/picture.png");

        await page.goto(at("start.test", "/made"));
        await expect.poll(async () => await page.title()).toBe("made here");
    });

    it("holds a page that an earlier connection opened, with its workers, to the end of each redirect", async () => {
        // A service worker needs a secure origin, which `localhost` is.
        await page.goto(at("localhost", "/workers"));
        await expect.poll(async () => await page.title()).toBe("ready");
        await connection.close();
        await connect(anywhere);

        for (const target of [at("blocked.test", "/landed"), at("localhost", "/away")]) {
            for (const ask of [
                async (url: string) => {
                    await fetch(url).catch(() => undefined);
                    await fetch("/settled");
                },
                async (url: string) => {
                    const image = new Image();

                    image.src = url;
                    await image.decode().catch(() => undefined);
                    await fetch("/settled");
                },
                (url: string) => {
                    (globalThis as unknown as { worker: Worker }).worker.postMessage(url);
                },
                (url: string) => {
                    navigator.serviceWorker.controller?.postMessage(url);
                },
            ]) {
                asked = [];
                await page.evaluate(ask, target);

                await expect.poll(() => asked).toContain("localhost/settled");
                expect(asked.includes("localhost/away")).toBe(target.endsWith("/away"));
                expect(refusedHits()).toStrictEqual([]);
            }
        }
    });

    it.each(["/links", "/direct"])("says why a window a click opened was not loaded (%s)", async (path) => {
        await page.goto(at("start.test", path));
        await page.click("#popup");

        await expect(guard.refusedWindow()).resolves.toBe(REFUSED);
        expect(guard.refusal()).toBeUndefined();
        expect(refusedHits()).toStrictEqual([]);
        await Promise.all(
            page
                .context()
                .pages()
                .filter((open) => open !== page)
                .map(async (open) => {
                    await open.close();
                }),
        );
    });

    it("does not blame a click for a tab an earlier call opened, that was refused since", async () => {
        const refusing = {
            newBrowserCDPSession: async () => {
                throw new Error("Not allowed");
            },
        };

        await page.close();
        await connection.close();
        connection = await chromium.connectOverCDP(`http://127.0.0.1:${String(debugPort)}`);

        const [context] = connection.contexts();
        const earlier = await context?.newPage();

        page = (await context?.newPage()) ?? page;
        guard = await guardRequests(refusing as unknown as WorkerBrowser, page as unknown as WorkerPage, anywhere);
        await expect(earlier?.goto(at("blocked.test", "/landed"))).rejects.toThrow("ERR_BLOCKED_BY_CLIENT");
        await page.goto(at("start.test", "/links"));
        await page.click("#away").catch(() => undefined);

        await expect(guard.refusedWindow()).resolves.toBeUndefined();
        await earlier?.close();
    });

    it("still refuses a page, its scripts and its windows an address when the browser takes no interception", async () => {
        const refusing = {
            newBrowserCDPSession: async () => {
                throw new Error("Not allowed");
            },
        };

        await page.close();
        await connection.close();
        connection = await chromium.connectOverCDP(`http://127.0.0.1:${String(debugPort)}`);
        page = (await connection.contexts()[0]?.newPage()) ?? page;
        guard = await guardRequests(refusing as unknown as WorkerBrowser, page as unknown as WorkerPage, anywhere);

        expect(guard.unguarded).toStrictEqual(new Error("Not allowed"));
        await page.goto(at("start.test", "/direct"));
        await page.evaluate(
            (url) => {
                new Image().src = url;
            },
            at("blocked.test", "/picture.png"),
        );

        const [opened] = await Promise.all([page.waitForEvent("popup"), page.click("#popup")]);

        await expect(guard.refusedWindow()).resolves.toBe(REFUSED);
        expect(refusedHits()).toStrictEqual([]);
        await opened.close();
    });

    it("says nothing of a window that loaded, of a refused frame, or of a refusal the page has left behind", async () => {
        await page.goto(at("start.test", "/links"));

        const [opened] = await Promise.all([page.waitForEvent("popup"), page.click("#fine")]);

        await expect(guard.refusedWindow()).resolves.toBeUndefined();
        await opened.close();

        await page.goto(at("start.test", "/frame"));
        await expect.poll(() => asked).toContain("other.test/away");
        expect(guard.refusal()).toBeUndefined();

        await expect(page.goto(at("start.test", "/away"))).rejects.toThrow("ERR_BLOCKED_BY_CLIENT");
        await expect.poll(() => page.url()).toContain("chrome-error:");
        await page.goto(at("start.test", "/fine"));
        expect(guard.refusal()).toBeUndefined();
    });
});
