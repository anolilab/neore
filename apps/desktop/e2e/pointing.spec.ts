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

import type { ElectronApplication, Locator, Page } from "@playwright/test";
import { _electron as electron, expect, test } from "@playwright/test";
import { build } from "esbuild";

const appDirectory = fileURLToPath(new URL("..", import.meta.url));
const SITE_PORT = Number(process.env.NEORE_E2E_PORT ?? 4399) + 50;
const SITE = `http://127.0.0.1:${String(SITE_PORT)}`;

const servers: http.Server[] = [];

/** `undefined` answers that a name and a password are needed. */
const serve = (port: number, answer: (url: string) => string | undefined, delayMs = 0): Promise<string> =>
    new Promise((resolve) => {
        const server = http.createServer((request, response) => {
            const url = request.url ?? "/";
            const isScript = url.endsWith(".js");

            setTimeout(() => {
                const body = answer(url);

                if (body === undefined) {
                    response.writeHead(401, { "www-authenticate": 'Basic realm="e2e"' });
                    response.end();

                    return;
                }

                response.setHeader("content-type", isScript ? "text/javascript" : "text/html");
                response.end(`${isScript ? "" : '<!doctype html><meta charset="utf-8">'}${body}`);
            }, delayMs);
        });

        servers.push(server);
        server.listen(port, "127.0.0.1", () => resolve(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}`));
    });

/** For an action that takes our view away, which can be gone before the action is answered. What follows it carries the proof. */
const evenIfUnanswered = async (action: Promise<unknown>): Promise<void> => {
    try {
        await action;
    } catch {
        // Expected: the page that was acted on is closed.
    }
};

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
/** A form with a field that takes the keyboard by itself, and buttons whose names are put together from filled fields elsewhere. */
let form = "";
let slowPage = "";
/** A booking form with a field named like one of the form's own properties: a form answers to the names of its fields. */
let travel = "";

const placed = (left: number, top: number, width = 200): string => `style="position: absolute; left: ${String(left)}px; top: ${String(top)}px; width: ${String(width)}px; height: 30px"`;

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

    form = await serve(0, (url) => (url === "/secret"
? undefined
: `<title>Form</title>
        <input id="auto" autofocus ${placed(20, 20)}>
        <button id="order" ${placed(20, 80, 120)}>Place order</button>
        <div role="button" aria-owns="town" ${placed(20, 140)}>Send</div>
        <button ${placed(20, 190)}><span aria-labelledby="other">Go</span></button>
        <input id="town" value="SecretTown" ${placed(300, 140, 100)}>
        <input id="other" value="SecretTown" ${placed(300, 190, 100)}>
        <div id="host" ${placed(20, 240, 300)}><input value="SecretTown" style="width: 80px"></div>
        <script>
            document.querySelector("#host").attachShadow({ mode: "open" }).innerHTML = "<button>Send it <slot></slot></button>";
            window.seen = [];
            for (const type of ["mousedown", "click", "keydown", "keypress", "beforeinput"]) {
                addEventListener(type, () => seen.push(type), true);
            }
        </script>`));
    travel = await serve(
        0,
        () => `<title>Trip</title><form style="margin: 0"><p ${placed(20, 20)}>Travellers</p><input type="number" name="children" ${placed(20, 80, 100)}><input name="parentNode" ${placed(20, 120, 100)}><input name="parentElement" ${placed(20, 160, 100)}><input name="labels" ${placed(20, 200, 100)}></form>`,
    );
    // A page that takes a while, for an agent's call that is still under way.
    slowPage = `${await serve(0, () => "<title>Slow</title>", 3000)}/`;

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

/** The app with the panel open beside the stand-in site. */
const launch = async (): Promise<{ app: ElectronApplication; controls: Page; done: () => Promise<void>; site: Page }> => {
    const userData = mkdtempSync(path.join(tmpdir(), "neore-e2e-pointing-"));

    writeFileSync(path.join(userData, "browser.json"), JSON.stringify({ enabled: true }));

    const app = await electron.launch({ args: [".", `--user-data-dir=${userData}`], cwd: appDirectory });
    const done = async (): Promise<void> => {
        await app.close();
        rmSync(userData, { force: true, recursive: true });
    };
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

    return { app, controls: await find(app, (url) => url.endsWith("/browser-window/browser.html")), done, site };
};

const go = async (controls: Page, url: string): Promise<void> => {
    const address = controls.locator("#address");

    await address.fill(url);
    await address.press("Enter");
};

/** Keys straight to the tab's page, past our view: what a page that took the keyboard would get. */
const typeInTab = (app: ElectronApplication, url: string): Promise<void> =>
    app.evaluate(async ({ webContents }, address) => {
        const contents = webContents.getAllWebContents().find((candidate) => candidate.getURL() === address);

        for (const keyCode of ["x", "Enter"]) {
            for (const type of ["keyDown", "char", "keyUp"] as const) {
                contents?.sendInputEvent({ keyCode, type });
            }
        }

        await new Promise((resolve) => {
            setTimeout(resolve, 300);
        });
    }, url);

const pickerHasKeyboard = (app: ElectronApplication): Promise<boolean> =>
    app.evaluate(({ webContents }) => webContents.getAllWebContents().find((candidate) => candidate.getURL().endsWith("/picker.html"))?.isFocused() === true);

test("a reload, a double click, a zoomed view and a lost one do not give the page what is meant for ours", async () => {
    const { app, controls, done } = await launch();
    const url = `${form}/`;

    try {
        await go(controls, url);
        await find(app, (candidate) => candidate === url);

        await controls.locator("#point").click();

        const picker = await find(app, (candidate) => candidate.endsWith("/browser-window/picker.html"));

        await picker.waitForLoadState();

        const words = picker.locator("#card-words");
        const note = picker.locator("#note");
        const card = picker.locator("#card");

        // Names put together from a filled field elsewhere, through an element that owns it, a child that is labelled by it, or a slot.
        for (const [top, text] of [
            [155, "Send"],
            [205, "Go"],
            [250, "Send it"],
        ] as const) {
            // eslint-disable-next-line no-await-in-loop -- one card after the other
            await picker.mouse.click(30, top);
            // eslint-disable-next-line no-await-in-loop -- as above
            await expect(words).toContainText(text);
            // eslint-disable-next-line no-await-in-loop -- as above
            await expect(words).not.toContainText("SecretTown");
            // eslint-disable-next-line no-await-in-loop -- as above
            await picker.locator("#cancel").click();
            // eslint-disable-next-line no-await-in-loop -- as above
            await expect(card).toBeHidden();
        }

        await picker.mouse.click(70, 100);
        await note.fill("First");
        await picker.locator("#add").click();
        await expect(card).toBeHidden();

        await picker.mouse.click(70, 100);
        await note.fill("Half a ");
        // The words in the card would be lost with our view.
        await expect(picker.locator("#hand-over")).toBeDisabled();
        // The Escape that closes an input method's list is not ours.
        await note.dispatchEvent("keydown", { bubbles: true, isComposing: true, key: "Escape" });
        await new Promise((resolve) => {
            setTimeout(resolve, 300);
        });
        await expect(card).toBeVisible();

        const reloads: [string, () => Promise<unknown>][] = [
            ["the page reloads itself", () => inPage(app, url, "location.reload()")],
            ["the reload button", () => controls.locator("#reload").click()],
            ["the address row", () => go(controls, url)],
        ];

        for (const [how, reload] of reloads) {
            // eslint-disable-next-line no-await-in-loop -- one reload after the other
            await inPage(app, url, "window.before = 1");
            // eslint-disable-next-line no-await-in-loop -- as above
            await reload();
            // eslint-disable-next-line no-await-in-loop -- as above
            await expect.poll(() => inPage(app, url, "window.before === undefined && document.readyState === 'complete'"), { message: how }).toBe(true);
            // eslint-disable-next-line no-await-in-loop -- as above
            await expect.poll(() => pickerHasKeyboard(app), { message: how }).toBe(true);
            // eslint-disable-next-line no-await-in-loop -- as above
            await typeInTab(app, url);
            // eslint-disable-next-line no-await-in-loop -- as above
            await expect(inPage(app, url, "[document.querySelector('#auto').value, window.seen]"), how).resolves.toEqual(["", []]);
            // eslint-disable-next-line no-await-in-loop -- as above
            await expect(note, how).toHaveValue("Half a ");
        }

        // With the app's window behind another, a reload takes nothing forward: the keys stay cancelled all the same.
        await app.evaluate(({ BrowserWindow }) => {
            const [window] = BrowserWindow.getAllWindows();

            Object.assign(window as object, { isFocused: () => false });
        });
        await inPage(app, url, "window.before = 1");
        await inPage(app, url, "location.reload()");
        await expect.poll(() => inPage(app, url, "window.before === undefined && document.readyState === 'complete'")).toBe(true);
        await new Promise((resolve) => {
            setTimeout(resolve, 300);
        });
        await expect(pickerHasKeyboard(app)).resolves.toBe(false);
        await typeInTab(app, url);
        await expect(inPage(app, url, "[document.querySelector('#auto').value, window.seen]")).resolves.toEqual(["", []]);
        await app.evaluate(({ BrowserWindow }) => {
            const [window] = BrowserWindow.getAllWindows();

            Reflect.deleteProperty(window as object, "isFocused");
        });

        await picker.locator("#cancel").click();
        await expect(card).toBeHidden();

        // The menu's zoom on our view: a place is still the same place of the page.
        await app.evaluate(({ webContents }) => {
            webContents
                .getAllWebContents()
                .find((candidate) => candidate.getURL().endsWith("/picker.html"))
                ?.setZoomFactor(1.5);
        });
        await picker.mouse.click(30 / 1.5, 205 / 1.5);
        // Visible, and another element than the card before: its words stay in the hidden card.
        await expect(card).toBeVisible();
        await expect(words).toContainText("button “Go”");
        await expect
            .poll(() =>
                app.evaluate(({ webContents }) => webContents.getAllWebContents().find((candidate) => candidate.getURL().endsWith("/picker.html"))?.getZoomFactor()),
            )
            .toBe(1);
        await picker.locator("#cancel").click();
        await expect(card).toBeHidden();

        // The second click of a double-click on "Put notes in message" arrives once our view has gone.
        await app.evaluate(async ({ webContents }, address) => {
            const all = webContents.getAllWebContents();
            const contents = all.find((candidate) => candidate.getURL() === address);

            // Not awaited: our view is gone before it answers.
            const picking = all.find((candidate) => candidate.getURL().endsWith("/picker.html"));

            void Promise.allSettled([picking?.executeJavaScript("window.neorePicker.handOver()")]);
            // Long enough for the panel to have taken it, well within the half second.
            await new Promise((resolve) => {
                setTimeout(resolve, 100);
            });

            for (const type of ["mouseDown", "mouseUp"] as const) {
                contents?.sendInputEvent({ button: "left", clickCount: 2, type, x: 60, y: 100 });
            }
        }, url);
        await pause(700);
        await expect(inPage(app, url, "window.seen")).resolves.toEqual([]);
        await pressInTab(app, url);
        await expect(inPage(app, url, "window.seen")).resolves.toContain("mousedown");

        // Our view's process ends: pointing ends, and nothing is held back from the page any more.
        await expect(controls.locator("#point")).toBeEnabled();
        await controls.locator("#point").click();
        await expect(controls.locator("#pointing")).toBeVisible();
        await find(app, (candidate) => candidate.endsWith("/browser-window/picker.html"));
        await crashPicker(app);
        await expect(controls.locator("#pointing")).toBeHidden();
    } finally {
        await done();
    }
});

const controlsHaveKeyboard = (app: ElectronApplication): Promise<boolean> =>
    app.evaluate(({ webContents }) => webContents.getAllWebContents().find((candidate) => candidate.getURL().endsWith("/browser-window/browser.html"))?.isFocused() === true);

/** Our view's process ends, which is an end nobody chose. */
const crashPicker = (app: ElectronApplication): Promise<void> =>
    app.evaluate(({ webContents }) => {
        webContents
            .getAllWebContents()
            .find((candidate) => candidate.getURL().endsWith("/picker.html"))
            ?.forcefullyCrashRenderer();
    });

/** The opener opens `child` in a tab of its own, and it is loaded. */
const openPopup = async (app: ElectronApplication, tabs: Locator, opener: string, child: string): Promise<void> => {
    await inPage(app, opener, `window.child = window.open(${JSON.stringify(child)}); 1`);
    await expect(tabs).toHaveCount(2);
    await expect.poll(() => inPage(app, child, "document.readyState")).toBe("complete");
};

/** The point button, and our view has the keyboard. */
const pointAtPage = async (app: ElectronApplication, controls: Page): Promise<void> => {
    await controls.locator("#point").click();
    await expect.poll(() => pickerHasKeyboard(app)).toBe(true);
};

const pause = (ms: number): Promise<void> =>
    new Promise((resolve) => {
        setTimeout(resolve, ms);
    });

test("a page gets no window of its own while pointed at, and no key after an end the person did not choose", async () => {
    const { app, controls, done } = await launch();
    const url = `${form}/`;
    const typed = "[document.querySelector('#auto').value, window.seen.includes('keydown')]";

    const pointAt = async (): Promise<Page> => {
        await controls.locator("#point").click();

        const picker = await find(app, (candidate) => candidate.endsWith("/browser-window/picker.html"));

        await expect.poll(() => pickerHasKeyboard(app)).toBe(true);

        return picker;
    };
    const loaded = async (): Promise<void> => {
        await expect.poll(() => inPage(app, url, "window.before === undefined && document.readyState === 'complete'")).toBe(true);
    };
    const reload = async (): Promise<void> => {
        await inPage(app, url, "window.before = 1");
        await inPage(app, url, "location.reload()");
        await loaded();
    };
    /** Our view's process ends, which is an end nobody chose. */
    const loseThePicker = async (): Promise<void> => {
        await pointAt();
        await crashPicker(app);
        await expect(controls.locator("#pointing")).toBeHidden();
    };
    /** The keyboard is the controls', on the line that says the keys are held: Enter would press a button or go to what is in the address row. */
    const controlsHoldNothing = async (how: string): Promise<void> => {
        await expect.poll(() => controlsHaveKeyboard(app), { message: how }).toBe(true);
        await expect.poll(() => focused(controls), { message: how }).toBe("keys-held");
    };
    const keysReachThePage = async (reaches: boolean, how: string): Promise<void> => {
        await typeInTab(app, url);
        await expect(inPage(app, url, typed), how).resolves.toEqual(reaches ? ["x", true] : ["", false]);
    };

    try {
        await go(controls, url);
        await find(app, (candidate) => candidate === url);

        const first = await pointAt();

        // A window of its own would take the front, and the keys would be its field's.
        await inPage(app, url, "window.open('/popup'); 1");
        await pause(500);
        await expect(controls.locator("#tabs [role=tab]")).toHaveCount(1);
        await expect(controls.locator("#pointing")).toBeVisible();
        await expect(pickerHasKeyboard(app)).resolves.toBe(true);

        await first.mouse.click(70, 100);
        await first.locator("#note").fill("Half a ");

        // The page's server asks for a name and a password: the panel asks, and pointing ends with a note half written.
        await inPage(app, url, "fetch('/secret'); 1");
        await expect(controls.locator("#question")).toBeVisible();
        await expect(controls.locator("#pointing")).toBeHidden();
        await controlsHoldNothing("after the page asked");
        await expect(controls.locator("#keys-held")).toBeVisible();
        // Tab goes on from there to nothing that does something: not the button beside the address, and not into the question.
        await pressInControls(app, "Tab");
        await expect.poll(async () => ["", "edge"].includes(await focused(controls))).toBe(true);
        await reload();
        await keysReachThePage(false, "after the page asked and loaded again");
        // Still the pointed page: no window of its own either.
        await inPage(app, url, "window.open('/popup'); 1");
        await pause(500);
        await expect(controls.locator("#tabs [role=tab]")).toHaveCount(1);

        // A press of the person's in the page.
        await pressInTab(app, url);
        await expect(controls.locator("#keys-held")).toBeHidden();
        await inPage(app, url, "document.querySelector('#auto').focus()");
        await keysReachThePage(true, "after a press in the page");

        const releases: [string, () => Promise<unknown>][] = [
            ["the reload button", () => controls.locator("#reload").click()],
            ["the address row", () => go(controls, url)],
        ];

        for (const [how, release] of releases) {
            // eslint-disable-next-line no-await-in-loop -- one release after the other
            await reload();
            // eslint-disable-next-line no-await-in-loop -- as above
            await loseThePicker();
            // eslint-disable-next-line no-await-in-loop -- as above
            await keysReachThePage(false, `before ${how}`);
            // eslint-disable-next-line no-await-in-loop -- as above
            await inPage(app, url, "window.before = 1");
            // eslint-disable-next-line no-await-in-loop -- as above
            await release();
            // eslint-disable-next-line no-await-in-loop -- as above
            await loaded();
            // eslint-disable-next-line no-await-in-loop -- as above
            await expect(controls.locator("#keys-held"), how).toBeHidden();
            // eslint-disable-next-line no-await-in-loop -- as above
            await keysReachThePage(true, how);
        }

        await reload();
        await loseThePicker();
        await controlsHoldNothing("after the picker was lost");
        await controls.locator("#new-tab").click();
        await controls.locator("#tabs [role=tab]").first().click();
        await keysReachThePage(true, "after another tab");

        // By the person's own choice the page has its keys back at once.
        const ends: [string, (picker: Page) => Promise<void>][] = [
            ["the point button", () => controls.locator("#point").click()],
            ["Escape", (picker) => evenIfUnanswered(picker.locator("#surface").press("Escape"))],
        ];

        for (const [how, end] of ends) {
            // eslint-disable-next-line no-await-in-loop -- one end after the other
            await reload();
            // eslint-disable-next-line no-await-in-loop -- as above
            await end(await pointAt());
            // eslint-disable-next-line no-await-in-loop -- as above
            await expect(controls.locator("#pointing")).toBeHidden();
            // eslint-disable-next-line no-await-in-loop -- as above
            await keysReachThePage(true, how);
        }
    } finally {
        await done();
    }
});

const focused = (controls: Page): Promise<string> => controls.evaluate(() => document.activeElement?.id ?? "");

/** A real key to the panel's controls, which moves their focus as the person's would. */
const pressInControls = (app: ElectronApplication, keyCode: string, modifiers: ("control" | "meta")[] = []): Promise<void> =>
    app.evaluate(
        ({ webContents }, [code, held]) => {
            const contents = webContents.getAllWebContents().find((candidate) => candidate.getURL().endsWith("/browser-window/browser.html"));

            for (const type of ["keyDown", "keyUp"] as const) {
                contents?.sendInputEvent({ keyCode: code, modifiers: held, type });
            }
        },
        [keyCode, modifiers] as const,
    );

test("a page that closes the tab takes nothing with it: the keys stay held for whatever comes on screen", async () => {
    const { app, controls, done } = await launch();
    const opener = `${form}/`;
    const child = `${form}/child`;
    const typed = "[document.querySelector('#auto').value, window.seen.includes('keydown')]";
    const tabs = controls.locator("#tabs [role=tab]");
    const line = controls.locator("#keys-held");

    const keysReach = async (url: string, reaches: boolean, how: string): Promise<void> => {
        await typeInTab(app, url);
        await expect(inPage(app, url, typed), how).resolves.toEqual(reaches ? ["x", true] : ["", false]);
    };
    const openChild = (): Promise<void> => openPopup(app, tabs, opener, child);
    const pointAt = (): Promise<void> => pointAtPage(app, controls);
    /** Our view's process ends: pointing ends, which nobody chose, and the keys of the page on screen are held. */
    const losePicker = async (): Promise<void> => {
        await crashPicker(app);
        await expect(line).toBeVisible();
    };
    const clickInMenu = (): Promise<void> =>
        app.evaluate(({ Menu }) => {
            Menu.getApplicationMenu()
                ?.items.flatMap((item) => item.submenu?.items ?? [])
                .find((item) => item.label === "Browser Panel")
                ?.click();
        });
    const reloadOpener = async (): Promise<void> => {
        await inPage(app, opener, "window.before = 1");
        await inPage(app, opener, "location.reload()");
        await expect.poll(() => inPage(app, opener, "window.before === undefined && document.readyState === 'complete'")).toBe(true);
    };
    const heldOpener = async (how: string): Promise<void> => {
        await expect(tabs, how).toHaveCount(1);
        await expect(line, how).toBeVisible();
        await reloadOpener();
        await keysReach(opener, false, how);
        // No window of its own for it either.
        await inPage(app, opener, "window.open('/popup'); 1");
        await pause(500);
        await expect(tabs, how).toHaveCount(1);
    };
    /** A press in the page gives it its keys back, and the line goes. */
    const pressBack = async (): Promise<void> => {
        await pressInTab(app, opener);
        await expect(line).toBeHidden();
        await inPage(app, opener, "document.querySelector('#auto').focus()");
        await keysReach(opener, true, "after a press");
        await reloadOpener();
    };

    try {
        await go(controls, opener);
        await find(app, (candidate) => candidate === opener);

        // The opener closes the pointed tab and loads again at once.
        await openChild();
        await pointAt();
        await inPage(app, opener, "window.child.close(); 1");
        await heldOpener("the opener closed the pointed tab");
        await expect.poll(() => focused(controls)).toBe("keys-held");
        await pressBack();

        // The pointed tab closes itself, and the opener loads again a moment later.
        await openChild();
        await pointAt();
        await inPage(app, child, "setTimeout(() => window.close(), 0); 1");
        await heldOpener("the pointed tab closed itself");
        await pressBack();

        // A tab whose keys are held already closes itself.
        await openChild();
        await pointAt();
        await losePicker();
        // The held page has the keyboard as it goes: it is the controls' then, not whatever would get it next.
        await app.evaluate(({ webContents }, address) => {
            webContents
                .getAllWebContents()
                .find((candidate) => candidate.getURL() === address)
                ?.focus();
        }, child);
        await expect.poll(() => controlsHaveKeyboard(app)).toBe(false);
        await inPage(app, child, "setTimeout(() => window.close(), 0); 1");
        // Looked at before the opener loads again, which takes the keyboard for itself.
        await expect(tabs).toHaveCount(1);
        await expect.poll(() => controlsHaveKeyboard(app)).toBe(true);
        await heldOpener("the held tab closed itself");
        await pressBack();

        // What the person does gives the keys back, each on its own: switching to the tab behind,
        await openChild();
        await pointAt();
        await losePicker();
        await tabs.first().click();
        await expect(line).toBeHidden();
        await keysReach(opener, true, "after switching tab");

        // closing the held tab by its button,
        await tabs.nth(1).click();
        await pointAt();
        await losePicker();
        await controls.locator("#tabs button[aria-label^='Close']").nth(1).click();
        await expect(tabs).toHaveCount(1);
        await expect(line).toBeHidden();
        await reloadOpener();
        await keysReach(opener, true, "after the tab's close button");

        // or with the shortcut,
        await reloadOpener();
        await openChild();
        await pointAt();
        await losePicker();
        await pressInControls(app, "W", [process.platform === "darwin" ? "meta" : "control"]);
        await expect(tabs).toHaveCount(1);
        await expect(line).toBeHidden();
        await reloadOpener();
        await keysReach(opener, true, "after the close shortcut");

        // and shutting the panel, by its button or in the menu.
        for (const [how, shut] of [
            ["the panel's button", () => controls.locator("#close-panel").click()],
            ["the menu", clickInMenu],
        ] as const) {
            // eslint-disable-next-line no-await-in-loop -- one way after the other
            await reloadOpener();
            // eslint-disable-next-line no-await-in-loop -- as above
            await openChild();
            // eslint-disable-next-line no-await-in-loop -- as above
            await pointAt();
            // eslint-disable-next-line no-await-in-loop -- as above
            await inPage(app, opener, "window.child.close(); 1");
            // eslint-disable-next-line no-await-in-loop -- as above
            await expect(line, how).toBeVisible();
            // eslint-disable-next-line no-await-in-loop -- as above
            await shut();
            // eslint-disable-next-line no-await-in-loop -- as above
            await expect(line, how).toBeHidden();
            // eslint-disable-next-line no-await-in-loop -- as above
            await clickInMenu();
            // eslint-disable-next-line no-await-in-loop -- as above
            await reloadOpener();
            // eslint-disable-next-line no-await-in-loop -- as above
            await keysReach(opener, true, how);
        }

        // The only tab closes itself: the panel stays with a blank one, and the app beside it gets no keys.
        await reloadOpener();
        await pointAt();
        await inPage(app, opener, "setTimeout(() => window.close(), 0); 1");
        await expect(controls.locator("#pointing")).toBeHidden();
        await expect(tabs).toHaveCount(1);
        await expect.poll(() => controlsHaveKeyboard(app)).toBe(true);
        await expect(controls.locator("#address")).toHaveValue("");
    } finally {
        await done();
    }
});

test("a popup that closes itself while the panel asks about it is gone from the panel, and the panel goes on", async () => {
    const { app, controls, done } = await launch();
    const opener = `${form}/`;
    const tabs = controls.locator("#tabs [role=tab]");

    try {
        await go(controls, opener);
        await find(app, (candidate) => candidate === opener);
        // A window that asks for a user name and password, and is closed by its opener while the question waits.
        await inPage(app, opener, "window.child = window.open('/secret'); 1");
        await expect(tabs).toHaveCount(2);
        await expect(controls.locator("#question")).toBeVisible();
        await inPage(app, opener, "window.child.close(); 1");
        await expect(tabs).toHaveCount(1);
        await expect(controls.locator("#question")).toBeHidden();
        // The panel still answers: the tab that is left is the opener, and a page can be opened in it.
        await go(controls, `${form}/child`);
        await find(app, (candidate) => candidate === `${form}/child`);
        await expect(tabs).toHaveCount(1);
    } finally {
        await done();
    }
});

test("a form with a field named children can be pointed at, as the form and what is in it", async () => {
    const { app, controls, done } = await launch();
    const url = `${travel}/`;

    try {
        await go(controls, url);
        await find(app, (candidate) => candidate === url);
        await controls.locator("#point").click();

        const picker = await find(app, (candidate) => candidate.endsWith("/browser-window/picker.html"));

        await picker.waitForLoadState();

        // The paragraph in the form, and the form's own field.
        for (const [top, text] of [
            [50, "Travellers"],
            [90, "input"],
        ] as const) {
            // eslint-disable-next-line no-await-in-loop -- one card after the other
            await picker.mouse.click(40, top);
            // eslint-disable-next-line no-await-in-loop -- as above
            await expect(picker.locator("#card-words")).toContainText(text);
            // eslint-disable-next-line no-await-in-loop -- as above
            await picker.locator("#cancel").click();
            // eslint-disable-next-line no-await-in-loop -- as above
            await expect(picker.locator("#card")).toBeHidden();
        }
    } finally {
        await done();
    }
});

test("a pointed tab that closes itself leaves the keyboard where the person put it, and takes it from a page that closes with it", async () => {
    const { app, controls, done } = await launch();
    const opener = `${form}/`;
    const child = `${form}/child`;
    const tabs = controls.locator("#tabs [role=tab]");
    const siteHasKeyboard = (): Promise<boolean | undefined> => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.webContents.isFocused());
    const openChild = (): Promise<void> => openPopup(app, tabs, opener, child);
    const pointAt = (): Promise<void> => pointAtPage(app, controls);

    try {
        await go(controls, opener);
        await find(app, (candidate) => candidate === opener);

        // The person moved on to the chat meanwhile: the keyboard stays there when the pointed tab closes itself.
        await openChild();
        await pointAt();
        await app.evaluate(({ BrowserWindow }) => {
            BrowserWindow.getAllWindows()[0]?.webContents.focus();
        });
        await expect.poll(() => pickerHasKeyboard(app)).toBe(false);
        await inPage(app, child, "setTimeout(() => window.close(), 0); 1");
        await expect(tabs).toHaveCount(1);
        await pause(500);
        expect(await controlsHaveKeyboard(app)).toBe(false);
        expect(await siteHasKeyboard()).toBe(true);
        // The keys of the tab behind are held after an end nobody chose; a press in it gives them back, and a window may open again.
        await pressInTab(app, opener);
        await expect(controls.locator("#keys-held")).toBeHidden();

        // A page that takes the keyboard and closes in the same breath is not the person moving on: the controls get it.
        await openChild();
        await pointAt();
        await app.evaluate(async ({ webContents }, address) => {
            const contents = webContents.getAllWebContents().find((candidate) => candidate.getURL() === address);

            contents?.focus();
            await contents?.executeJavaScript("window.close(); 1");
        }, child);
        await expect(tabs).toHaveCount(1);
        await expect.poll(() => controlsHaveKeyboard(app)).toBe(true);
    } finally {
        await done();
    }
});

test("says it waits while an agent's call runs, and that the page gets no clicks only once it does not", async () => {
    const { app, controls, done } = await launch();
    const ask = (question: object): Promise<{ ok?: { token: string } }> =>
        app.evaluate((_electron, asked) => (globalThis as unknown as { neoreShell: { agentBrowser: (value: unknown) => Promise<object> } }).neoreShell.agentBrowser(asked), {
            agent: { id: "bot1", name: "Ada" },
            threadId: "t1",
            ...question,
        });

    try {
        const first = await ask({ id: 1, input: { url: `${form}/` }, phase: "describe", tool: "browser_open" });

        await ask({ id: 2, phase: "run", token: first.ok?.token });
        // The agent's tab, beside the person's empty one.
        await controls.locator("#tabs [role=tab]").nth(1).click();
        await expect(controls.locator("#point")).toBeEnabled();

        const second = await ask({ id: 3, input: { url: slowPage }, phase: "describe", tool: "browser_open" });
        const running = ask({ id: 4, phase: "run", token: second.ok?.token });

        await pause(500);
        await controls.locator("#point").click();
        await expect(controls.locator("#pointing-text")).toHaveText("Waiting for the agent…");
        await running;
        await expect(controls.locator("#pointing-text")).toHaveText("Pointing. The page gets no clicks.");
    } finally {
        await done();
    }
});

for (const zoom of [1, 1.5]) {
    test(`points at a page and hands over notes, at ${String(zoom * 100)} %`, async () => {
        const { app, controls, done, site } = await launch();

        try {
            await go(controls, `${web}/`);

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
            await evenIfUnanswered(picker.locator("#hand-over").click());
            await expect(controls.locator("#notes-message")).toContainText("images or videos");
            await expect(controls.locator("#notes-count")).toHaveText("3 notes wait");
            await expect(controls.locator("#pointing")).toBeHidden();

            // With pointing over, the page gets its mouse back, after the half second a second click needs.
            await pause(700);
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
            await evenIfUnanswered(keys.keyboard.down("Escape"));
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
            await done();
        }
    });
}
