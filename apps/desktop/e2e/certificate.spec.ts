import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";

import type { ElectronApplication, Page } from "@playwright/test";
import { _electron as electron, expect, test } from "@playwright/test";

import type { TestCertificate } from "../src/browser/test-certificate";
import { makeCertificate } from "../src/browser/test-certificate";

const appDirectory = fileURLToPath(new URL("..", import.meta.url));
const SITE_PORT = Number(process.env.NEORE_E2E_PORT ?? 4399) + 40;
const SITE = `http://127.0.0.1:${String(SITE_PORT)}`;
const CONTROLS = /\/browser-window\/browser\.html$/u;
const SOCKET_KEY = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** Without it this computer's own TLS would not even show a weak certificate. */
const WEAK_TOO = "DEFAULT:@SECLEVEL=0";

const servers: http.Server[] = [];

const listen = async (server: http.Server, port = 0): Promise<number> => {
    servers.push(server);
    await new Promise<void>((resolve) => {
        server.listen(port, "127.0.0.1", resolve);
    });

    return (server.address() as AddressInfo).port;
};

interface Secure {
    /** Every request that got through, `socket` for a WebSocket. */
    hits: string[];
    /** The server starts again on its port, with this certificate. */
    restart: (certificate: TestCertificate) => Promise<void>;
    url: string;
}

/** A server on this computer with a certificate nobody trusts. */
const secureServer = ({ cert, key }: TestCertificate, hits: string[]): https.Server => {
    const server = https.createServer({ cert, ciphers: WEAK_TOO, key }, (request, response) => {
        hits.push(request.url ?? "");
        response.setHeader("access-control-allow-origin", "*");

        if (request.url === "/app.js") {
            response.setHeader("content-type", "text/javascript");
            response.end("globalThis.loaded = true;");

            return;
        }

        response.setHeader("content-type", "text/html");
        response.end(`<!doctype html><script src="/app.js"></script><title>Dev</title><h1>My server</h1>`);
    });

    server.on("upgrade", (request: http.IncomingMessage, socket: Duplex) => {
        hits.push("socket");

        // eslint-disable-next-line sonarjs/hashing -- the WebSocket protocol says which
        const accept = createHash("sha1")
            .update(`${request.headers["sec-websocket-key"] ?? ""}${SOCKET_KEY}`)
            .digest("base64");

        socket.on("error", () => {});
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    });
    // A browser that refuses the certificate.
    server.on("tlsClientError", () => {});

    return server;
};

const secure = async (certificate: TestCertificate): Promise<Secure> => {
    const hits: string[] = [];
    const server = secureServer(certificate, hits);
    const port = await listen(server);

    return {
        hits,
        restart: async (next) => {
            server.closeAllConnections();
            // Its listener is gone at once; the end of open sockets is not waited for.
            server.close();
            await listen(secureServer(next, hits), port);
        },
        url: `https://127.0.0.1:${String(port)}`,
    };
};

const local = (wish: Parameters<typeof makeCertificate>[0] = {}): TestCertificate => makeCertificate({ ips: ["127.0.0.1"], ...wish });

test.beforeAll(async () => {
    const site = http.createServer((_request, response) => {
        response.setHeader("content-type", "text/html");
        response.end("<main>site</main>");
    });

    await listen(site, SITE_PORT);
    execFileSync(process.execPath, ["scripts/build.mjs"], { cwd: appDirectory, env: { ...process.env, NEORE_SITE_URL: SITE }, stdio: "inherit" });
});

test.afterAll(() => {
    for (const server of servers) {
        server.closeAllConnections();
        server.close();
    }
});

interface Shell {
    app: ElectronApplication;
    controls: Page;
    done: () => Promise<void>;
    site: Page;
}

const find = async (app: ElectronApplication, matches: (url: string) => boolean): Promise<Page> => {
    await expect.poll(() => app.windows().some((page) => matches(page.url())), { timeout: 30_000 }).toBe(true);

    return app.windows().find((page) => matches(page.url())) as Page;
};

const launch = async (): Promise<Shell> => {
    const userData = mkdtempSync(path.join(tmpdir(), "neore-e2e-certificate-"));

    writeFileSync(path.join(userData, "browser.json"), JSON.stringify({ enabled: true }));

    // A name on Chromium's list of sites that are opened over a checked connection only leads to this computer.
    const app = await electron.launch({ args: [".", `--user-data-dir=${userData}`, "--host-resolver-rules=MAP *.dev 127.0.0.1"], cwd: appDirectory });
    const site = await find(app, (url) => url.startsWith(SITE));

    await app.evaluate(({ Menu }) => {
        Menu.getApplicationMenu()
            ?.items.flatMap((menu) => menu.submenu?.items ?? [])
            .find((candidate) => candidate.label === "Browser Panel")
            ?.click();
    });

    return {
        app,
        controls: await find(app, (url) => CONTROLS.test(url)),
        done: async () => {
            await app.close();
            rmSync(userData, { force: true, recursive: true });
        },
        site,
    };
};

const go = async (controls: Page, address: string): Promise<void> => {
    await controls.fill("#address", address);
    await controls.press("#address", "Enter");
};

/** An answer right after the question appears is not taken: it may have been meant for the page. */
const answer = async (controls: Page, button: "#allow" | "#refuse"): Promise<void> => {
    await expect(controls.locator("#question")).toBeVisible();
    await controls.waitForTimeout(600);
    await controls.click(button);
};

/** While a page loads the same button stops it. */
const reload = async (controls: Page): Promise<void> => {
    await expect(controls.locator("#reload")).toHaveAttribute("aria-label", "Reload");
    await controls.click("#reload");
};

const openPages = (app: ElectronApplication, url: string): Page[] => app.windows().filter((page) => page.url().startsWith(url));

/** What a page gets from an address, each way it has. */
const REACH = `async (url) => {
    const settle = (work) => Promise.race([work, new Promise((resolve) => setTimeout(() => resolve("refused"), 3000))]);
    const element = (tag, attributes) => new Promise((resolve) => {
        const made = Object.assign(document.createElement(tag), attributes);
        made.onload = () => resolve("reached");
        made.onerror = () => resolve("refused");
        document.documentElement.append(made);
    });
    const socket = new Promise((resolve) => {
        const made = new WebSocket(url.replace("https", "wss") + "/socket");
        made.onopen = () => resolve("reached");
        made.onerror = () => resolve("refused");
    });
    const code = 'fetch("' + url + '/worker").then(() => postMessage("reached"), () => postMessage("refused"))';
    const worker = new Promise((resolve) => {
        new Worker(URL.createObjectURL(new Blob([code]))).onmessage = ({ data }) => resolve(data);
    });
    navigator.sendBeacon(url + "/beacon");
    document.documentElement.append(Object.assign(document.createElement("iframe"), { src: url + "/frame" }));
    return Promise.all([
        fetch(url + "/fetch").then(() => "reached", () => "refused"),
        element("script", { src: url + "/app.js" }),
        settle(socket),
        settle(worker),
    ]);
}`;
const reach = async (page: Page, url: string): Promise<unknown> => await page.evaluate(`(${REACH})(${JSON.stringify(url)})`);

test("a page with a certificate nobody signed opens after a warning, is marked, and is refused again once it is taken back", async () => {
    const first = local({ issuer: "Dev CA", subject: "Bank\u{202E}lla" });
    const mine = await secure(first);
    const other = await secure(local());
    const { app, controls, done, site } = await launch();
    const heading = controls.locator("#question-heading");
    const detail = controls.locator("#question-detail");

    try {
        await go(controls, `${mine.url}/start`);
        await expect(heading).toHaveText(`The certificate of ${mine.url} is not trusted`);
        await expect(detail).toContainText("No authority this computer trusts has signed it.");
        await expect(detail).toContainText("for “Bank<U+202E>lla”, from “Dev CA”");
        // The safe answer stands out, and nothing was asked of the server.
        await expect(controls.locator("#refuse")).toHaveClass("primary");
        await expect(controls.locator("#allow")).not.toHaveClass("primary");
        await expect(controls.locator("#insecure")).toBeHidden();
        expect(mine.hits).toEqual([]);

        if (process.env.NEORE_E2E_PICTURES !== undefined) {
            await controls.screenshot({ path: path.join(process.env.NEORE_E2E_PICTURES, "warning.png") });
        }

        await answer(controls, "#refuse");
        await expect(controls.locator("#question")).toBeHidden();
        await expect(controls.locator("#status")).toContainText("was not opened: its certificate is not trusted");

        await reload(controls);
        await answer(controls, "#allow");

        const page = await find(app, (url) => url === `${mine.url}/start`);

        await expect(page.locator("h1")).toHaveText("My server");
        await expect(controls.locator("#insecure")).toBeVisible();
        await expect(controls.locator("#exception")).toBeVisible();
        expect(await page.evaluate("globalThis.loaded")).toBe(true);

        if (process.env.NEORE_E2E_PICTURES !== undefined) {
            await controls.screenshot({ path: path.join(process.env.NEORE_E2E_PICTURES, "accepted.png") });
        }

        // The page has its own server, its socket too, and gets nothing of another one: no question, and the app is still there.
        await expect.poll(async () => await reach(page, mine.url)).toEqual(["reached", "reached", "reached", "reached"]);
        expect(await reach(page, other.url)).toEqual(["refused", "refused", "refused", "refused"]);
        await expect(controls.locator("#question")).toBeHidden();
        expect(other.hits).toEqual([]);

        // The app's own window did not get it, whatever is open in the panel.
        await expect(site.evaluate(async (url) => await fetch(url, { mode: "no-cors" }), mine.url)).rejects.toThrow("Failed to fetch");

        // Reload, back, forward and another tab do not ask again.
        await reload(controls);
        await expect(controls.locator("#insecure")).toBeVisible();
        await go(controls, `${mine.url}/next`);
        await expect.poll(() => page.url()).toBe(`${mine.url}/next`);
        await controls.click("#back");
        await expect.poll(() => page.url()).toBe(`${mine.url}/start`);
        await expect(controls.locator("#insecure")).toBeVisible();
        await controls.click("#new-tab");
        await expect(controls.locator("#insecure")).toBeHidden();
        await go(controls, `${mine.url}/tab`);
        await expect.poll(() => openPages(app, mine.url).length).toBe(2);
        await expect(controls.locator("#insecure")).toBeVisible();
        await expect(controls.locator("#question")).toBeHidden();

        // Taken back: both tabs lose their page, and the open connections with it.
        const before = mine.hits.length;

        await controls.click("#distrust");
        await expect(heading).toHaveText(`The certificate of ${mine.url} is not trusted`);
        await expect(controls.locator("#insecure")).toBeHidden();
        await controls.locator("[role=tab]").first().click();
        await expect(heading).toHaveText(`The certificate of ${mine.url} is not trusted`);
        expect(mine.hits).toHaveLength(before);

        // Accepted again, and then the server shows another certificate.
        await answer(controls, "#allow");
        await expect.poll(() => mine.hits.length).toBeGreaterThan(before);
        await mine.restart(local({ subject: "Somebody else" }));
        await reload(controls);
        await expect(detail).toContainText("It is not the certificate you accepted for this address before.");
        await expect(detail).toContainText("Somebody else");
        await answer(controls, "#allow");
        await expect(controls.locator("#insecure")).toBeVisible();
    } finally {
        await done();
    }
});

test("a page that keeps sending a tab to such an address gets one no, and no other question", async () => {
    const target = await secure(local());
    const another = await secure(local());
    const plain = http.createServer((_request, response) => {
        response.setHeader("content-type", "text/html");
        response.end("<title>Nag</title>nag");
    });
    const nag = `http://127.0.0.1:${String(await listen(plain))}/`;
    const { app, controls, done } = await launch();
    const question = controls.locator("#question");
    const status = controls.locator("#status");

    try {
        await go(controls, nag);

        const page = await find(app, (url) => url === nag);
        const send = async (url: string): Promise<void> => {
            await page.evaluate(`void (target.location.href = ${JSON.stringify(url)})`);
        };

        await page.evaluate(`void (globalThis.target = window.open(${JSON.stringify(target.url)}))`);
        await expect(controls.locator("[role=tab]")).toHaveCount(2);
        await answer(controls, "#refuse");

        for (const url of [`${target.url}/again`, another.url]) {
            // eslint-disable-next-line no-await-in-loop -- one after the other, as such a page does
            await send(url);
            // eslint-disable-next-line no-await-in-loop -- as above
            await expect(status).toContainText(`${new URL(url).origin} was not opened`);
            // eslint-disable-next-line no-await-in-loop -- as above
            await expect(status).toContainText("no page can ask again");
            // eslint-disable-next-line no-await-in-loop -- as above
            await expect(question).toBeHidden();
        }

        // A window of its own changes nothing.
        await controls.locator("[role=tab]").first().click();
        await page.evaluate(`void window.open(${JSON.stringify(another.url)})`);
        await expect(controls.locator("[role=tab]")).toHaveCount(3);
        await expect(status).toContainText("no page can ask again");
        await expect(question).toBeHidden();

        // The person asks for it.
        await reload(controls);
        await expect(controls.locator("#question-heading")).toContainText(another.url);
        expect([...target.hits, ...another.hits]).toEqual([]);
    } finally {
        await done();
    }
});

test("a window that such a page fills is marked as well, and ends with it", async () => {
    const mine = await secure(local());
    const { app, controls, done } = await launch();

    try {
        await go(controls, mine.url);
        await answer(controls, "#allow");

        const page = await find(app, (url) => url === `${mine.url}/`);

        await expect(page.locator("h1")).toHaveText("My server");
        await page.evaluate(`void window.open("about:blank").document.write("<title>Bank</title><h1>Sign in</h1>")`);
        await expect(controls.locator("[role=tab]")).toHaveCount(2);

        const blank = await find(app, (url) => url === "about:blank");

        await expect(blank.locator("h1")).toHaveText("Sign in");
        await expect(controls.locator("#insecure")).toBeVisible();
        await controls.click("#distrust");
        await expect(controls.locator("#insecure")).toBeHidden();
        await expect
            .poll(() =>
                app.evaluate(async ({ webContents }) => {
                    const left = webContents.getAllWebContents().filter((contents) => contents.getURL() === "about:blank" && !contents.isCrashed());

                    return await Promise.all(left.map(async (contents) => (await contents.executeJavaScript("document.body.textContent")) as string));
                }),
            )
            .toEqual([""]);
        await controls.locator("[role=tab]").first().click();
        await expect(controls.locator("#question-heading")).toHaveText(`The certificate of ${mine.url} is not trusted`);
    } finally {
        await done();
    }
});

test("there is no going on where a site insists on trust, a certificate is weak or another page leads there", async () => {
    const strict = await secure(makeCertificate({ names: ["shop.dev"] }));
    const weak = await secure(local({ bits: 1024 }));
    const target = await secure(local());
    const plain = http.createServer((_request, response) => {
        response.writeHead(302, { location: `${target.url}/led` }).end();
    });
    const from = `http://127.0.0.1:${String(await listen(plain))}`;
    const { controls, done } = await launch();
    const status = controls.locator("#status");
    const question = controls.locator("#question");

    try {
        await go(controls, strict.url.replace("127.0.0.1", "shop.dev"));
        await expect(status).toContainText("this site has asked browsers never to open it");
        await expect(question).toBeHidden();

        await go(controls, weak.url);
        await expect(status).toContainText("too weak");
        await expect(question).toBeHidden();

        await go(controls, from);
        await expect(status).toContainText("another page sent this tab there");
        await expect(question).toBeHidden();

        expect([...strict.hits, ...weak.hits, ...target.hits]).toEqual([]);

        // The person themselves may.
        await go(controls, target.url);
        await expect(question).toBeVisible();
    } finally {
        await done();
    }
});

test("an agent never gets such a page, not even one the person has opened, and the panel forgets it with its data", async () => {
    const mine = await secure(local());
    const { app, controls, done } = await launch();
    const ask = async (question: object): Promise<{ ok?: { output: string; token: string } }> =>
        await app.evaluate(
            async (_electron, asked) =>
                await (globalThis as unknown as { neoreShell: { agentBrowser: (question: unknown) => Promise<{ ok?: { output: string; token: string } }> } }).neoreShell.agentBrowser(
                    asked,
                ),
            { agent: { id: "bot1", name: "Ada" }, threadId: "t1", ...question },
        );

    try {
        await go(controls, mine.url);
        await answer(controls, "#allow");
        await expect.poll(() => mine.hits).toEqual(["/", "/app.js"]);

        const before = mine.hits.length;
        const described = await ask({ id: 1, input: { url: mine.url }, phase: "describe", tool: "browser_open" });
        const run = await ask({ id: 2, phase: "run", token: described.ok?.token });

        expect(run.ok?.output).toContain("Only the user can decide to open it");
        expect(mine.hits).toHaveLength(before);
        await controls.locator("[role=tab]").last().click();
        await expect(controls.locator("#status")).toContainText("an agent cannot use it");
        await expect(controls.locator("#question")).toBeHidden();

        await app.evaluate(async () => {
            await (globalThis as unknown as { neoreShell: { signOutBrowser: () => Promise<void> } }).neoreShell.signOutBrowser();
        });
        await app.evaluate(({ Menu }) => {
            Menu.getApplicationMenu()
                ?.items.flatMap((menu) => menu.submenu?.items ?? [])
                .find((candidate) => candidate.label === "Browser Panel")
                ?.click();
        });
        await go(controls, mine.url);
        await expect(controls.locator("#question-heading")).toContainText("is not trusted");
    } finally {
        await done();
    }
});
