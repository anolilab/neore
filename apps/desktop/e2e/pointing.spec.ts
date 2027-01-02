/**
 * Pointing at a page of the browser panel in the real Electron: our view's picker, the page's protocol, the pictures and the hand-over to a
 * stand-in site. Input is sent to the picker's own page and, for the second layer, straight to the tab's page; that the view takes a real
 * mouse and that it shows the page through cannot be seen here (see the checklist in the change that added this).
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ElectronApplication, Page } from "@playwright/test";
import { _electron as electron, expect, test } from "@playwright/test";
import { build } from "esbuild";

const appDirectory = fileURLToPath(new URL("..", import.meta.url));
const SITE_PORT = Number(process.env.NEORE_E2E_PORT ?? 4399) + 50;
const SITE = `http://127.0.0.1:${String(SITE_PORT)}`;

const servers: http.Server[] = [];

const serve = (port: number, answer: (url: string) => string): Promise<string> =>
    new Promise((resolve) => {
        const server = http.createServer((request, response) => {
            const url = request.url ?? "/";
            const isScript = url.endsWith(".js");

            response.setHeader("content-type", isScript ? "text/javascript" : "text/html");
            response.end(`${isScript ? "" : '<!doctype html><meta charset="utf-8">'}${answer(url)}`);
        });

        servers.push(server);
        server.listen(port, "127.0.0.1", () => resolve(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}`));
    });

/** The stand-in site: takes each batch and answers with `window.answer`. */
const SITE_PAGE = `<title>site</title><textarea></textarea><script src="/reader.js"></script><script>
    window.batches = [];
    window.read = [];
    window.answer = "added";
    window.neoreNative?.onPageNotes?.(async () => {
        const batch = await window.neoreNative.takePageNotes();
        if (!batch) return;
        window.batches.push(batch);
        // The web app's own check, on the batch as it crossed the bridge.
        window.read.push(window.readPageNoteBatch(batch)?.notes.length ?? 0);
        await window.neoreNative.settlePageNotes({ id: batch.id, result: window.answer });
    });
</script>`;

/** Every field is red: none of it may be in a picture. */
const STYLE = `<style>body { margin: 0; background: #fff; height: 2000px } input, [contenteditable] { position: absolute; left: 20px; box-sizing: border-box; width: 200px; height: 30px; border: 0; background: #f00; color: transparent; outline: 0 }
    button { position: absolute; left: 20px; top: 200px; width: 120px; height: 40px }</style>`;

let web = "";

test.beforeAll(async () => {
    const built = await build({
        absWorkingDir: path.join(appDirectory, "..", "web"),
        bundle: true,
        entryPoints: ["src/features/chat/core/utils/page-note-batch.ts"],
        format: "iife",
        globalName: "neoreReader",
        write: false,
    });
    const reader = `${built.outputFiles[0]?.text ?? ""}\nwindow.readPageNoteBatch = neoreReader.readPageNoteBatch;`;

    await serve(SITE_PORT, (url) => (url === "/reader.js" ? reader : SITE_PAGE));

    const frame = await serve(0, () => `${STYLE}<input style="top: 10px" autocomplete="cc-number" value="4242"><button style="top: 60px; height: 30px">Pay now</button>`);
    const other = frame.replace("127.0.0.1", "localhost");

    web = await serve(0, () => `<title>Cart</title>${STYLE}
        <input style="top: 20px" aria-label="City" value="Bern">
        <input style="top: 60px" type="password" aria-label="Password" value="hunter2">
        <input style="top: 100px" aria-label="Diary">
        <div style="top: 140px" contenteditable>words of an editor</div>
        <button id="order" data-testid="place-order">Place order</button>
        <iframe src="${other}" style="position: absolute; left: 0; top: 260px; width: 300px; height: 100px; border: 0"></iframe>
        <script>
            window.seen = [];
            addEventListener("scroll", () => { window.activated ??= navigator.userActivation.hasBeenActive; }, { once: true });
            for (const type of ["pointerdown", "mousedown", "mouseup", "click", "mousemove", "keydown", "contextmenu"]) {
                addEventListener(type, () => seen.push(type), true);
            }
        </script>`);
    execFileSync(process.execPath, ["scripts/build.mjs"], { cwd: appDirectory, env: { ...process.env, NEORE_SITE_URL: SITE }, stdio: "inherit" });
});

test.afterAll(() => {
    for (const server of servers) {
        server.close();
    }
});

const find = async (app: ElectronApplication, matches: (url: string) => boolean): Promise<Page> => {
    await expect.poll(() => app.windows().some((page) => matches(page.url())), { timeout: 30_000 }).toBe(true);

    return app.windows().find((page) => matches(page.url())) as Page;
};

interface Batch {
    id: string;
    notes: { note: string; page: { address: string }; picture: { data: Record<number, number>; width: number }; spot: Record<string, unknown> }[];
}

const batches = (site: Page): Promise<Batch[]> =>
    site.evaluate(() =>
        (globalThis as unknown as { batches: Batch[] }).batches.map((batch) => {
            const notes = batch.notes.map((note) => {
                const data = [...(note.picture.data as unknown as Uint8Array)];

                return { ...note, picture: { ...note.picture, data } };
            });

            return { ...batch, notes };
        }),
    ) as unknown as Promise<Batch[]>;

/** An expression in a tab's page, run without counting as the person's action. */
const inPage = (app: ElectronApplication, url: string, expression: string): Promise<unknown> =>
    app.evaluate(async ({ webContents }, [address, code]) => {
        const contents = webContents.getAllWebContents().find((candidate) => candidate.getURL() === address);

        return (await contents?.executeJavaScript(code)) as unknown;
    }, [url, expression] as const);

/** What the stand-in site says about the next batch. */
const answerWith = (site: Page, result: string): Promise<unknown> => site.evaluate((word) => Object.assign(globalThis, { answer: word }), result);

const FIELD_VALUES = /Bern|hunter2|words of an editor|4242/u;

/** What is in a picture: its size, how much of it is the grey that covers a field, and whether any of it is as red as a field. */
const inspect = (app: ElectronApplication, bytes: number[]): Promise<{ grey: number; hasRed: boolean; width: number }> =>
    app.evaluate(({ nativeImage }, data) => {
        const image = nativeImage.createFromBuffer(Buffer.from(data));
        const dots = image.toBitmap();
        let grey = 0;
        let hasRed = false;

        for (let start = 0; start < dots.length; start += 4) {
            const [blue = 0, green = 0, red = 0] = [dots[start], dots[start + 1], dots[start + 2]];

            hasRed ||= red > 200 && green < 60 && blue < 60;
            grey += [blue, green, red].every((value) => Math.abs(value - 128) < 6) ? 1 : 0;
        }

        return { grey, hasRed, width: image.getSize().width };
    }, bytes);

/** The tab's page as the main process has it: events straight to it, past our view. */
const pressInTab = (app: ElectronApplication, url: string): Promise<void> =>
    app.evaluate(async ({ webContents }, address) => {
        const contents = webContents.getAllWebContents().find((candidate) => candidate.getURL() === address);

        for (const type of ["mouseMove", "mouseDown", "mouseUp"] as const) {
            contents?.sendInputEvent({ button: "left", clickCount: 1, type, x: 60, y: 220 });
        }

        await new Promise((resolve) => {
            setTimeout(resolve, 300);
        });
    }, url);

for (const zoom of [1, 1.5]) {
    test(`points at a page and hands over notes, at ${String(zoom * 100)} %`, async () => {
        const userData = mkdtempSync(path.join(tmpdir(), "neore-e2e-pointing-"));

        writeFileSync(path.join(userData, "browser.json"), JSON.stringify({ enabled: true }));

        const app = await electron.launch({ args: [".", `--user-data-dir=${userData}`], cwd: appDirectory });

        try {
            const site = await find(app, (url) => url.startsWith(SITE));

            // Room for the whole test page beside the site, also at 150 %.
            await app.evaluate(({ BrowserWindow }) => {
                BrowserWindow.getAllWindows()[0]?.setContentSize(1400, 900);
            });

            await app.evaluate(({ Menu }) => {
                Menu.getApplicationMenu()
                    ?.items.flatMap((item) => item.submenu?.items ?? [])
                    .find((item) => item.label === "Browser Panel")
                    ?.click();
            });

            const controls = await find(app, (url) => url.endsWith("/browser-window/browser.html"));
            const address = controls.locator("#address");

            await address.fill(`${web}/`);
            await address.press("Enter");

            const page = await find(app, (url) => url === `${web}/`);

            await app.evaluate(({ webContents }, { factor, url }) => {
                webContents
                    .getAllWebContents()
                    .find((contents) => contents.getURL() === url)
                    ?.setZoomFactor(factor);
            }, { factor: zoom, url: `${web}/` });

            // The page does show its fields. Taken by the app: a script of the test's own in the page would count as the person's action there.
            const shot = await app.evaluate(async ({ webContents }, url) => {
                const contents = webContents.getAllWebContents().find((candidate) => candidate.getURL() === url);

                const image = await contents?.capturePage();

                return [...(image?.toPNG() ?? [])];
            }, `${web}/`);

            await expect(inspect(app, shot)).resolves.toMatchObject({ hasRed: true });

            await controls.locator("#point").click();

            const picker = await find(app, (url) => url.endsWith("/browser-window/picker.html"));

            await picker.waitForLoadState();
            await expect(controls.locator("#pointing")).toBeVisible();

            /** A place of the page on our view. */
            const at = (x: number, y: number): { x: number; y: number } => {
                return { x: x * zoom, y: y * zoom };
            };
            const button = at(70, 220);

            await picker.mouse.move(button.x, button.y);
            await expect(picker.locator("#label")).toHaveText("button “Place order”");

            await picker.mouse.click(button.x, button.y);
            await expect(picker.locator("#card")).toBeVisible();
            await expect(picker.locator("#card-words")).toContainText("button “Place order”");
            await picker.locator("#note").fill("Too close to the edge");
            await picker.locator("#add").click();
            await expect(picker.locator("#card")).toBeHidden();

            // A box over the fields: none of them is in its picture.
            const from = at(5, 5);
            const to = at(260, 180);

            await picker.mouse.move(from.x, from.y);
            await picker.mouse.down();
            await picker.mouse.move(to.x, to.y, { steps: 4 });
            await picker.mouse.up();
            await expect(picker.locator("#card")).toBeVisible();
            await picker.locator("#note").fill("The fields");
            await picker.locator("#add").click();
            await expect(picker.locator("#card")).toBeHidden();

            // In a frame of another site, which has a process of its own.
            const pay = at(60, 335);

            await picker.mouse.click(pay.x, pay.y);
            await expect(picker.locator("#card-words")).toContainText("Pay now");
            await expect(picker.locator("#card-words")).toContainText("In a frame of http://localhost");
            await picker.locator("#note").fill("In the frame");
            await picker.locator("#add").click();
            await expect(picker.locator("#notes li")).toHaveCount(3);

            await expect(picker.locator("#card")).toBeHidden();

            // The wheel still scrolls the page.
            await picker.mouse.move(100, 100);
            await picker.mouse.wheel(0, 300);
            // Read by the app: a script of the test's own would itself count as the person's action.
            await expect.poll(() => inPage(app, `${web}/`, "window.scrollY")).toBeGreaterThan(0);
            // The turn of the wheel was no action of the person's to the page, as it noted itself while it scrolled.
            await expect(inPage(app, `${web}/`, "window.activated")).resolves.toBe(false);

            // The page got nothing of all of it, not even what is sent straight to it.
            await page.evaluate(() => window.scrollTo(0, 0));
            await pressInTab(app, `${web}/`);
            expect(await page.evaluate(() => (globalThis as unknown as { seen: string[] }).seen)).toEqual([]);

            // Refused: the notes come back to the panel.
            await answerWith(site, "wrong-mode");
            await picker.locator("#hand-over").click();
            await expect(controls.locator("#notes-message")).toContainText("images or videos");
            await expect(controls.locator("#notes-count")).toHaveText("3 notes wait");
            await expect(controls.locator("#pointing")).toBeHidden();

            // With pointing over, the page gets its mouse back.
            await pressInTab(app, `${web}/`);
            expect(await page.evaluate(() => (globalThis as unknown as { seen: string[] }).seen)).toContain("mousedown");

            await answerWith(site, "added");
            await controls.locator("#notes-hand-over").click();
            await expect(controls.locator("#notes-waiting")).toBeHidden();

            expect(await site.evaluate(() => (globalThis as unknown as { read: number[] }).read)).toEqual([3, 3]);

            const [, taken] = await batches(site);

            expect(taken?.notes.map(({ note }) => note)).toEqual(["Too close to the edge", "The fields", "In the frame"]);
            expect(taken?.notes[0]?.spot).toMatchObject({ id: "order", kind: "element", name: "Place order", tag: "button", testId: "place-order" });
            expect(taken?.notes[1]?.spot).toMatchObject({ kind: "area" });
            expect(taken?.notes[2]?.spot).toMatchObject({ frameSite: expect.stringContaining("http://localhost"), name: "Pay now" });
            expect(taken?.notes[0]?.page.address).toBe(`${web}/`);

            const notes = taken?.notes ?? [];

            for (const [index, { picture }] of notes.entries()) {
                // eslint-disable-next-line no-await-in-loop -- one after the other
                const seen = await inspect(app, Object.values(picture.data));

                expect(seen.hasRed, `picture ${String(index)}`).toBe(false);
                // It is a picture of the page, and a covered field is in it.
                expect(seen.width, `picture ${String(index)}`).toBeGreaterThanOrEqual(200);
                expect(seen.grey, `picture ${String(index)}`).toBeGreaterThan(1000);
            }

            expect(JSON.stringify(taken?.notes.map(({ spot }) => spot))).not.toMatch(FIELD_VALUES);

            // By the keyboard alone: the shortcut, a cross moved by arrows, Enter, a box from Space, and Escape twice.
            // Sent by the app: the panel takes it before the page of its controls, where the test's own key presses begin.
            await app.evaluate(({ webContents }) => {
                const contents = webContents.getAllWebContents().find((candidate) => candidate.getURL().endsWith("/browser-window/browser.html"));

                contents?.sendInputEvent({ keyCode: "E", modifiers: [process.platform === "darwin" ? "meta" : "control", "shift"], type: "keyDown" });
            });
            await expect(controls.locator("#pointing")).toBeVisible();

            const keys = await find(app, (url) => url.endsWith("/browser-window/picker.html"));

            await keys.waitForLoadState();

            const surface = keys.locator("#surface");
            const crossAt = (): Promise<number[]> => keys.locator("#cross").evaluate((cross: HTMLElement) => [Number(cross.style.left.replace("px", "")), Number(cross.style.top.replace("px", ""))]);

            await surface.press("ArrowRight");

            const [left = 0, top = 0] = await crossAt();

            await surface.press("ArrowRight");
            await surface.press("Shift+ArrowDown");
            await expect(crossAt()).resolves.toEqual([left + 10, top + 50]);
            await surface.press("Enter");
            await expect(keys.locator("#card")).toBeVisible();
            await keys.locator("#note").press("Escape");
            await expect(keys.locator("#card")).toBeHidden();
            await surface.press(" ");
            await surface.press("Shift+ArrowLeft");
            await surface.press("Shift+ArrowUp");
            await surface.press("Enter");
            await expect(keys.locator("#card-words")).toContainText("An area in ");
            await keys.locator("#note").press("Escape");
            await expect(keys.locator("#card")).toBeHidden();
            // Down only: it ends pointing, and our view is gone before the key comes up.
            await surface.focus();
            await keys.keyboard.down("Escape");
            await expect(controls.locator("#pointing")).toBeHidden();

            // Another tab ends pointing, and so does a page that asks the person something.
            await controls.locator("#point").click();
            await expect(controls.locator("#pointing")).toBeVisible();
            await controls.locator("#new-tab").click();
            await expect(controls.locator("#pointing")).toBeHidden();
            await expect(controls.locator("#point")).toBeDisabled();
            await controls.locator("#tabs [role=tab]").first().click();
            await controls.locator("#point").click();
            await expect(controls.locator("#pointing")).toBeVisible();
            // Playwright answers every dialog itself unless somebody listens.
            page.on("dialog", () => {});
            await page.evaluate(() => {
                setTimeout(() => {
                    // eslint-disable-next-line no-alert -- the page asks the person something, which is what ends pointing
                    alert("stop");
                }, 0);
            });
            await expect(controls.locator("#question")).toBeVisible();
            await expect(controls.locator("#pointing")).toBeHidden();

            // A chat in a window of its own is offered none of it.
            await site.evaluate(() =>
                (globalThis as unknown as { neoreNative: { openThreadWindow: (id: string) => Promise<void> } }).neoreNative.openThreadWindow("t1"),
            );

            const popped = await find(app, (url) => url.startsWith(SITE) && url.includes("t1"));

            await popped.waitForLoadState();
            expect(
                await popped.evaluate(() => {
                    const native = (globalThis as unknown as { neoreNative: { capabilities: string[]; takePageNotes?: unknown } }).neoreNative;

                    return [native.capabilities.includes("page-notes"), typeof native.takePageNotes];
                }),
            ).toEqual([false, "undefined"]);
        } finally {
            await app.close();
            rmSync(userData, { force: true, recursive: true });
        }
    });
}
