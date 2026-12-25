/**
 * The simulator window in a real Electron, with programs of the test's own in the place of the Android SDK: they keep a log of what they
 * were started with, and answer as `adb` and `emulator` do. iOS is what this computer has.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";

import type { ElectronApplication, Page } from "@playwright/test";
import { _electron as electron, expect, test } from "@playwright/test";

const appDirectory = fileURLToPath(new URL("..", import.meta.url));
const SITE_PORT = Number(process.env.NEORE_E2E_PORT ?? 4399) + 30;
const SITE = `http://127.0.0.1:${String(SITE_PORT)}`;
const SIZE = { height: 2400, width: 1080 };

const site = http.createServer((_request, response) => {
    response.setHeader("content-type", "text/html");
    response.end('<!doctype html><title>site</title><textarea id="composer"></textarea>');
});

const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const head = Buffer.alloc(4);
    const end = Buffer.alloc(4);

    head.writeUInt32BE(data.length);
    end.writeUInt32BE(crc32(body));

    return Buffer.concat([head, body, end]);
};

/** A screen of one colour. */
const screenOf = (red: number, green: number, blue: number): Buffer => {
    const header = Buffer.alloc(13);
    const row = Buffer.concat([Buffer.alloc(1), Buffer.alloc(SIZE.width * 3, Buffer.from([red, green, blue]))]);
    const rows = Buffer.alloc(row.length * SIZE.height, row);

    header.writeUInt32BE(SIZE.width, 0);
    header.writeUInt32BE(SIZE.height, 4);
    header.set([8, 2, 0, 0, 0], 8);

    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk("IHDR", header),
        chunk("IDAT", deflateSync(rows)),
        chunk("IEND", Buffer.alloc(0)),
    ]);
};

const tree = (label: string): string =>
    `<?xml version='1.0'?><hierarchy><node class="android.widget.Button" text="${label}" clickable="true" bounds="[0,0][1080,2400]" /></hierarchy>`;

const ADB = String.raw`#!/bin/sh
cd "$(dirname "$0")" || exit 1
printf '%s\n' "$*" >> log
case "$*" in
    "nodaemon server") echo $$ > server; exec '${process.execPath}' -e 'require("net").createServer().listen(5037, "127.0.0.1")' ;;
    "devices -l")
        echo "List of devices attached"; echo "R5CT900ABCD device usb:1 model:Phone"
        if [ -f on ]; then echo "emulator-5554 device product:sdk transport_id:7"; elif [ -f booting ]; then echo "emulator-5554 offline"; fi ;;
    *getprop*) printf '1\n1\n16\n1\n'; cat boot ;;
    # A command for the device runs only on the start it names.
    *boot_id*) case "$*" in *"= $(cat boot) ]"*) ;; *) exit 97 ;; esac ;;
esac
case "$*" in
    *"emu avd name") if [ -f on ]; then printf 'Test_Phone\r\nOK\r\n'; else exit 1; fi ;;
    *"emu kill") rm -f on booting ;;
    *screencap*) if [ -f tapped ]; then cat green.png; else cat red.png; fi ;;
    *uiautomator*) if [ -f tapped ]; then cat after.xml; else cat before.xml; fi ;;
    *"input tap"*) touch tapped ;;
    *" install -r "*) for last; do :; done; cp "$last" installed; ls -ld "$last" >> log ;;
esac
exit 0
`;
const EMULATOR = String.raw`#!/bin/sh
cd "$(dirname "$0")" || exit 1
printf '%s\n' "$*" >> log
if [ "$1" = "-list-avds" ]; then echo Test_Phone; exit 0; fi
sleep 1; touch ../platform-tools/booting
sleep 5; touch ../platform-tools/on
exec sleep 30
`;

const TAPPED = /input tap 5[34]\d (?:59|60)\d/u;
const IOS = /iOS/u;

interface Answer {
    error?: string;
    ok?: { detail: string; output: string; token: string };
}

interface Shell {
    simulators: { agent: (question: unknown) => Promise<Answer>; open: () => void };
}

let sdk = "";
let userData = "";
let app: ElectronApplication;

const place = (file: string, content: Buffer | string): void => {
    writeFileSync(path.join(sdk, file), content);
    chmodSync(path.join(sdk, file), 0o755);
};
const adbLog = (): string => (existsSync(path.join(sdk, "platform-tools/log")) ? readFileSync(path.join(sdk, "platform-tools/log"), "utf8") : "");

test.beforeAll(async () => {
    await new Promise<void>((resolve) => {
        site.listen(SITE_PORT, "127.0.0.1", resolve);
    });
    execFileSync(process.execPath, ["scripts/build.mjs"], { cwd: appDirectory, env: { ...process.env, NEORE_SITE_URL: SITE }, stdio: "inherit" });
});
test.afterAll(() => {
    site.close();
});

const launch = async (): Promise<ElectronApplication> => {
    const started = await electron.launch({
        args: [".", `--user-data-dir=${userData}`],
        cwd: appDirectory,
        env: { ...process.env, ANDROID_HOME: sdk } as Record<string, string>,
    });

    await expect.poll(() => started.windows().some((page) => page.url().startsWith(SITE)), { timeout: 30_000 }).toBe(true);

    return started;
};

test.beforeEach(async () => {
    const made = mkdtempSync(path.join(tmpdir(), "neore-e2e-sdk-"));

    sdk = realpathSync(made);
    userData = mkdtempSync(path.join(tmpdir(), "neore-e2e-simulator-"));
    // The switch of the device window, as the core keeps it.
    writeFileSync(path.join(userData, "device.json"), JSON.stringify({ simulatorTools: true }));
    mkdirSync(path.join(sdk, "platform-tools"));
    mkdirSync(path.join(sdk, "emulator"));
    place("platform-tools/adb", ADB);
    place("emulator/emulator", EMULATOR);
    place("platform-tools/boot", "0f5f2ad1-3c1b-4a52-9c0e-1f2e3d4c5b6a\n");
    place("platform-tools/red.png", screenOf(255, 0, 0));
    place("platform-tools/green.png", screenOf(0, 255, 0));
    place("platform-tools/before.xml", tree("Buy"));
    place("platform-tools/after.xml", tree("Pay now"));
    app = await launch();
});
test.afterEach(async () => {
    await app.close();
    rmSync(sdk, { force: true, recursive: true });
    rmSync(userData, { force: true, recursive: true });
});

const windowPage = (): Page | undefined => app.windows().find((page) => page.url().includes("simulator-window"));

const open = async (): Promise<Page> => {
    await app.evaluate(() => (globalThis as unknown as { neoreShell: Shell }).neoreShell.simulators.open());
    await expect.poll(() => windowPage() !== undefined).toBe(true);

    return windowPage() as Page;
};

const counter = { id: 0 };
const ask = async (question: object): Promise<Answer> => {
    counter.id += 1;

    return await app.evaluate((_electron, asked) => (globalThis as unknown as { neoreShell: Shell }).neoreShell.simulators.agent(asked), {
        agent: { name: "Ada" },
        id: counter.id,
        threadId: "t1",
        ...question,
    });
};
const call = async (tool: string, input: object): Promise<{ detail: string; output: { screenshot?: string; text: string } }> => {
    const described = await ask({ input, phase: "describe", tool });
    const run = await ask({ phase: "run", token: described.ok?.token });

    if (run.ok === undefined) {
        throw new Error(described.error ?? run.error);
    }

    return { detail: described.ok?.detail ?? "", output: JSON.parse(run.ok.output) as { screenshot?: string; text: string } };
};

/** The colour in the middle of the drawn screen. */
const colour = async (page: Page): Promise<number[]> =>
    await page.evaluate(() => {
        const canvas = document.querySelector("canvas") as HTMLCanvasElement;

        return [...canvas.getContext("2d")?.getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data ?? []].slice(0, 3);
    });

test("the person starts an emulator, sees it live, taps, types and stops it, and no phone is shown", async () => {
    const page = await open();

    await expect(page.getByRole("button", { name: "Test_Phone" })).toContainText("off");
    await expect(page.locator("body")).not.toContainText("R5CT900ABCD");
    // What this computer has of iOS is said in words, whatever it is.
    await expect(page.locator("#notes, #devices").first()).toBeAttached();

    await page.getByRole("button", { name: "Test_Phone" }).click();
    await page.getByRole("button", { exact: true, name: "Start" }).click();

    // While it starts there is one line for it, and nothing to start it twice with.
    await expect(page.getByRole("button", { name: "Test_Phone" })).toContainText("starting");
    await expect(page.getByRole("button", { exact: true, name: "Start" })).toHaveCount(0);
    await expect(page.locator("#power")).toBeDisabled();
    await expect.poll(adbLog).toContain("-s emulator-5554 emu avd name");
    await expect(page.locator("#devices li").filter({ hasText: "emulator-5554" })).toHaveCount(0);

    // It is there under another id: the person sees its screen without choosing it again.
    await expect(page.getByRole("button", { name: "Test_Phone" })).toContainText("Android 16, running", { timeout: 25_000 });
    expect(readFileSync(path.join(sdk, "emulator/log"), "utf8").split("-avd Test_Phone")).toHaveLength(2);
    await expect.poll(() => colour(page)).toEqual([255, 0, 0]);

    const screen = page.getByRole("application", { name: "Screen of Test_Phone" });
    const box = await screen.boundingBox();

    await screen.click({ position: { x: (box?.width ?? 0) / 2, y: (box?.height ?? 0) / 4 } });
    // The next pictures come by themselves.
    await expect.poll(() => colour(page)).toEqual([0, 255, 0]);
    await page.keyboard.type("it's 5% off; reboot");
    await page.keyboard.press("Enter");
    await expect.poll(adbLog).toContain("input keyevent 66");
    expect(adbLog()).toMatch(TAPPED);
    expect(adbLog()).toContain(String.raw`|| exit 97; input text 'it'\''s%s5%%soff;%sreboot'`);

    await page.getByRole("button", { exact: true, name: "Stop" }).click();
    await expect(page.getByRole("button", { name: "Test_Phone" })).toContainText("off", { timeout: 15_000 });
    expect(adbLog()).not.toContain("-s R5CT900ABCD");
});

test("no picture is taken while the window is hidden or closed", async () => {
    place("platform-tools/on", "");

    const page = await open();
    const pictures = (): number => adbLog().split("screencap").length;

    await expect.poll(() => colour(page)).toEqual([255, 0, 0]);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().includes("simulator-window"))?.hide());

    // The one that was being taken may still end.
    await expect
        .poll(
            async () => {
                const before = pictures();

                await new Promise((resolve) => {
                    setTimeout(resolve, 1500);
                });

                return pictures() - before;
            },
            { intervals: [100], timeout: 15_000 },
        )
        .toBe(0);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().includes("simulator-window"))?.show());

    const again = pictures();

    await expect.poll(pictures).toBeGreaterThan(again);
});

test("an agent looks, taps what was approved, installs a copy, and stops while the person has the device", async () => {
    place("platform-tools/on", "");

    const device = "emulator-5554";
    const list = await call("simulator_list", {});

    expect(list.output.text).toContain("emulator-5554: Test_Phone, Android 16, running");

    const looked = await call("simulator_look", { device });
    const jpeg = Buffer.from(looked.output.screenshot ?? "", "base64");

    expect([...jpeg.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
    expect(looked.output.text).toContain("450 by 1000 pixels");
    // The person can watch it: the window is there, and names who works.
    await expect.poll(() => windowPage() !== undefined).toBe(true);

    const tapped = await call("simulator_act", { device, steps: [{ do: "tap", x: 225, y: 500 }] });

    expect(tapped.detail).toContain("Tap 50% from the left and 50% from the top, on the button “Buy”");
    expect(adbLog()).toContain("|| exit 97; input tap 540 1200");

    // The button has become another one between the question and the answer.
    const described = await ask({ input: { device, steps: [{ do: "tap", x: 225, y: 500 }] }, phase: "describe", tool: "simulator_act" });

    expect(described.ok?.detail).toContain("Pay now");
    place("platform-tools/after.xml", tree("Delete all"));
    await expect(ask({ phase: "run", token: described.ok?.token })).resolves.toHaveProperty("error", expect.stringContaining("The screen changed"));
    expect(adbLog().split("input tap")).toHaveLength(2);

    const apk = path.join(sdk, "demo app.apk");

    writeFileSync(apk, "the build");

    const installed = await call("simulator_install", { device, path: apk });

    expect(installed.detail).toContain(apk);
    // The stand-in is no real build, and the question says so.
    expect(installed.detail).toContain("Neore cannot tell which app this is.");
    expect(readFileSync(path.join(sdk, "platform-tools/installed"), "utf8")).toBe("the build");
    expect(adbLog()).toContain(path.join(userData, "simulator-builds"));
    expect(adbLog()).not.toContain(`install -r ${apk}`);

    // Another emulator on the port gets nothing of what was agreed for this one.
    const early = await ask({ input: { device, steps: [{ do: "key", key: "home" }] }, phase: "describe", tool: "simulator_act" });

    place("platform-tools/boot", "ffffffff-3c1b-4a52-9c0e-1f2e3d4c5b6a\n");
    await expect(ask({ phase: "run", token: early.ok?.token })).resolves.toHaveProperty("error", expect.stringContaining("Another device has taken the place"));
    expect(adbLog()).not.toContain("input keyevent 3");

    const page = windowPage() as Page;

    // No agent is at work now: the person can take it all the same.
    await expect(page.getByText("Agents may use this device, each time after asking you.")).toBeVisible();
    await page.getByRole("button", { name: "Take control" }).click();
    await expect(page.getByText("You have control.")).toBeVisible();
    await expect(call("simulator_look", { device })).rejects.toThrow("taken control");
    await page.getByRole("button", { name: "Let agents use it again" }).click();
    await expect
        .poll(async () => {
            const { ok } = await ask({ input: { device }, phase: "describe", tool: "simulator_look" });

            return ok !== undefined;
        })
        .toBe(true);
});

test("the switch being off, there is nothing to take control of", async () => {
    await app.close();
    writeFileSync(path.join(userData, "device.json"), "{}");
    app = await launch();
    place("platform-tools/on", "");

    const page = await open();

    await expect.poll(() => colour(page)).toEqual([255, 0, 0]);
    await expect(page.getByRole("button", { name: "Take control" })).toBeHidden();
});

test("the adb server that Neore started ends with Neore", async () => {
    const isTaken = await new Promise<boolean>((resolve) => {
        const socket = connect({ host: "127.0.0.1", port: 5037 });

        socket.once("connect", () => {
            socket.destroy();
            resolve(true);
        });
        socket.once("error", () => resolve(false));
    });

    await call("simulator_list", {});

    // A server of somebody else's on this computer is used, and stays.
    expect(adbLog().includes("nodaemon server")).toBe(!isTaken);

    const pid = isTaken ? undefined : Number(readFileSync(path.join(sdk, "platform-tools/server"), "utf8"));
    const isAlive = (): boolean => {
        try {
            process.kill(pid ?? 0, 0);

            return pid !== undefined;
        } catch {
            return false;
        }
    };

    expect(isAlive()).toBe(!isTaken);
    await app.close();
    await expect.poll(isAlive).toBe(false);
    expect(adbLog()).not.toContain("kill-server");
    app = await launch();
});

test("the site has no way to the simulators, and the window's page loads nothing from the net", async () => {
    const page = await open();
    const sitePage = app.windows().find((candidate) => candidate.url().startsWith(SITE)) as Page;

    expect(await sitePage.evaluate(() => "neoreSimulator" in globalThis)).toBe(false);
    await expect(page.evaluate(async () => await fetch("https://example.com/"))).rejects.toThrow("Failed to fetch");
    expect(await page.evaluate(() => typeof (globalThis as { require?: unknown }).require)).toBe("undefined");
});

// Elsewhere there is no Xcode to ask.
if (process.platform === "darwin") {
    test("says what this Mac's Xcode has, or what it lacks, and opens no installer", async () => {
        const { output } = await call("simulator_list", {});

        // What this Mac answered, for the one who reads the run.
        test.info().annotations.push({ description: output.text, type: "devices" });
        expect(output.text).toMatch(IOS);
        expect(() => execFileSync("/usr/bin/pgrep", ["-f", "xcodebuild -runFirstLaunch"])).toThrow();
    });
}
