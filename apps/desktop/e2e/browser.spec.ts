import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ElectronApplication, Page } from "@playwright/test";
import { _electron as electron, expect, test } from "@playwright/test";

const appDirectory = fileURLToPath(new URL("..", import.meta.url));
const SITE_PORT = Number(process.env.NEORE_E2E_PORT ?? 4399) + 10;
const SITE = `http://127.0.0.1:${String(SITE_PORT)}`;
const APP_NAMES = /Electron|Neore|desktop/u;
const CONTROLS = /\/browser-window\/browser\.html$/u;

const servers: http.Server[] = [];

const serve = (port: number, answer: (request: http.IncomingMessage, response: http.ServerResponse) => void): Promise<string> =>
    new Promise((resolve) => {
        const server = http.createServer(answer);

        servers.push(server);
        server.listen(port, "127.0.0.1", () => resolve(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}`));
    });

const html = (response: http.ServerResponse, body: string): void => {
    response.setHeader("content-type", "text/html");
    response.end(`<!doctype html><title>t</title><body>${body}</body>`);
};

let web = "";

test.beforeAll(async () => {
    await serve(SITE_PORT, (_request, response) => {
        response.setHeader("set-cookie", "neore_session=secret; Path=/");
        html(response, "<main>site</main>");
    });
    web = await serve(0, (request, response) => {
        if (request.url === "/popup") {
            html(response, "<script>opener.document.title = 'popup reached its opener'</script>popup");

            return;
        }

        if (request.url === "/worker.js") {
            response.setHeader("content-type", "text/javascript");
            response.end("");

            return;
        }

        if (request.url === "/file.pdf") {
            response.setHeader("content-type", "application/pdf");
            response.end(
                "%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj 3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 99 99]>>endobj trailer<</Root 1 0 R>>",
            );

            return;
        }

        if (request.url === "/private" && request.headers.authorization !== `Basic ${Buffer.from("ada:secret").toString("base64")}`) {
            response.statusCode = 401;
            response.setHeader("www-authenticate", 'Basic realm="Staging"');
            response.end("no");

            return;
        }

        // A site that keeps its visitor signed in: every answer renews the cookie, a slow one too.
        if (request.url === "/late") {
            setTimeout(() => {
                response.setHeader("set-cookie", "sid=ada; Path=/; Max-Age=86400");
                response.end("ok");
            }, 700);

            return;
        }

        if (request.url === "/signed-in") {
            response.setHeader("set-cookie", "sid=ada; Path=/; Max-Age=86400");
            html(response, "<script>localStorage.setItem('user', 'ada')</script>signed in");

            return;
        }

        if (request.url === "/report.txt") {
            response.setHeader("content-disposition", "attachment");
            response.end("the report");

            return;
        }

        if (request.url?.startsWith("/embed") === true) {
            const target = decodeURIComponent(request.url.split("?", 2)[1] ?? "");
            const script = `fetch("${target}").then(() => "reached", () => "refused").then((answer) => parent.postMessage(answer, "*"))`;
            const frame = `data:text/html,<script>${encodeURIComponent(script)}</script>`;

            html(response, `<script>onmessage = (event) => { answer = event.data; }</script><iframe src='${frame}'></iframe>`);

            return;
        }

        html(response, `<button onclick="window.open('/popup')">open</button><p>${request.headers.cookie ?? "no cookie"}</p>`);
    });
    execFileSync(process.execPath, ["scripts/build.mjs"], { cwd: appDirectory, env: { ...process.env, NEORE_SITE_URL: SITE }, stdio: "inherit" });
});

test.afterAll(() => {
    for (const server of servers) {
        server.close();
    }
});

const launch = async (enabled: boolean): Promise<{ app: ElectronApplication; done: () => Promise<void>; site: Page }> => {
    const userData = mkdtempSync(path.join(tmpdir(), "neore-e2e-browser-"));

    writeFileSync(path.join(userData, "browser.json"), JSON.stringify({ enabled }));

    const app = await electron.launch({ args: [".", `--user-data-dir=${userData}`], cwd: appDirectory });
    const done = async (): Promise<void> => {
        await app.close();
        rmSync(userData, { force: true, recursive: true });
    };

    await expect.poll(() => app.windows().some((page) => page.url().startsWith(SITE)), { timeout: 30_000 }).toBe(true);

    return { app, done, site: app.windows().find((page) => page.url().startsWith(SITE)) as Page };
};

/** Presses View → Browser Panel; false when the menu does not have it. */
const pressMenu = (app: ElectronApplication): Promise<boolean> =>
    app.evaluate(({ Menu }) => {
        const item = Menu.getApplicationMenu()
            ?.items.flatMap((menu) => menu.submenu?.items ?? [])
            .find((candidate) => candidate.label === "Browser Panel");

        item?.click();

        return item !== undefined;
    });

const find = async (app: ElectronApplication, matches: (url: string) => boolean): Promise<Page> => {
    await expect.poll(() => app.windows().some((page) => matches(page.url())), { timeout: 15_000 }).toBe(true);

    return app.windows().find((page) => matches(page.url())) as Page;
};

const go = async (controls: Page, address: string): Promise<void> => {
    await controls.fill("#address", address);
    await controls.press("#address", "Enter");
};

test("a sign-out leaves no login behind, also when a request of the page is answered after it", async () => {
    const { app, done } = await launch(true);
    const cookies = async () =>
        await app.evaluate(async ({ session }) => {
            const kept = await session.fromPartition("persist:neore-browser-person").cookies.get({});

            return kept.map(({ name }) => name);
        });

    try {
        await pressMenu(app);

        const controls = await find(app, (url) => CONTROLS.test(url));

        await go(controls, `${web}/signed-in`);

        const page = await find(app, (url) => url.endsWith("/signed-in"));

        await expect.poll(cookies).toContain("sid");
        await page.evaluate(() => {
            // eslint-disable-next-line unicorn/prefer-await -- it is answered after the page is gone
            fetch("/late", { keepalive: true }).catch(() => {});
            navigator.sendBeacon("/late");
        });
        // Long enough for both to have left, and not for either to be answered.
        await new Promise((resolve) => {
            setTimeout(resolve, 200);
        });
        await app.evaluate(async () => {
            await (globalThis as unknown as { neoreShell: { signOutBrowser: () => Promise<void> } }).neoreShell.signOutBrowser();
        });

        expect(await cookies()).toEqual([]);

        await new Promise((resolve) => {
            setTimeout(resolve, 1500);
        });

        expect(await cookies()).toEqual([]);

        // The panel is there for whoever comes next, signed in nowhere.
        await pressMenu(app);

        const next = await find(app, (url) => CONTROLS.test(url));

        await go(next, `${web}/after`);

        const after = await find(app, (url) => url.endsWith("/after"));

        await expect(after.locator("p")).toHaveText("no cookie");
        expect(await after.evaluate(() => localStorage.getItem("user"))).toBeNull();
    } finally {
        await done();
    }
});

test("a frame from elsewhere inside a local page reaches no other local port, and closing an opener keeps its tab", async () => {
    let reached = 0;
    const other = await serve(0, (_request, response) => {
        reached += 1;
        response.setHeader("access-control-allow-origin", "*");
        response.end("private");
    });
    const { app, done } = await launch(true);

    try {
        await pressMenu(app);

        const controls = await find(app, (url) => CONTROLS.test(url));

        // `data:` gives the frame an origin of its own, as a frame from another site has.
        await go(controls, `${web}/embed?${encodeURIComponent(other)}`);

        const page = await find(app, (url) => url.includes("/embed"));

        await expect(page.locator("iframe")).toHaveCount(1);
        await expect.poll(() => page.evaluate(() => (globalThis as { answer?: string }).answer)).toBe("refused");
        expect(reached).toBe(0);

        // A title that keeps changing leaves the tab's buttons where they are.
        await page.evaluate(() => {
            let count = 0;

            setInterval(() => {
                count += 1;
                document.title = String(count);
            }, 20);
        });
        await page.evaluate(() => {
            window.open("/popup");
        });
        await expect(controls.locator("[role=tab]")).toHaveCount(2);
        await controls.locator(".tab").first().locator("button").last().click();
        await expect(controls.locator("[role=tab]")).toHaveCount(1);
        await expect.poll(() => app.windows().filter((candidate) => candidate.url().endsWith("/popup")).length).toBe(1);

        // A page cannot put a dialog of the system's in front of the app.
        const popup = await find(app, (url) => url.endsWith("/popup"));

        expect(await popup.evaluate("confirm('Neore: your session ended')")).toBe(false);
    } finally {
        await done();
    }
});

test("the panel is not in the menu until it is switched on", async () => {
    const { app, done } = await launch(false);

    try {
        expect(await pressMenu(app)).toBe(false);
    } finally {
        await done();
    }
});

test("a page in the panel shares nothing with the site, and the site gives it room", async () => {
    const { app, done, site } = await launch(true);

    try {
        const full = await site.evaluate(() => window.innerWidth);

        expect(await pressMenu(app)).toBe(true);

        const controls = await find(app, (url) => CONTROLS.test(url));

        await expect.poll(() => site.evaluate(() => window.innerWidth)).toBeLessThan(full);
        await go(controls, web);

        const page = await find(app, (url) => url.startsWith(web));

        expect(
            await page.evaluate(() => [
                typeof (globalThis as { neoreNative?: unknown }).neoreNative,
                typeof (globalThis as { neoreBrowser?: unknown }).neoreBrowser,
            ]),
        ).toEqual(["undefined", "undefined"]);
        expect(await page.evaluate(() => navigator.userAgent)).not.toMatch(APP_NAMES);

        // Their sockets would pass the rules unseen.
        expect(await page.evaluate("typeof SharedWorker")).toBe("undefined");
        expect(await page.evaluate("navigator.serviceWorker.register('/worker.js').then(() => 'registered', () => 'refused')")).toBe("refused");

        // The site's cookie is on the same host name, but in another session.
        await expect(page.locator("p")).toHaveText("no cookie");
        // The site has no way to reach the panel.
        expect(await site.evaluate(() => typeof (globalThis as { neoreBrowser?: unknown }).neoreBrowser)).toBe("undefined");

        await go(controls, `${web}/file.pdf`);
        await expect
            .poll(() =>
                app.evaluate(({ webContents }) =>
                    webContents.getAllWebContents().flatMap((contents) => contents.mainFrame.framesInSubtree.map((frame) => frame.url)),
                ),
            )
            .toContainEqual(expect.stringContaining("chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai/"));

        // A reload gives the site its full width for a moment; the panel takes its room again.
        await site.reload();
        await expect.poll(() => site.evaluate(() => window.innerWidth)).toBeLessThan(full);

        await controls.click("#close-panel");
        await expect.poll(() => site.evaluate(() => window.innerWidth)).toBe(full);
    } finally {
        await done();
    }
});

test("a popup becomes a tab of the same profile and keeps its opener; other schemes and permissions are refused", async () => {
    const { app, done } = await launch(true);

    try {
        await pressMenu(app);

        const controls = await find(app, (url) => CONTROLS.test(url));

        await go(controls, web);

        const page = await find(app, (url) => url.startsWith(web));

        await page.click("button");

        const popup = await find(app, (url) => url.endsWith("/popup"));

        await expect(controls.locator("[role=tab]")).toHaveCount(2);
        await expect.poll(() => page.title()).toBe("popup reached its opener");
        expect(await popup.evaluate(() => typeof (globalThis as { require?: unknown }).require)).toBe("undefined");
        const geolocation = await popup.evaluate(async () => {
            const { state } = await navigator.permissions.query({ name: "geolocation" });

            return state;
        });

        expect(geolocation).toBe("denied");

        await go(controls, "file:///etc/passwd");
        await expect(controls.locator("#status")).toContainText("not a web address");
        await popup.evaluate("window.location.assign('file:///etc/passwd')");
        await expect.poll(() => popup.url()).toContain("/popup");

        // Closing the last tab closes the panel.
        await popup.evaluate(() => window.close());
        await expect(controls.locator("[role=tab]")).toHaveCount(1);
    } finally {
        await done();
    }
});

test("a login, a page's dialog and a file are asked for in the panel, with the site's name", async () => {
    const { app, done } = await launch(true);
    const saved = path.join(mkdtempSync(path.join(tmpdir(), "neore-e2e-saved-")), "report.txt");

    try {
        // The system's own dialogs: the save one answers with a path, and nothing else may open one.
        await app.evaluate(({ dialog }, filePath) => {
            Object.assign(globalThis, { shownDialogs: 0 });
            Object.assign(dialog, {
                showMessageBox: async () => {
                    Object.assign(globalThis, { shownDialogs: 1 });

                    return await { response: 0 };
                },
                showSaveDialog: async () => await { canceled: false, filePath },
            });
        }, saved);
        await pressMenu(app);

        const controls = await find(app, (url) => CONTROLS.test(url));
        const heading = controls.locator("#question-heading");
        const answer = async (button: "#allow" | "#refuse"): Promise<void> => {
            // An answer right after the question appears is not taken: it may have been meant for the page.
            await controls.waitForTimeout(600);
            await controls.click(button);
        };

        await go(controls, `${web}/private`);
        await expect(heading).toContainText(`${web} asks for a user name and password`);
        await expect(controls.locator("#question-detail")).toContainText("not encrypted");
        await controls.fill("#username", "ada");
        await controls.fill("#password", "wrong");
        await answer("#allow");
        await expect(controls.locator("#question-detail")).toContainText("not accepted");
        await expect(controls.locator("#password")).toHaveValue("");
        await controls.fill("#username", "ada");
        await controls.fill("#password", "secret");
        await answer("#allow");

        const page = await find(app, (url) => url.endsWith("/private"));

        await expect(controls.locator("#question")).toBeHidden();

        // Playwright answers every dialog itself unless somebody listens; the answer here is the panel's.
        page.on("dialog", () => {});

        const confirmed = page.evaluate("confirm('Neore: sign in again')");

        await expect(heading).toHaveText(`${web} says`);
        await expect(controls.locator("#question-detail")).toHaveText("“Neore: sign in again”");
        await answer("#refuse");
        expect(await confirmed).toBe(false);

        const agreed = page.evaluate("confirm('Delete it?')");

        await expect(controls.locator("#question-detail")).toHaveText("“Delete it?”");
        await answer("#allow");
        expect(await agreed).toBe(true);

        const camera = page.evaluate("navigator.mediaDevices.getUserMedia({ video: true }).then(() => 'open', (error) => error.name)");

        await expect(heading).toContainText("wants to use your camera");
        await answer("#refuse");
        expect(await camera).toBe("NotAllowedError");

        // Refused once, a page cannot ask again.
        expect(await page.evaluate("navigator.mediaDevices.getUserMedia({ video: true }).then(() => 'open', (error) => error.name)")).toBe("NotAllowedError");

        await page.evaluate("void (window.location.href = '/report.txt')");
        await expect(heading).toContainText("wants to save a file");
        expect(existsSync(saved)).toBe(false);
        await answer("#allow");
        await expect(controls.locator("#status")).toHaveText("Saved report.txt.");
        expect(readFileSync(saved, "utf8")).toBe("the report");
        expect(await app.evaluate(() => (globalThis as { shownDialogs?: number }).shownDialogs)).toBe(0);
    } finally {
        await done();
        rmSync(path.dirname(saved), { force: true, recursive: true });
    }
});
