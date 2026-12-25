import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ElectronApplication, Page } from "@playwright/test";
import { _electron as electron, expect, test } from "@playwright/test";

const appDirectory = fileURLToPath(new URL("..", import.meta.url));
const SITE_PORT = Number(process.env.NEORE_E2E_PORT ?? 4399) + 30;
const SITE = `http://127.0.0.1:${String(SITE_PORT)}`;
const servers: http.Server[] = [];

const serve = (port: number, answer: (url: string) => string): Promise<string> =>
    new Promise((resolve) => {
        const server = http.createServer((request, response) => {
            response.setHeader("content-type", "text/html");
            response.end(`<!doctype html><meta charset="utf-8">${answer(request.url ?? "/")}`);
        });

        servers.push(server);
        server.listen(port, "127.0.0.1", () => resolve(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}`));
    });

/** Every field is one plain colour: red where nothing may be seen, blue where it may. */
const STYLE = `<style>body { margin: 0; background: #fff } input { position: absolute; left: 20px; box-sizing: border-box; width: 200px; height: 30px; border: 0; color: transparent; caret-color: transparent; outline: 0 }
    .secret { background: #f00 } .plain { background: #00f } button { position: absolute; left: 20px; top: 320px; width: 100px; height: 40px }</style>`;

let web = "";
/** Secret fields where they are easily missed: hidden from the accessibility tree, in frames that are scaled, turned, zoomed or many, in a closed shadow root. */
let odd = "";

test.beforeAll(async () => {
    await serve(SITE_PORT, () => "<title>site</title><textarea></textarea>");

    const frame = await serve(0, () => `${STYLE}<input class="secret" style="top: 10px" aria-label="Card" autocomplete="cc-number" value="4242">`);
    const other = frame.replace("127.0.0.1", "localhost");
    const CARD = '<input class="secret" style="position: static" autocomplete="cc-number" value="4242">';

    odd = await serve(
        0,
        (url) => (url.startsWith("/small")
? `<style>body { margin: 0; overflow: hidden } input { width: 30px; height: 10px; border: 0; background: #f00; display: block }</style><input autocomplete="cc-number" value="4">`
: `<title>Odd</title>${STYLE}
        <p>${'<iframe src="/small" width="34" height="14" style="border: 0"></iframe>'.repeat(40)}</p>
        <div aria-hidden="true">${CARD}</div>
        <input role="button" class="secret" style="position: static" autocomplete="cc-number" value="4242">
        <div id="host"></div>
        <iframe aria-hidden="true" src="${other}" width="240" height="50"></iframe><iframe role="presentation" src="${other}" width="240" height="50"></iframe><object data="${other}" type="text/html" width="240" height="50"></object>
        <iframe src="${other}" width="240" height="50" style="transform: scale(1.4); margin: 30px 80px"></iframe><iframe src="${other}" width="240" height="50" style="transform: rotate(180deg)"></iframe>
        <iframe src="/" width="240" height="50" style="zoom: 1.3"></iframe>
        <iframe src="/outer" width="300" height="80"></iframe><object data="/nothing" type="application/x-nothing" width="240" height="30">${CARD}</object>
        <button>Go</button>
        <script>
            const host = document.getElementById("host");
            host.attachShadow({ mode: "closed" }).innerHTML = '<input autocomplete="cc-csc" value="123" style="background: #f00; border: 0; width: 200px; height: 20px; color: transparent">';
            if (window !== top) { document.body.innerHTML = '<input class="secret" style="top: 10px" autocomplete="cc-number" value="4">'; }
        </script>`),
    );

    web = await serve(0, () => `<title>Form</title>${STYLE}
        <input class="secret" style="top: 20px" type="password" aria-label="Password" value="hunter2">
        <input class="secret" style="top: 60px" aria-label="Code" autocomplete="one-time-code">
        <input class="plain" style="top: 100px" aria-label="City" value="Bern">
        <input class="plain" id="mine" style="top: 140px" aria-label="Diary">
        <iframe src="${frame.replace("127.0.0.1", "localhost")}" style="position: absolute; left: 0; top: 200px; width: 300px; height: 60px; border: 0"></iframe>
        <div id="note" class="plain" contenteditable style="position: absolute; left: 20px; top: 270px; width: 200px; height: 30px; color: transparent"></div>
        <button onclick="document.querySelector('[type=password]').type = 'text'">Show</button>`);

    execFileSync(process.execPath, ["scripts/build.mjs"], { cwd: appDirectory, env: { ...process.env, NEORE_SITE_URL: SITE }, stdio: "inherit" });
});

test.afterAll(() => {
    for (const server of servers) {
        server.close();
    }
});

interface Answer {
    error?: string;
    ok?: { detail: string; output: string; token: string };
}

interface Shell {
    agentBrowser: (question: unknown) => Promise<Answer>;
    openRecording: (id: string) => Promise<void>;
}

const counter = { id: 0 };
const ask = (app: ElectronApplication, question: object): Promise<Answer> => {
    counter.id += 1;

    return app.evaluate((_electron, asked) => (globalThis as unknown as { neoreShell: Shell }).neoreShell.agentBrowser(asked), {
        agent: { id: "bot1", name: "Ada" },
        id: counter.id,
        threadId: "t1",
        ...question,
    });
};

const call = async (app: ElectronApplication, tool: string, input: object): Promise<string> => {
    const { ok } = await ask(app, { input, phase: "describe", tool });
    const run = await ask(app, { phase: "run", token: ok?.token });

    if (run.ok === undefined) {
        throw new Error(run.error);
    }

    return run.ok.output;
};

const refOf = (output: string, name: string): number => Number(new RegExp(String.raw`\[(\d+)\] [\w ]+ "${name}"`, "u").exec(output)?.[1]);

/** The colour of a picture at a point of the page, and whether anything in it is as red as the fields that hold secrets. */
const look = (app: ElectronApplication, file: string, page: number, points: [number, number][]): Promise<{ colours: number[][]; hasRed: boolean }> =>
    app.evaluate(
        ({ nativeImage }, { at, jpeg, width }) => {
            const image = nativeImage.createFromBuffer(Buffer.from(jpeg, "base64"));
            const size = image.getSize();
            const dots = image.toBitmap();
            const colourAt = (x: number, y: number): number[] => {
                const start = (Math.round((y * size.width) / width) * size.width + Math.round((x * size.width) / width)) * 4;

                return [dots[start + 2] ?? 0, dots[start + 1] ?? 0, dots[start] ?? 0];
            };
            let hasRed = false;

            for (let start = 0; start < dots.length; start += 4) {
                hasRed ||= (dots[start + 2] ?? 0) > 200 && (dots[start + 1] ?? 0) < 60 && (dots[start] ?? 0) < 60;
            }

            return { colours: at.map(([x, y]) => colourAt(x, y)), hasRed };
        },
        { at: points, jpeg: readFileSync(file).toString("base64"), width: page },
    );

interface Recorded {
    pictures: string[];
    steps: { caption: string; height: number; width: number }[];
}

/** The one recording there is, once the agent's tab is closed. */
const recordingOf = async (app: ElectronApplication, userData: string): Promise<Recorded> => {
    const folder = path.join(userData, "browser-recordings");
    const kept = (): string[] => (existsSync(folder) ? readdirSync(folder).filter((name) => !name.endsWith(".new")) : []);
    const controls = app.windows().find((window) => window.url().endsWith("/browser-window/browser.html")) as Page;

    await controls.locator("button[aria-label^='Close']").first().click();
    await expect.poll(() => kept().length, { timeout: 15_000 }).toBe(1);

    const [id = ""] = kept();
    const { steps } = JSON.parse(readFileSync(path.join(folder, id, "recording.json"), "utf8")) as Pick<Recorded, "steps">;

    return { pictures: steps.map((_step, index) => path.join(folder, id, `${String(index)}.jpg`)), steps };
};

const launch = async (): Promise<{ app: ElectronApplication; done: () => Promise<void>; userData: string }> => {
    const userData = mkdtempSync(path.join(tmpdir(), "neore-e2e-recording-"));

    writeFileSync(path.join(userData, "browser.json"), JSON.stringify({ enabled: true, record: true }));

    const app = await electron.launch({ args: [".", `--user-data-dir=${userData}`], cwd: appDirectory });

    await expect.poll(() => app.windows().some((page) => page.url().startsWith(SITE)), { timeout: 30_000 }).toBe(true);

    return {
        app,
        done: async () => {
            await app.close();
            rmSync(userData, { force: true, recursive: true });
        },
        userData,
    };
};

for (const zoom of [1, 1.5]) {
    test(`no secret field is in a picture, wherever a page has put it, at ${String(zoom * 100)} %`, async () => {
        const { app, done, userData } = await launch();

        try {
            await call(app, "browser_open", { url: `${odd}/` });
            await app.evaluate(({ webContents }, { factor, url }) => {
                webContents
                    .getAllWebContents()
                    .find((contents) => contents.getURL() === url)
                    ?.setZoomFactor(factor);
            }, { factor: zoom, url: `${odd}/` });
            await call(app, "browser_read", {});

            const page = app.windows().find((window) => window.url() === `${odd}/`) as Page;
            const shot = path.join(userData, "uncovered.png");

            // The page itself does show them.
            await page.screenshot({ path: shot });
            await expect(look(app, shot, 1000, [])).resolves.toMatchObject({ hasRed: true });

            const { pictures, steps } = await recordingOf(app, userData);

            expect(steps).toHaveLength(2);

            for (const [index, file] of pictures.entries()) {
                // eslint-disable-next-line no-await-in-loop -- one after the other
                const { hasRed } = await look(app, file, steps[index]?.width ?? 1, []);

                expect(hasRed, `picture ${String(index)}`).toBe(false);
            }
        } finally {
            await done();
        }
    });
}

test("what the person puts in without a key is theirs, and text that runs out of its editor is covered too", async () => {
    const { app, done, userData } = await launch();

    try {
        const opened = await call(app, "browser_open", { url: `${web}/` });
        const page = app.windows().find((window) => window.url() === `${web}/`) as Page;

        await page.evaluate(() => {
            const editor = document.createElement("div");

            editor.setAttribute("contenteditable", "");
            editor.setAttribute("role", "textbox");
            editor.setAttribute("style", "position: absolute; left: 300px; top: 20px; width: 60px; height: 20px; white-space: nowrap; font: 20px monospace; color: #f00");
            editor.id = "editor";
            document.body.append(editor);

            // An older editor: a frame that can be written in as a whole.
            const frame = document.createElement("iframe");

            frame.setAttribute("style", "position: absolute; left: 300px; top: 80px; width: 200px; height: 60px");
            document.body.append(frame);
            frame.contentDocument?.write('<body style="color: #f00; font: 20px monospace">\u{2588}\u{2588}\u{2588} a draft');
            Object.assign(frame.contentDocument as Document, { designMode: "on" });
        });
        // As the menu, a dictation or a list of symbols does it: a press in the field, then text.
        await app.evaluate(async ({ webContents }, url) => {
            const contents = webContents.getAllWebContents().find((candidate) => candidate.getURL() === url);

            for (const [x, y] of [[100, 155], [310, 30]] as const) {
                contents?.sendInputEvent({ button: "left", clickCount: 1, type: "mouseDown", x, y });
                contents?.sendInputEvent({ button: "left", clickCount: 1, type: "mouseUp", x, y });
                // eslint-disable-next-line no-await-in-loop -- one after the other
                await new Promise((resolve) => {
                    setTimeout(resolve, 200);
                });
                // eslint-disable-next-line no-await-in-loop -- as above
                await contents?.insertText("\u{2588}\u{2588}\u{2588} my secret \u{2588}\u{2588}\u{2588}");
            }
        }, `${web}/`);

        const read = await call(app, "browser_read", {});

        expect(opened).toContain('textbox "Diary"');
        expect(read).toContain('textbox "Diary" value (hidden)');
        expect(read).not.toContain("my secret");

        const { pictures, steps } = await recordingOf(app, userData);
        const { hasRed } = await look(app, pictures.at(-1) ?? "", steps.at(-1)?.width ?? 1, []);

        expect(steps).toHaveLength(2);
        expect(hasRed).toBe(false);
    } finally {
        await done();
    }
});

test("a recording shows what an agent did and none of what it must not, plays, and becomes a video", async () => {
    const userData = mkdtempSync(path.join(tmpdir(), "neore-e2e-recording-"));
    const video = path.join(userData, "saved.webm");
    const folder = path.join(userData, "browser-recordings");

    writeFileSync(path.join(userData, "browser.json"), JSON.stringify({ enabled: true, record: true }));

    const app = await electron.launch({ args: [".", `--user-data-dir=${userData}`], cwd: appDirectory });

    try {
        await expect.poll(() => app.windows().some((page) => page.url().startsWith(SITE)), { timeout: 30_000 }).toBe(true);

        const opened = await call(app, "browser_open", { url: `${web}/` });
        const page = app.windows().find((window) => window.url() === `${web}/`) as Page;

        const controls = app.windows().find((window) => window.url().endsWith("/browser-window/browser.html")) as Page;

        // The person takes the page and writes something of their own.
        await controls.click("#agent-hold");
        await page.fill("#mine", "dear diary");
        await page.fill("#note", "and more");
        await controls.click("#agent-hold");
        await call(app, "browser_act", { steps: [{ do: "click", ref: refOf(opened, "Show") }] });
        await call(app, "browser_act", { steps: [{ do: "type", ref: refOf(opened, "City"), text: "Rome" }] });

        // Closing the tab ends the recording.
        await controls.locator("button[aria-label^='Close']").first().click();

        await expect.poll(() => (existsSync(folder) ? readdirSync(folder).filter((name) => !name.endsWith(".new")).length : 0), { timeout: 15_000 }).toBe(1);

        const [id = ""] = readdirSync(folder);
        const recording = JSON.parse(readFileSync(path.join(folder, id, "recording.json"), "utf8")) as {
            agent: string;
            steps: { caption: string; click?: { x: number; y: number }; height: number; width: number }[];
        };

        expect(recording.agent).toBe("Ada");
        expect(recording.steps.map(({ caption }) => caption)).toEqual([
            `Opens ${web}`,
            "Looks at the page",
            "Clicks the button “Show”",
            "Looks at the page",
            "Types into the text field “City”",
        ]);
        expect(recording.steps[2]?.click).toEqual({ x: 70, y: 340 });
        // The text that was typed is in no caption.
        expect(JSON.stringify(recording)).not.toContain("Rome");

        for (const [index, { width }] of recording.steps.entries()) {
            // Password, code, city, diary, the card field in the frame of another site, and a part of the page that can be written in.
            // eslint-disable-next-line no-await-in-loop -- one after the other
            const { colours, hasRed } = await look(app, path.join(folder, id, `${String(index)}.jpg`), width, [[120, 35], [120, 75], [120, 115], [120, 155], [120, 225], [120, 285]]);
            const isGrey = ([red = 0, green = 0, blue = 0]: number[]): boolean => Math.max(red, green, blue) - Math.min(red, green, blue) < 25 && red > 90 && red < 170;
            const [password = [], code = [], , diary = [], card = [], note = []] = colours;

            expect(hasRed, `picture ${String(index)}`).toBe(false);
            expect([password, code, card].map((colour) => isGrey(colour)), `picture ${String(index)}: ${JSON.stringify(colours)}`).toEqual([true, true, true]);
            // What the person typed is covered from then on.
            expect([diary, note].map((colour) => isGrey(colour)), `picture ${String(index)}: ${JSON.stringify(colours)}`).toEqual([index > 0, index > 0]);
        }

        const last = await look(app, path.join(folder, id, "4.jpg"), recording.steps[4]?.width ?? 1, [[120, 115]]);

        // What the agent typed itself is to be seen.
        expect(last.colours[0]?.[2]).toBeGreaterThan(200);

        await app.evaluate(async ({ dialog }, { file, recorded }) => {
            // eslint-disable-next-line no-param-reassign -- the system's own dialog cannot be clicked by a test
            dialog.showSaveDialog = (async () => await { canceled: false, filePath: file }) as unknown as typeof dialog.showSaveDialog;
            await (globalThis as unknown as { neoreShell: Shell }).neoreShell.openRecording(recorded);
        }, { file: video, recorded: id });

        await expect.poll(() => app.windows().some((window) => window.url().endsWith("/recording-window/player.html"))).toBe(true);

        const player = app.windows().find((window) => window.url().endsWith("/recording-window/player.html")) as Page;

        await expect(player.locator("#title")).toContainText("Ada");
        await player.click("#next");
        await player.click("#next");
        await expect(player.locator("#caption")).toHaveText("Clicks the button “Show”");
        await expect(player.locator("#play")).toHaveText("Play");
        await player.click("#save");
        await expect(player.locator("#status")).toHaveText("Saved.", { timeout: 60_000 });
        await player.screenshot({ path: path.join(tmpdir(), "neore-recording-player.png") });

        // Chromium reads the file back: its length and size, and it can jump in it.
        const facts = await app.evaluate(async ({ BrowserWindow }, file) => {
            const win = new BrowserWindow({ show: false });

            await win.loadURL("data:text/html,<video muted></video>");

            const read: unknown = await win.webContents.executeJavaScript(`(async () => {
                const video = document.querySelector("video");
                video.src = URL.createObjectURL(new Blob([Uint8Array.from(atob("${file}"), (c) => c.charCodeAt(0))], { type: "video/webm" }));
                await new Promise((resolve, reject) => { video.onloadeddata = resolve; video.onerror = () => reject(new Error(video.error.message)); });
                video.currentTime = video.duration - 1;
                await new Promise((resolve) => { video.onseeked = resolve; });
                return { duration: video.duration, height: video.videoHeight, time: video.currentTime, width: video.videoWidth };
            })()`);

            win.destroy();

            return read as { duration: number; height: number; time: number; width: number };
        }, readFileSync(video).toString("base64"));

        expect(facts.duration).toBeGreaterThan(8);
        expect(facts.time).toBeCloseTo(facts.duration - 1, 1);
        expect(facts.width).toBeGreaterThan(200);
        expect(facts.height).toBeGreaterThan(200);
    } finally {
        await app.close();
        rmSync(userData, { force: true, recursive: true });
    }
});
