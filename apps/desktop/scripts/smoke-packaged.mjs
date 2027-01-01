// Starts the packaged app and opens its local pages: the e2e tests run the unpackaged one, which reads them from a folder and not from
// the asar, under other fuses. Run after `electron-builder --dir`, with the `NEORE_SITE_URL` of the build (a loopback address: the
// script answers there in place of the site). Needs a display.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { chromium } from "@playwright/test";

const START_MS = 60_000;
const WINDOW_MS = 30_000;
const root = fileURLToPath(new URL("..", import.meta.url));
const release = path.join(root, "release");
const site = new URL(process.env.NEORE_SITE_URL ?? "http://localhost:5173");

const executable = {
    darwin: [`mac-${process.arch}/Neore.app/Contents/MacOS/Neore`, "mac/Neore.app/Contents/MacOS/Neore"],
    linux: ["linux-unpacked/neore"],
    win32: ["win-unpacked/Neore.exe"],
}[process.platform]
    ?.map((file) => path.join(release, file))
    .find((file) => existsSync(file));

if (executable === undefined) {
    throw new Error(`no packaged app for ${process.platform} in ${release}; run electron-builder --dir first`);
}

/** Every local page of the bundle, as a path below `dist/`. */
const pages = readdirSync(path.join(root, "dist"), { recursive: true })
    .map((file) => String(file).replaceAll("\\", "/"))
    .filter((file) => file.endsWith(".html"));

const server = http.createServer((_request, response) => {
    response.setHeader("content-type", "text/html").end("<!doctype html><title>site</title>");
});

await new Promise((resolve, reject) => {
    server.once("error", reject).listen(Number(site.port), site.hostname, resolve);
});

const userData = mkdtempSync(path.join(tmpdir(), "neore-packaged-"));
// The last two keep the system's key store from asking the person at this computer for a password.
const app = spawn(executable, ["--remote-debugging-port=0", `--user-data-dir=${userData}`, "--use-mock-keychain", "--password-store=basic"], {
    stdio: ["ignore", "ignore", "pipe"],
});

/** The address the app's pages can be driven at, which Chromium says on its error output. */
const debuggerAddress = () =>
    new Promise((resolve, reject) => {
        let said = "";

        app.stderr.on("data", (chunk) => {
            said += String(chunk);

            const address = /DevTools listening on (ws:\S+)/u.exec(said)?.[1];

            if (address !== undefined) {
                resolve(address);
            }
        });
        app.once("error", reject);
        app.once("exit", (code) => reject(new Error(`the app ended with ${String(code)}:\n${said}`)));
        setTimeout(() => reject(new Error(`the app did not start in time:\n${said}`)), START_MS).unref();
    });

/** The first page whose address matches; a window opens some time after it was asked for. */
const findPage = async (browser, isMatch) => {
    const until = Date.now() + WINDOW_MS;

    while (Date.now() < until) {
        const page = browser
            .contexts()
            .flatMap((context) => context.pages())
            .find((candidate) => isMatch(candidate.url()));

        if (page !== undefined) {
            return page;
        }

        await sleep(200);
    }

    const open = browser.contexts().flatMap((context) => context.pages().map((page) => page.url()));

    throw new Error(`the window did not open; open are: ${open.join(", ")}`);
};

try {
    const browser = await chromium.connectOverCDP(await debuggerAddress());
    const main = await findPage(browser, (url) => url.startsWith(site.origin));

    // As the site opens it. The other pages have no opener here (a shortcut, a setting, a file), so they are loaded in this window.
    await main.evaluate(() => globalThis.neoreNative.device.openSettings());

    const local = await findPage(browser, (url) => url.endsWith("/device-window/device.html"));
    const base = local.url().slice(0, -"device-window/device.html".length);
    const missing = [];

    if (!base.includes("app.asar")) {
        throw new Error(`the app reads its pages from ${base}, not from the asar`);
    }

    // The window may still be loading: leaving its page now would cut that off, and a file cut off counts as one that failed. The page is loaded again below.
    await local.waitForLoadState("load");
    local.on("requestfailed", (request) => missing.push(`${request.url()}: ${request.failure()?.errorText ?? "failed"}`));

    for (const page of pages) {
        await local.goto(`${base}${page}`);
    }

    if (missing.length > 0) {
        throw new Error(`the packaged app cannot load its own pages:\n${missing.join("\n")}`);
    }

    console.log(`smoke-packaged: ok (${String(pages.length)} local pages)`);
} catch (error) {
    console.error(`smoke-packaged: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
} finally {
    if (app.exitCode === null && app.signalCode === null) {
        const ended = new Promise((resolve) => {
            app.once("exit", resolve);
        });

        app.kill("SIGKILL");
        await ended;
    }

    server.close();
    // The app's helpers may hold a file, or write one, for a moment longer. A temporary folder that stays says nothing about the app.
    try {
        rmSync(userData, { force: true, maxRetries: 10, recursive: true, retryDelay: 200 });
    } catch (error) {
        console.warn(`smoke-packaged: ${userData} could not be deleted (${error instanceof Error ? error.message : String(error)})`);
    }
}

// The connection to the ended app may keep the event loop alive.
process.exit();
