/** The guard in a real Chromium: which addresses are ever asked for, however a page gets to them. */
import type { Server } from "node:http";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import type { Browser as WorkerBrowser } from "@cloudflare/playwright";
import type { Browser, Page } from "playwright";
import { chromium } from "playwright";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { Judge, RequestGuard } from "./request-guard";
import { guardRequests, siteRefusal } from "./request-guard";

describe("guardRequests", () => {
    let browser: Browser;
    let guard: RequestGuard;
    let page: Page;
    let server: Server;
    let port: number;
    let asked: string[] = [];

    const at = (host: string, path: string): string => `http://${host}:${String(port)}${path}`;

    beforeAll(async () => {
        server = createServer((request, response) => {
            const host = request.headers.host?.split(":", 1)[0] ?? "";
            const path = request.url ?? "/";

            asked.push(`${host}${path}`);

            const redirects: Record<string, string> = { "/away": at("blocked.test", "/landed"), "/chain": "/away", "/on": at("other.test", "/fine") };
            const location = redirects[path];

            if (location !== undefined) {
                response.writeHead(302, { location }).end();

                return;
            }

            const pages: Record<string, string> = {
                "/frame": `<iframe src="${at("other.test", "/inner")}"></iframe>`,
                "/inner": `<script>location.href = "/away";</script>`,
                "/links": `<a id="away" href="/away">away</a><a id="popup" target="_blank" href="/away">popup</a><form action="/away" method="post"><button>send</button></form>`,
                "/made": `<img src="data:image/gif;base64,R0lGODlhAQABAAAAACw="><script>fetch(URL.createObjectURL(new Blob(["made here"]))).then((r) => r.text()).then((t) => { document.title = t; });</script>`,
                "/picture": `<img src="${at("blocked.test", "/picture.png")}">`,
            };

            response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>${pages[path] ?? "fine"}`);
        });
        await new Promise<void>((resolve) => {
            server.listen(0, resolve);
        });
        ({ port } = server.address() as AddressInfo);
        // A site per process, so the cross-site frame is a target of its own.
        browser = await chromium.launch({ args: ["--host-resolver-rules=MAP *.test 127.0.0.1", "--site-per-process"] });

        const judge: Judge = (url, isDocument) => (isDocument ? siteRefusal(url, { block: ["blocked.test"] }) : null);

        guard = await guardRequests(browser as unknown as WorkerBrowser, judge);
    });

    beforeEach(async () => {
        page = await browser.newPage();
        asked = [];
    });

    afterEach(async () => {
        await page.close();
    });

    afterAll(async () => {
        await browser.close();
        server.close();
    });

    it.each(["/away", "/chain"])("stops a redirect to a blocked site before it is asked for (%s)", async (path) => {
        await expect(page.goto(at("start.test", path))).rejects.toThrow("ERR_BLOCKED_BY_CLIENT");

        expect(asked.at(-1)).toBe("start.test/away");
        expect(guard.refusal()).toBe('Domain "blocked.test" is blocked by your settings');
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
});
