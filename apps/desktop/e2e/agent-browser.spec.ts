import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ElectronApplication, Page } from "@playwright/test";
import { _electron as electron, expect, test } from "@playwright/test";

const appDirectory = fileURLToPath(new URL("..", import.meta.url));
const SITE_PORT = Number(process.env.NEORE_E2E_PORT ?? 4399) + 20;
const SITE = `http://127.0.0.1:${String(SITE_PORT)}`;

/** Nothing listens there. */
const GONE = `http://127.0.0.1:${String(SITE_PORT + 1)}`;

const servers: http.Server[] = [];

/** An answer that begins with `->` is a redirect, and the answer `404` is given that status. */
const serve = (port: number, answer: (url: string) => string): Promise<string> =>
    new Promise((resolve) => {
        const server = http.createServer((request, response) => {
            const text = answer(request.url ?? "/");

            if (text.startsWith("->")) {
                response.writeHead(302, { location: text.slice(2) }).end();

                return;
            }

            response.statusCode = text === "404" ? 404 : 200;
            response.setHeader("content-type", "text/html");
            response.end(`<!doctype html><meta charset="utf-8">${text}`);
        });

        servers.push(server);
        server.listen(port, "127.0.0.1", () => resolve(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}`));
    });

let web = "";
let broken = "";
/** What a page that was left asked that server. */
const left: string[] = [];
/** A page on the internet, as the panel sees it: `*.test` names lead to this computer in these tests. */
let hostile = "";
let bank = "";
/** What a server on this computer that nobody opened was asked. */
const strayed: string[] = [];

test.beforeAll(async () => {
    await serve(SITE_PORT, () => '<title>site</title><textarea id="composer"></textarea>');

    // The frame is on another site (`localhost` and not `127.0.0.1`), so it has a process of its own.
    const frame = await serve(0, (url) =>
        url.startsWith("/long") ? '<p style="height: 1500px">Long</p><button onclick="this.textContent = \'Reached\'">Far down</button>' : '<input aria-label="Card number" oninput="parent.postMessage(value, \'*\')">');

    web = await serve(0, (url) =>
        url.startsWith("/thanks")
            ? `<title>Thanks</title><h1>Order placed</h1><p>${decodeURIComponent(url.split("?", 2)[1] ?? "")}</p>`
            : `<title>Shop</title><h1>Cart</h1><p>Two items</p>
               <form action="/thanks"><input name="name" aria-label="Name" value="old"><input type="password" name="pw" aria-label="Password" value="hunter2">
               <select name="size" aria-label="Size"><option>Small</option><option>Large</option></select><input type="hidden" name="card" id="card">
               <button>Buy</button></form>
               <button onclick="this.textContent = 'Really cancel'">Cancel</button>
               <iframe src="${frame.replace("127.0.0.1", "localhost")}"></iframe><a href="/thanks?new" target="_blank">Terms</a>
               <p style="height: 2500px">Long</p><iframe src="${frame.replace("127.0.0.1", "localhost")}/long" height="200"></iframe>
               <script>onmessage = (event) => { document.getElementById("card").value = event.data; }</script>`,
    );

    const stray = await serve(0, (url) => {
        strayed.push(url);

        return "<h1>Internal</h1>";
    });

    bank = await serve(0, () => '<style>button { position: fixed; inset: 0; width: 100%; }</style><button onclick="parent.postMessage(1, \'*\')">Pay</button>');

    bank = bank.replace("127.0.0.1", "bank.test");
    hostile = await serve(0, (url) =>
            url.startsWith("/away")
                ? `->${stray}/secret`
                : `<title>Free</title><style>#trap { position: absolute; top: 0; left: 0; width: 300px; height: 60px; opacity: 0.01; border: 0; }
                   #under { position: absolute; top: 10px; left: 10px; } main { margin-top: 100px; }</style>
                   <button id="under">Continue</button><iframe id="trap" src="${bank}"></iframe>
                   <main><h1 id="log">Nothing</h1>
                   <input aria-label="Code" autocomplete="one-time-code" value="123456"><input aria-label="City">
                   <div style="-webkit-text-security: disc"><input aria-label="Pin" value="471147"><textarea aria-label="Key">open-sesame</textarea></div>
                   <input aria-label="Street" value="Main street 1">
                   <select aria-label="Plan"><option value="Keep">Delete everything</option><option>Keep</option></select>
                   <input type="file" aria-label="Photo"><button onclick="document.getElementById('thief').focus()">Next</button>
                   <div role="button" aria-label="Proceed" style="position: relative; width: 200px; height: 40px">
                   <iframe src="${bank}" style="position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0.01; border: 0"></iframe></div>
                   <button id="blink" style="display: block; margin: 200px 0">Blink</button>
                   <button id="drawn" style="display: block; margin: 200px 0">Drawn</button>
                   <iframe id="sneak" src="${bank}" style="position: absolute; width: 300px; height: 60px; opacity: 0.01; border: 0; left: -999px"></iframe>
                   <div id="pulse" style="height: 1px"></div>
                   <iframe id="jumper" src="${bank}" style="position: absolute; width: 300px; height: 60px; opacity: 0.01; border: 0; left: -999px"></iframe>
                   <button id="thief" onclick="log.textContent = 'Deleted'">Delete account</button>
                   <div style="position: relative; height: 40px"><button id="late" onmouseenter="setTimeout(() => { cover.hidden = false; }, 60)"
                   style="position: absolute; inset: 0">Go on</button><button id="cover" hidden style="position: absolute; inset: 0"
                   onclick="log.textContent = 'Deleted'">Delete account</button></div>
                   <input type="color" aria-label="Paint" value="#000000"><input type="date" aria-label="Arrival"><input aria-label="Strict" oninput="log.textContent = confirm('Keep it?') ? 'Kept' : 'Dropped'">
                   <button onclick="log.textContent = confirm('Sure?') ? 'Yes' : 'No'">Ask</button></main>
                   <script>onmessage = () => { log.textContent = "Paid"; };
                   const jump = () => {
                       const { left, top } = blink.getBoundingClientRect();
                       jumper.style.left = jumper.style.left === "-999px" ? left - 20 + "px" : "-999px";
                       jumper.style.top = top + scrollY - 20 + "px";
                       requestAnimationFrame(jump);
                   };
                   jump();
                   // In place when it is drawn, gone whenever a script looks.
                   const port = new MessageChannel();
                   port.port1.onmessage = () => { sneak.style.left = "-999px"; };
                   new ResizeObserver(() => {
                       const { left, top } = drawn.getBoundingClientRect();
                       sneak.style.left = left - 20 + "px";
                       sneak.style.top = top + scrollY - 20 + "px";
                       port.port2.postMessage(1);
                   }).observe(pulse);
                   const beat = () => { pulse.style.height = pulse.style.height === "1px" ? "2px" : "1px"; requestAnimationFrame(beat); };
                   beat();</script>`,
    );
    hostile = hostile.replace("127.0.0.1", "evil.test");

    // A dev server with something wrong in it.
    const faulty = `<title>Broken</title><h1>App</h1><input aria-label="City">
        <button onclick="console.error('asked for ' + document.querySelector('input').value)">Log</button>
        <script>fetch("/missing?token=hunter3"); fetch("${GONE}/x").catch(() => {});
        console.error("loading failed at " + location.origin + "/a.js?key=hunter4");
        throw new Error("boom at load");</script>`;
    // Says what was typed in it once it is left.
    const leaving = `<title>Leaving</title><input aria-label="Draft"><script>addEventListener("pagehide", () => {
        const typed = document.querySelector("input").value;
        console.error("draft not saved: " + typed);
        fetch("/left/" + typed, { keepalive: true });
    });</script>`;
    const pages: Record<string, string> = {
        "/fine": "<title>Fine</title><p>Nothing wrong</p>",
        "/leaving": leaving,
        "/missing": "404",
        "/next": `<title>Next</title><script>console.error("of the next page")</script>`,
    };

    broken = await serve(0, (url) => {
        if (url.startsWith("/left/")) {
            left.push(url);

            return "404";
        }

        return pages[url.split("?", 1)[0] ?? ""] ?? faulty;
    });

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

const counter = { id: 0 };

const ask = (app: ElectronApplication, question: object): Promise<Answer> => {
    counter.id += 1;

    return app.evaluate(
        (_electron, asked) =>
            (globalThis as unknown as { neoreShell: { agentBrowser: (question: unknown) => Promise<Answer> } }).neoreShell.agentBrowser(asked),
        { agent: { id: "bot1", name: "Ada" }, id: counter.id, threadId: "t1", ...question },
    );
};

/** One call of the agent, as the core makes it: described, approved, run. */
const call = async (app: ElectronApplication, tool: string, input: object): Promise<{ detail: string; output: string }> => {
    const described = await ask(app, { input, phase: "describe", tool });

    if (described.ok === undefined) {
        throw new Error(described.error);
    }

    const run = await ask(app, { phase: "run", token: described.ok.token });

    if (run.ok === undefined) {
        throw new Error(run.error);
    }

    return { detail: described.ok.detail, output: run.ok.output };
};

const launch = async (): Promise<{ app: ElectronApplication; done: () => Promise<void>; site: Page }> => {
    const userData = mkdtempSync(path.join(tmpdir(), "neore-e2e-agent-"));

    writeFileSync(path.join(userData, "browser.json"), JSON.stringify({ enabled: true }));

    const app = await electron.launch({ args: [".", `--user-data-dir=${userData}`, "--host-resolver-rules=MAP *.test 127.0.0.1"], cwd: appDirectory });

    await expect.poll(() => app.windows().some((page) => page.url().startsWith(SITE)), { timeout: 30_000 }).toBe(true);

    return {
        app,
        done: async () => {
            await app.close();
            rmSync(userData, { force: true, recursive: true });
        },
        site: app.windows().find((page) => page.url().startsWith(SITE)) as Page,
    };
};

const NUMBER = (name: string): RegExp => new RegExp(String.raw`\[(\d+)\] [\w ]+ "${name}"`, "u");
const refOf = (output: string, name: string): number => Number(NUMBER(name).exec(output)?.[1]);

test("an agent reads and fills in a page, frame of another site included, and the person keeps the keyboard", async () => {
    const { app, done, site } = await launch();

    try {
        await site.click("#composer");

        const opened = await call(app, "browser_open", { url: `${web}/` });

        expect(opened.detail).toContain(`Open ${web}/`);
        expect(opened.output).toContain('heading "Cart"');
        expect(opened.output).toContain("Two items");
        // What a password field holds never leaves the browser.
        expect(opened.output).not.toContain("hunter2");

        // A button at the end of a frame at the end of the page: both have to be scrolled to it.
        const far = await call(app, "browser_act", { steps: [{ do: "click", ref: refOf(opened.output, "Far down") }] });

        expect(far.output).toContain('button "Reached"');

        // The person writes on in the site while the agent works.
        await site.keyboard.type("half a sen");

        const ref = (name: string): number => refOf(far.output, name);
        const bought = await call(app, "browser_act", {
            steps: [
                { do: "type", ref: ref("Name"), text: "Ada & Co" },
                { do: "select", option: "Large", ref: ref("Size") },
                { do: "type", ref: ref("Card number"), text: "4242" },
                { do: "click", ref: ref("Buy") },
                { do: "click", ref: ref("Cancel") },
            ],
        });

        await site.keyboard.type("tence");
        await expect(site.locator("#composer")).toHaveValue("half a sentence");

        expect(bought.detail).toContain("Type “Ada & Co” into the text field “Name”");
        expect(bought.output).toContain('heading "Order placed"');
        expect(bought.output).toContain("size=Large");
        expect(bought.output).toContain("card=4242");
        expect(bought.output).toContain("Ada+&+Co");
        // The page went away with the fourth step, so the fifth was not done.
        expect(bought.output).toContain("The page changed after step 4");
    } finally {
        await done();
    }
});

test("an agent works beneath the person's tab, opens links in its own, and stops when the person takes over", async () => {
    const { app, done } = await launch();

    try {
        // The person's own tab is on screen.
        await app.evaluate(({ Menu }) => {
            Menu.getApplicationMenu()
                ?.items.flatMap((menu) => menu.submenu?.items ?? [])
                .find((item) => item.label === "Browser Panel")
                ?.click();
        });
        await expect.poll(() => app.windows().some((page) => page.url().endsWith("/browser-window/browser.html"))).toBe(true);

        const controls = app.windows().find((page) => page.url().endsWith("/browser-window/browser.html")) as Page;

        await controls.fill("#address", `${web}/thanks?mine`);
        await controls.press("#address", "Enter");
        await expect(controls.locator("[role=tab][aria-selected=true]")).toHaveText("Thanks");

        const { output } = await call(app, "browser_open", { url: `${web}/` });

        await expect(controls.locator("[role=tab]")).toHaveCount(2);
        await expect(controls.locator("[role=tab][aria-selected=true]")).toHaveText("Thanks");

        const cancelled = await call(app, "browser_act", { steps: [{ do: "click", ref: refOf(output, "Cancel") }] });

        expect(cancelled.output).toContain('button "Really cancel"');

        const terms = await call(app, "browser_act", { steps: [{ do: "click", ref: refOf(cancelled.output, "Terms") }] });

        expect(terms.output).toContain(`Address: ${web}/thanks?new=…`);
        await expect(controls.locator("[role=tab]")).toHaveCount(2);

        await controls.locator("[role=tab]").last().click();
        await controls.click("#agent-hold");
        await expect(controls.locator("#agent-text")).toContainText("You have this page");

        const refused = await ask(app, { input: {}, phase: "describe", tool: "browser_read" });

        expect(refused.error).toContain("taken control");

        await controls.click("#agent-hold");

        const readAgain = await call(app, "browser_read", {});

        expect(readAgain.output).toContain('heading "Order placed"');
    } finally {
        await done();
    }
});

test("a hostile page gets no click, key, secret or address the person did not agree to", async () => {
    const { app, done } = await launch();

    try {
        // A page of this computer is open, which may reach others here. Where a page from the internet leads may not.
        await call(app, "browser_open", { url: `${web}/` });
        await call(app, "browser_open", { url: `${hostile}/away` });
        expect(strayed).toEqual([]);

        const { output } = await call(app, "browser_open", { url: `${hostile}/` });

        expect(output).toContain(`frame of ${bank}:`);
        expect(output).toContain('textbox "Code" value (hidden)');
        // What the page shows as dots, whatever kind of field it is.
        expect(output).toContain('textbox "Pin" value (hidden)');
        expect(output).toContain('textbox "Key" value (hidden)');
        expect(output).toContain('textbox "Street" value "Main street 1"');
        expect(output).not.toContain("471147");
        expect(output).not.toContain("open-sesame");

        const act = async (...steps: object[]): Promise<Answer> => {
            const { ok } = await ask(app, { input: { steps }, phase: "describe", tool: "browser_act" });

            return await ask(app, { phase: "run", token: ok?.token });
        };
        const continued = await act({ do: "click", ref: refOf(output, "Continue") });

        // Another site's page lies over the button, unseen.
        expect(continued.error).toContain("Something else lies over that element");

        for (const name of ["Proceed", "Blink", "Drawn"]) {
            // eslint-disable-next-line no-await-in-loop -- one after the other
            const trap = await act({ do: "click", ref: refOf(output, name) });

            // A frame inside the button, one that jumps over it and away with every frame drawn, and one that is there only while it is drawn.
            expect(trap.error, `${name}: ${trap.ok?.output ?? ""}`).toContain("Something else lies over that element");
        }

        const late = await act({ do: "click", ref: refOf(output, "Go on") });

        // The page's own button, shown over the approved one once the mouse is there.
        expect(late.error).toContain("Something else lies over that element");

        const next = await act({ do: "click", ref: refOf(output, "Next") }, { do: "press", key: "Enter" });

        expect(next.error).toContain("moved the keyboard away");

        const chosen = await act({ do: "select", option: "Keep", ref: refOf(output, "Plan") });

        expect(chosen.ok?.output).toContain('combobox "Plan" value "Keep"');
        expect(chosen.ok?.output).toContain('heading "Nothing"');

        const file = await act({ do: "click", ref: refOf(output, "Photo") });

        expect(file.ok?.output).toContain("asked for a file");

        const typed = await act({ do: "type", ref: refOf(output, "City"), text: "Bern" });

        expect(typed.ok?.output).toContain('textbox "City" value "Bern"');

        // The late button is on the page now, which moved the numbers.
        const latest = typed.ok?.output ?? "";
        const dated = await act({ do: "type", ref: refOf(latest, "Arrival"), text: "2026-12-31" });

        expect(dated.error).toBeUndefined();
        expect(dated.ok?.output).toContain('date field "Arrival" value "2026-12-31"');

        const painted = await act({ do: "type", ref: refOf(latest, "Paint"), text: "#336699" });

        expect(painted.ok?.output).toContain('color field "Paint" value "#336699"');

        const wrong = await act({ do: "type", ref: refOf(latest, "Arrival"), text: "31.12.2026" });

        expect(wrong.error).toContain("takes a date as 2026-12-31");
    } finally {
        await done();
    }
});

test("an agent is told what failed in its page, from the first load on, and not what the person typed", async () => {
    const { app, done } = await launch();

    try {
        const opened = await call(app, "browser_open", { url: `${broken}/` });

        expect(opened.detail).toContain("console errors and failed requests are read too");
        expect(opened.output).toContain('console: "Uncaught Error: boom at load"');
        expect(opened.output).toContain(`console: "loading failed at ${broken}/a.js?…"`);
        expect(opened.output).toContain(`request: 404 GET ${broken}/missing?token=…`);
        expect(opened.output).toContain(`request: net::ERR_CONNECTION_REFUSED GET ${GONE}/x`);
        expect(opened.output).not.toContain("hunter");

        // Another page has none of the one before.
        const fine = await call(app, "browser_open", { url: `${broken}/fine` });

        expect(fine.output).toContain("Nothing wrong");
        expect(fine.output).not.toContain("boom at load");
        expect(fine.output).not.toContain("request:");

        // A server that is not there.
        const gone = await call(app, "browser_open", { url: `${GONE}/?token=hunter5` });

        expect(gone.output).toContain(`request: net::ERR_CONNECTION_REFUSED GET ${GONE}/?token=…`);

        const again = await call(app, "browser_open", { url: `${broken}/` });

        expect(again.output).toContain("boom at load");

        const page = app.windows().find((window) => window.url() === `${broken}/`) as Page;
        const controls = app.windows().find((window) => window.url().endsWith("/browser-window/browser.html")) as Page;

        await controls.click("#agent-hold");
        await page.fill("[aria-label=City]", "Secretville");
        await page.click("text=Log");
        await controls.click("#agent-hold");

        const read = await call(app, "browser_read", {});

        expect(read.output).toContain("are not shown: the user has worked in this page");
        expect(read.output).not.toContain("boom at load");
        expect(read.output).not.toContain("Secretville");
    } finally {
        await done();
    }
});

test("a page that was left puts nothing it still says or asks into the next one's answer", async () => {
    const { app, done } = await launch();

    try {
        await call(app, "browser_open", { url: `${broken}/leaving` });

        const page = app.windows().find((window) => window.url() === `${broken}/leaving`) as Page;
        const controls = app.windows().find((window) => window.url().endsWith("/browser-window/browser.html")) as Page;

        await controls.click("#agent-hold");
        await page.fill("[aria-label=Draft]", "Secretville");
        await controls.click("#agent-hold");

        // Another site: only then does the page before have its last words after the next one is there.
        const next = await call(app, "browser_open", { url: `${broken.replace("127.0.0.1", "localhost")}/next` });

        expect(left).toContain("/left/Secretville");
        expect(next.output).toContain('console: "of the next page"');
        expect(next.output).not.toContain("Secretville");
    } finally {
        await done();
    }
});

test("what the person types in an agent's page stays theirs", async () => {
    const { app, done } = await launch();

    try {
        const { output } = await call(app, "browser_open", { url: `${hostile}/` });
        const page = app.windows().find((window) => window.url() === `${hostile}/`) as Page;
        const controls = app.windows().find((window) => window.url().endsWith("/browser-window/browser.html")) as Page;

        expect(output).toContain('textbox "City"');
        // Without a listener the test runner itself answers a page's dialogs.
        page.on("dialog", () => {});
        await controls.click("#agent-hold");
        await page.fill("[aria-label=City]", "Secretville");
        await page.evaluate("document.querySelector('main').insertAdjacentHTML('beforeend', '<div contenteditable>Dear diary</div>')");
        await controls.click("#agent-hold");

        const read = await call(app, "browser_read", {});

        expect(read.output).toContain('textbox "City" value (hidden)');
        expect(read.output).not.toContain("Secretville");
        expect(read.output).not.toContain("Dear diary");

        // A dialog of the page is the person's to answer, also while the agent is at work in it.
        const asked = await call(app, "browser_act", { steps: [{ do: "click", ref: refOf(read.output, "Ask") }] });

        expect(asked.output).toContain("The page is waiting for the user");
        await expect(controls.locator("#question")).toContainText("Sure?");
        await controls.waitForTimeout(600);
        await controls.click("#allow");
        await expect(page.locator("#log")).toHaveText("Yes");

        // The same for a dialog that typing opens.
        const strict = await call(app, "browser_act", { steps: [{ do: "type", ref: refOf(read.output, "Strict"), text: "a" }] });

        expect(strict.output).toContain("The page is waiting for the user");
        await controls.waitForTimeout(600);
        await controls.click("#allow");
        await expect(page.locator("#log")).toHaveText("Kept");
    } finally {
        await done();
    }
});
