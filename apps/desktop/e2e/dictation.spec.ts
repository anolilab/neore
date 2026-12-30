import { execFileSync } from "node:child_process";
import type { Dirent } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ElectronApplication, Page } from "@playwright/test";
import { _electron as electron, expect, test } from "@playwright/test";

import { DICTATION_LETTER, DICTATION_SHORTCUT, FIRST_REPEAT_MS } from "../src/dictation/hold";
import { wavBytes } from "../src/dictation/wav";

/** The probe the main process publishes in an unpackaged build (`src/dictation/index.ts`). */
interface Probe {
    audioBytes: number;
    begin: () => void;
    cancel: () => void;
    end: () => void;
    helperPid: () => number | undefined;
    openSettings: () => void;
    outcome: () => string | undefined;
    shortcut: () => { held: boolean; platform: string; refused: boolean; registered: boolean; wanted: boolean };
    state: () => string;
    useTestEngine: (engine: { args: string[]; command: string; modelPath: string }) => void;
}

interface SiteBridge {
    takePendingDraft: () => Promise<string | undefined>;
}

const appDirectory = fileURLToPath(new URL("..", import.meta.url));
const FAKE_HELPER = path.join(appDirectory, "e2e", "fixtures", "fake-whisper-cli.mjs");
/** Windows cannot run a script by its shebang, so the stand-in helper is a script given to the test runner's own node. */
const NODE = process.execPath;
// The shell spec owns the base ports; this one runs beside it, never at the same time (one worker), on its own pair.
const SITE_PORT = Number(process.env.NEORE_E2E_PORT ?? 4399) + 20;
const SITE = `http://127.0.0.1:${SITE_PORT}`;
const FAKE_TRANSCRIPT = /^Hello from the fake recogniser, \d+ samples\. Second segment\.$/u;
const DICTATION_PAGE = /\/dictation-window\/dictation\.html$/u;
/** A real recogniser, when one is built: `NEORE_WHISPER_CLI` and `NEORE_WHISPER_MODEL`, and `NEORE_WHISPER_CLIP` (16 kHz mono WAV of speech that says `NEORE_WHISPER_EXPECT`, "test" by default). */
const REAL = { cli: process.env.NEORE_WHISPER_CLI, clip: process.env.NEORE_WHISPER_CLIP, expect: process.env.NEORE_WHISPER_EXPECT ?? "test", model: process.env.NEORE_WHISPER_MODEL };

const USE_MICROPHONE = process.env.NEORE_E2E_MICROPHONE === "1";

let server: http.Server;
let scratch: string;
let tone: string;

/** Two seconds of a tone: what the fake microphone plays, and what the page sends, when no clip is given. */
const toneWav = (): Buffer => {
    const samples = Buffer.alloc(16_000 * 2 * 2);

    for (let index = 0; index < 32_000; index += 1) {
        samples.writeInt16LE(Math.round(Math.sin((index / 16_000) * 2 * Math.PI * 440) * 8000), index * 2);
    }

    return wavBytes(samples, 16_000);
};

test.beforeAll(async () => {
    server = http.createServer((_request, response) => {
        response.setHeader("content-type", "text/html");
        response.end("<!doctype html><title>site</title><body>site</body>");
    });
    await new Promise<void>((resolve) => {
        server.listen(SITE_PORT, "127.0.0.1", resolve);
    });
    execFileSync(process.execPath, ["scripts/build.mjs"], {
        cwd: appDirectory,
        env: { ...process.env, NEORE_SITE_URL: SITE },
        stdio: "inherit",
    });
    scratch = await mkdtemp(path.join(os.tmpdir(), "neore-dictation-e2e-"));
    tone = path.join(scratch, "tone.wav");
    await writeFile(tone, toneWav());
});

test.afterAll(async () => {
    server.close();
    await rm(scratch, { force: true, recursive: true });
});

interface Launched {
    app: ElectronApplication;
    temp: string;
    userData: string;
}

/**
 * A fresh app with a fake microphone, its own user-data and temp folders (so a scan of them is clean), and a model file for the fake recogniser.
 * Dictation is opt-in: the settings file in the new user-data folder turns it on, unless `enabled` is false (a first run).
 */
const launch = async (clip = tone, enabled = true): Promise<Launched> => {
    const userData = await mkdtemp(path.join(scratch, "user-"));

    if (enabled) {
        await mkdir(path.join(userData, "dictation"), { recursive: true });
        await writeFile(path.join(userData, "dictation", "settings.json"), JSON.stringify({ enabled: true }));
    }

    const temporary = await mkdtemp(path.join(scratch, "tmp-"));
    const app = await electron.launch({
        args: [
            ".",
            `--user-data-dir=${userData}`,
            "--use-fake-device-for-media-stream",
            "--use-fake-ui-for-media-stream",
            `--use-file-for-fake-audio-capture=${clip}`,
        ],
        cwd: appDirectory,
        env: { ...process.env, TEMP: temporary, TMP: temporary, TMPDIR: temporary },
    });

    // The app is handed over while it still starts, and publishes its probe in steps.
    await expect
        .poll(async () => await app.evaluate(() => typeof (globalThis as unknown as { neoreShell?: { dictation?: Partial<Probe> } }).neoreShell?.dictation?.useTestEngine), { timeout: 20_000 })
        .toBe("function");

    return { app, temp: temporary, userData };
};

const useFakeRecogniser = async (app: ElectronApplication, behaviour = "recognise"): Promise<void> => {
    const modelPath = path.join(scratch, `model-${behaviour}.bin`);

    await writeFile(modelPath, behaviour);
    await app.evaluate((_electron, engine) => (globalThis as unknown as { neoreShell: { dictation: Probe } }).neoreShell.dictation.useTestEngine(engine), {
        args: [FAKE_HELPER],
        command: NODE,
        modelPath,
    });
};

type ProbeMethod = "begin" | "cancel" | "end" | "helperPid" | "outcome" | "state";

/** Calls one of the probe's functions in the main process. */
const call = <Result = void>(app: ElectronApplication, method: ProbeMethod): Promise<Result> =>
    app.evaluate((_electron, name) => (globalThis as unknown as { neoreShell: { dictation: Record<string, () => unknown> } }).neoreShell.dictation[name]?.(), method) as Promise<Result>;

const audioBytes = (app: ElectronApplication): Promise<number> =>
    app.evaluate(() => (globalThis as unknown as { neoreShell: { dictation: Probe } }).neoreShell.dictation.audioBytes);

const findPage = async (app: ElectronApplication, isMatch: (url: string) => boolean): Promise<Page> => {
    await expect.poll(() => app.windows().filter((page) => isMatch(page.url())).length, { timeout: 20_000 }).toBeGreaterThan(0);

    return app.windows().find((page) => isMatch(page.url())) as Page;
};

const siteWindow = (app: ElectronApplication): Promise<Page> => findPage(app, (url) => url.startsWith(SITE));

/** Takes what the shell holds for the composer, which comes a moment after the outcome. */
const takeDraft = (site: Page): Promise<string | undefined> => site.evaluate(() => (globalThis as { neoreNative?: SiteBridge }).neoreNative?.takePendingDraft());

/** The samples of a 16 kHz mono 16-bit WAV, without its header. */
const pcmOf = (wav: Buffer): Buffer => wav.subarray(wav.indexOf("data") + 8);

/** Sends `pcm` through the capture page's bridge, 1024 samples at a time, as the page's own capture does. */
const sendAudio = async (page: Page, pcm: Buffer = pcmOf(toneWav())): Promise<void> => {
    await page.evaluate((encoded) => {
        const bridge = (globalThis as unknown as { neoreDictation: { audio: (chunk: ArrayBuffer) => void } }).neoreDictation;
        const bytes = Uint8Array.from(atob(encoded), (character) => character.codePointAt(0) ?? 0);

        for (let offset = 0; offset < bytes.length; offset += 2048) {
            bridge.audio(bytes.slice(offset, offset + 2048).buffer);
        }
    }, pcm.toString("base64"));
};

/** Waits for the dictation that was started to record, and gets `pcm` to the main process. */
const speakInto = async (app: ElectronApplication, pcm: Buffer = pcmOf(toneWav())): Promise<void> => {
    // A dictation that ends before it records says why (its outcome), instead of only "idle".
    await expect
        .poll(
            async () => {
                const state = await call<string>(app, "state");

                if (state === "idle") {
                    throw new Error(`the dictation ended before it recorded: ${await call<string | undefined>(app, "outcome")}`);
                }

                return state;
            },
            { timeout: 15_000 },
        )
        .toBe("recording");

    if (!USE_MICROPHONE) {
        await sendAudio(await findPage(app, (url) => DICTATION_PAGE.test(url)), pcm);
    }

    await expect.poll(() => audioBytes(app), { timeout: 15_000 }).toBeGreaterThan(48_000);
};

/**
 * Starts a dictation and gets `pcm` (two seconds of a tone by default) to the main process. The audio is sent through the capture
 * page's real preload bridge, the channel its microphone code uses, so the suite does not depend on an audio device; with
 * `NEORE_E2E_MICROPHONE=1` the page captures the (fake) microphone itself.
 */
const dictate = async (app: ElectronApplication, pcm: Buffer = pcmOf(toneWav())): Promise<void> => {
    await call(app, "begin");
    await speakInto(app, pcm);
};

const walk = async (directory: string): Promise<string[]> => {
    const found: string[] = [];

    let entries: Dirent[] = [];

    try {
        entries = await readdir(directory, { withFileTypes: true });
    } catch {
        // Not created yet.
    }

    for (const entry of entries) {
        const full = path.join(directory, entry.name);

        if (entry.isDirectory()) {
            found.push(...await walk(full));
        } else if (entry.isFile()) {
            found.push(full);
        }
    }

    return found;
};

/** Distinctive samples appended to the audio the suite sends: if any file holds them, the recording was written to disk. Not sent when the page captures the microphone itself. */
const PCM_MARKER = Buffer.from("NEORE-AUDIO-MARKER-0123456789ABCDEF!!".repeat(64));

/** Files in `directories` that look like recorded audio: a RIFF/WAVE header, or the samples that were sent, anywhere in them. */
const audioFiles = async (directories: string[]): Promise<string[]> => {
    const found: string[] = [];

    const files = (await Promise.all(directories.map((directory) => walk(directory)))).flat();

    for (const file of files) {
        if ((await stat(file)).size < 44) {
            continue;
        }

        const content = await readFile(file);

        if (content.includes("WAVEfmt ") || content.includes(PCM_MARKER)) {
            found.push(file);
        }
    }

    return found;
};

test("with the network blocked, a dictation completes and inserts its text as a draft", async () => {
    const { app, temp, userData } = await launch();

    try {
        const site = await siteWindow(app);

        await useFakeRecogniser(app);
        const marked = Buffer.concat([pcmOf(toneWav()), PCM_MARKER]);

        await dictate(app, marked);

        // The capture window cannot reach anything: not the internet, not the loopback site, not a file outside its own folder.
        const page = await findPage(app, (url) => DICTATION_PAGE.test(url));
        const attempts = await page.evaluate(async (site_) => {
            const tryFetch = async (url: string) => {
                try {
                    await fetch(url);

                    return "reached";
                } catch {
                    return "blocked";
                }
            };

            return [await tryFetch("https://example.org/"), await tryFetch(site_), await tryFetch("file:///etc/hosts")];
        }, SITE);

        expect(attempts).toStrictEqual(["blocked", "blocked", "blocked"]);
        // The page's CSP is only the first wall: the session itself cancels everything that is not the window's own assets.
        const fromSession = await app.evaluate(async ({ session }, urls) => {
            const results: string[] = [];

            for (const url of urls) {
                try {
                    await session.fromPartition("dictation").fetch(url);
                    results.push("reached");
                } catch (error) {
                    results.push(String(error));
                }
            }

            return results;
        }, ["https://example.org/", SITE]);

        // ERR_BLOCKED_BY_CLIENT is the request filter's own cancel, not an offline machine.
        expect(fromSession).toHaveLength(2);

        for (const result of fromSession) {
            expect(result).toContain("ERR_BLOCKED_BY_CLIENT");
        }

        // Its bridge is the preload's functions, nothing of the site's, and no Node.
        expect(new Set(await page.evaluate(() => Object.keys((globalThis as { neoreDictation?: object }).neoreDictation ?? {})))).toStrictEqual(new Set(["audio", "cancel", "ended", "failed", "finish", "onLocked", "onStop", "onTranscribing"]));
        expect(await page.evaluate(() => [typeof (globalThis as { neoreNative?: unknown }).neoreNative, typeof (globalThis as { require?: unknown }).require])).toStrictEqual(["undefined", "undefined"]);

        await call(app, "end");
        await expect.poll(() => call<string | undefined>(app, "outcome")).toBe("inserted");

        await expect.poll(() => takeDraft(site)).toMatch(FAKE_TRANSCRIPT);
        // The window closed on release, and nothing recorded stayed on disk.
        await expect.poll(() => app.windows().filter((window) => DICTATION_PAGE.test(window.url())).length).toBe(0);
    } finally {
        await app.close();
    }

    // After the app has quit: while it runs, Windows keeps some of its own files (the cookie store) open and unreadable.
    expect(await audioFiles([userData, temp])).toStrictEqual([]);
});

test("killing the helper shows an error and does not take the app down", async () => {
    const { app } = await launch();

    try {
        await siteWindow(app);
        await useFakeRecogniser(app);
        await dictate(app);

        const pid = await call<number | undefined>(app, "helperPid");

        expect(pid).toBeGreaterThan(0);
        process.kill(pid as number, "SIGKILL");

        await expect.poll(() => call<string | undefined>(app, "outcome")).toBe("error");
        expect(await call<string>(app, "state")).toBe("idle");
        await expect.poll(() => app.windows().filter((window) => DICTATION_PAGE.test(window.url())).length).toBe(0);

        // The app is alive and the next dictation works. No key-up was seen, so where a held shortcut repeats a press at once counts as one.
        await expect(async () => {
            await call(app, "begin");
            expect(await call<string>(app, "state")).not.toBe("idle");
        }).toPass({ intervals: [FIRST_REPEAT_MS + 100], timeout: 10_000 });
        await speakInto(app);
        await call(app, "end");
        await expect.poll(() => call<string | undefined>(app, "outcome")).toBe("inserted");
    } finally {
        await app.close();
    }
});

test("a helper that dies while it holds the audio is also an error, not a crash", async () => {
    const { app } = await launch();

    try {
        await siteWindow(app);
        await useFakeRecogniser(app, "die");
        await dictate(app);
        await call(app, "end");

        await expect.poll(() => call<string | undefined>(app, "outcome")).toBe("error");
        expect(await call<string>(app, "state")).toBe("idle");
    } finally {
        await app.close();
    }
});

test("Escape cancels: nothing is recognised and the window closes", async () => {
    const { app } = await launch();

    try {
        await siteWindow(app);
        await useFakeRecogniser(app);
        await dictate(app);
        await call(app, "cancel");

        await expect.poll(() => call<string | undefined>(app, "outcome")).toBe("cancelled");
        await expect.poll(() => app.windows().filter((window) => DICTATION_PAGE.test(window.url())).length).toBe(0);
    } finally {
        await app.close();
    }
});

/** Whether the app holds the dictation shortcut with the OS right now. */
const shortcutHeld = (app: ElectronApplication): Promise<boolean> => app.evaluate(({ globalShortcut }, accelerator) => globalShortcut.isRegistered(accelerator), DICTATION_SHORTCUT);

/** Only this runner's OS has been seen refusing the shortcut for a process that is not ours. */
const OS_MAY_REFUSE_SHORTCUT = process.platform === "win32" && process.arch === "arm64";

const shortcutState = (app: ElectronApplication): Promise<ReturnType<Probe["shortcut"]>> =>
    app.evaluate(() => (globalThis as unknown as { neoreShell: { dictation: Probe } }).neoreShell.dictation.shortcut());

/** macOS lets a program press keys only with a permission a person grants, so there the test calls what the shortcut calls. */
const HAS_REAL_KEYS = process.platform !== "darwin";

/**
 * Windows: `keybd_event`, with the virtual key codes of Ctrl, Shift and the letter; 2 is "key up". The first tap is an unhurried one, so that the
 * window has the focus in time to see it end. PowerShell runs without a window of its own, which would take that focus. It prints the window that
 * Windows itself has in front before the taps and at the end of each: Electron calls its window focused also when another one keeps the keyboard.
 */
const windowsTaps = (appPid: number): string => `
Add-Type -Namespace Test -Name Keys -MemberDefinition '
[DllImport("user32.dll")] public static extern void keybd_event(byte key, byte scan, uint flags, System.UIntPtr extra);
[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(System.IntPtr window, System.Text.StringBuilder text, int length);
[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(System.IntPtr window, System.Text.StringBuilder text, int length);
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr window, out uint process);'
function Show-Front($when) {
    $window = [Test.Keys]::GetForegroundWindow()
    $title = New-Object System.Text.StringBuilder 200
    $class = New-Object System.Text.StringBuilder 200
    [uint32]$owner = 0
    [void][Test.Keys]::GetWindowText($window, $title, 200)
    [void][Test.Keys]::GetClassName($window, $class, 200)
    [void][Test.Keys]::GetWindowThreadProcessId($window, [ref]$owner)
    $whose = if ($owner -eq ${appPid}) { 'ours' } else { 'not ours' }
    Write-Output ('{0}: {1} [{2}, {3}], {4}' -f $when, $title, $class, (Get-Process -Id $owner -ErrorAction SilentlyContinue).ProcessName, $whose)
}
$chord = 0x11, 0x10, [byte][char]'${DICTATION_LETTER}'
Show-Front 'before the taps'
foreach ($held in 250, 60) {
    foreach ($key in $chord) { [Test.Keys]::keybd_event($key, 0, 0, [System.UIntPtr]::Zero) }
    Start-Sleep -Milliseconds $held
    Show-Front 'at the end of a tap'
    foreach ($key in $chord) { [Test.Keys]::keybd_event($key, 0, 2, [System.UIntPtr]::Zero) }
    Start-Sleep -Milliseconds 200
}`;
const LINUX_LETTER = DICTATION_LETTER.toLowerCase();
const LINUX_TAP = ["keydown", "ctrl", "keydown", "shift", "keydown", LINUX_LETTER, "sleep", "0.06", "keyup", LINUX_LETTER, "keyup", "shift", "keyup", "ctrl", "sleep", "0.2"];

/** Notes what each window that opens from now on sees of the focus and the keys: why a pair of taps was not taken cannot be seen from outside. */
const watchWindows = (app: ElectronApplication): Promise<void> =>
    app.evaluate(({ app: electronApp }) => {
        const seen: string[] = [];
        const note = (what: string): void => {
            seen.push(what);
        };

        Object.assign(globalThis, { seenByWindows: seen });
        electronApp.on("browser-window-created", (_event, window) => {
            note("opened");
            window.on("focus", () => note("focus"));
            window.on("blur", () => note("blur"));
            window.on("closed", () => note("closed"));
            window.webContents.on("before-input-event", (_inputEvent, { key, type }) => note(`${type} ${key}`));
        });
    });

const seenByWindows = (app: ElectronApplication): Promise<string> => app.evaluate(() => (globalThis as unknown as { seenByWindows: string[] }).seenByWindows.join(", "));

/** Presses the shortcut twice, letting go of all of its keys each time. Resolves with what Windows had in front meanwhile. */
const tapTwice = async (app: ElectronApplication): Promise<string> => {
    if (process.platform === "linux") {
        // eslint-disable-next-line sonarjs/no-os-command-from-path -- a test, on the machine's own tools
        execFileSync("xdotool", [...LINUX_TAP, ...LINUX_TAP]);
    } else if (process.platform === "win32") {
        // eslint-disable-next-line sonarjs/no-os-command-from-path -- a test, on the machine's own tools
        return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", windowsTaps(await app.evaluate(() => process.pid))], { encoding: "utf8", windowsHide: true });
    } else {
        await call(app, "begin");
        await call(app, "begin");
    }

    return "";
};

test(`two quick ${HAS_REAL_KEYS ? "taps on the keyboard" : "presses"} lock the recording: it goes on when the main window takes the focus, and Finish inserts the text`, async () => {
    const { app } = await launch();

    try {
        const site = await siteWindow(app);

        await useFakeRecogniser(app);

        if (HAS_REAL_KEYS) {
            const { held, refused } = await shortcutState(app);

            // Without the shortcut there is nothing to tap: only a system that refused it, or a computer without a speech helper, may be left out.
            test.skip(OS_MAY_REFUSE_SHORTCUT && refused, "Windows arm64 refused the shortcut: another process holds it");
            // The CI jobs build the helper first, so there it is a failure.
            test.skip(process.env.CI === undefined && !held && !refused, "no speech helper was built on this computer, so the app did not take the shortcut");
            expect(held).toBe(true);
        }

        // The window of a pair that was not taken closes again, maybe while it is asked.
        const isLocked = async (): Promise<boolean> => {
            try {
                return (await app.windows().find((window) => DICTATION_PAGE.test(window.url()))?.getByRole("button", { name: "Finish" }).isVisible()) ?? false;
            } catch {
                return false;
            }
        };

        await watchWindows(app);

        // As a person would, again when the first pair was not taken: the keys of a first tap can be up before the window sees them.
        await expect(async () => {
            const inFront = await tapTwice(app);

            await expect.poll(async () => await isLocked() ? "locked" : `our windows saw: ${await seenByWindows(app)}\n${inFront}`, { timeout: 3000 }).toBe("locked");
        }).toPass({ timeout: 40_000 });

        const page = await findPage(app, (url) => DICTATION_PAGE.test(url));

        await expect(page.getByRole("status")).toContainText("Recording");
        await app.evaluate(({ BrowserWindow }) => {
            BrowserWindow.getAllWindows()
                .find((window) => !window.webContents.getURL().startsWith("file:"))
                ?.focus();
        });
        await sendAudio(page);
        await expect.poll(() => audioBytes(app)).toBeGreaterThan(48_000);
        expect(await call<string>(app, "state")).toBe("recording");

        await page.getByRole("button", { name: "Finish" }).click();
        await expect.poll(() => call<string | undefined>(app, "outcome")).toBe("inserted");
        await expect.poll(() => takeDraft(site)).toMatch(FAKE_TRANSCRIPT);
        await expect.poll(() => app.windows().filter((window) => DICTATION_PAGE.test(window.url())).length).toBe(0);
    } finally {
        await app.close();
    }
});

test("only the dictation window is given the microphone", async () => {
    const { app } = await launch();

    try {
        await siteWindow(app);
        await useFakeRecogniser(app);

        const microphone = (page: Page) =>
            page.evaluate(async () => {
                const status = await navigator.permissions.query({ name: "microphone" as PermissionName });

                return status.state;
            });

        // The Quick Composer is a local page of ours, and is refused. It is created on its first use.
        await app.evaluate(() => (globalThis as { neoreShell?: { toggleQuickComposer: () => void } }).neoreShell?.toggleQuickComposer());
        const composer = await findPage(app, (url) => url.endsWith("/quick-composer/index.html"));

        expect(await microphone(composer)).toBe("denied");

        await call(app, "begin");
        // As `dictate` does: a dictation that ends before it records says why (its outcome), instead of only "idle".
        await expect
            .poll(
                async () => {
                    const state = await call<string>(app, "state");

                    if (state === "idle") {
                        throw new Error(`the dictation ended before it recorded: ${await call<string | undefined>(app, "outcome")}`);
                    }

                    return state;
                },
                { timeout: 15_000 },
            )
            .toBe("recording");
        expect(await microphone(await findPage(app, (url) => DICTATION_PAGE.test(url)))).toBe("granted");
        // And the window goes away with the dictation: the grant does not outlive it.
        await call(app, "cancel");
        await expect.poll(() => app.windows().filter((window) => DICTATION_PAGE.test(window.url())).length).toBe(0);
    } finally {
        await app.close();
    }
});

const SETTINGS_PAGE = /\/dictation-settings-window\/settings\.html$/u;
const DICTATION_KEY = /dictation|settings/iu;

const MODEL_FILES = ["ggml-small.bin", "ggml-large-v3-turbo-q5_0.bin"];

test("on a first run the switch is off: a press opens no window and downloads nothing", async () => {
    const { app, userData } = await launch(tone, false);

    try {
        await siteWindow(app);
        await call(app, "begin");

        await expect.poll(() => call<string | undefined>(app, "outcome")).toBe("disabled");
        expect(await call<string>(app, "state")).toBe("idle");
        expect(app.windows().filter((window) => DICTATION_PAGE.test(window.url()))).toHaveLength(0);
        expect(await walk(path.join(userData, "dictation", "models"))).toStrictEqual([]);
    } finally {
        await app.close();
    }
});

test("the settings window saves the words typed just before it is closed, and shows the stored list when the box is left", async () => {
    const { app, userData } = await launch(tone, false);

    try {
        const settingsFile = path.join(userData, "dictation", "settings.json");
        const storedWords = async (): Promise<string[] | undefined> => {
            try {
                return JSON.parse(await readFile(settingsFile, "utf8")).words;
            } catch {
                return undefined;
            }
        };

        await useFakeRecogniser(app);
        await app.evaluate(() => (globalThis as unknown as { neoreShell: { dictation: Probe } }).neoreShell.dictation.openSettings());

        const page = await findPage(app, (url) => SETTINGS_PAGE.test(url));
        const words = page.getByRole("textbox", { name: "Your words" });

        // A word over the limit is cut: once the box is left, it shows the list that is used, also after the delay already saved it.
        await words.fill(`Neore\n${"x".repeat(41)}`);
        await expect.poll(storedWords).toStrictEqual(["Neore"]);
        await words.blur();
        await expect(words).toHaveValue("Neore");

        // Closed while the cursor is still in the box and before the delay has run out: the page saves first.
        await words.fill("Neore\nLunora");
        await app.evaluate(({ BrowserWindow }) => {
            BrowserWindow.getAllWindows()
                .find((window) => window.webContents.getURL().endsWith("/dictation-settings-window/settings.html"))
                ?.close();
        });
        await expect.poll(() => app.windows().filter((window) => SETTINGS_PAGE.test(window.url())).length).toBe(0);
        expect(await storedWords()).toStrictEqual(["Neore", "Lunora"]);
    } finally {
        await app.close();
    }
});

test("the settings window turns dictation on, deletes a model file, and is out of the site's reach", async () => {
    const { app, userData } = await launch(tone, false);

    try {
        const site = await siteWindow(app);
        const models = path.join(userData, "dictation", "models");

        await mkdir(models, { recursive: true });
        await Promise.all(MODEL_FILES.map((file) => writeFile(path.join(models, file), "weights")));

        // The site has no way to open it or to reach it: nothing about dictation settings on its bridge.
        const siteKeys = await site.evaluate(() => Object.keys((globalThis as { neoreNative?: object }).neoreNative ?? {}));

        expect(siteKeys.filter((key) => DICTATION_KEY.test(key))).toStrictEqual([]);

        // The page offers the switch only where the speech helper exists; the fake recogniser stands in for it.
        await useFakeRecogniser(app);
        await app.evaluate(() => (globalThis as unknown as { neoreShell: { dictation: Probe } }).neoreShell.dictation.openSettings());

        const page = await findPage(app, (url) => SETTINGS_PAGE.test(url));
        const switchControl = page.getByRole("switch", { name: "Dictate on this computer" });

        await expect(switchControl).not.toBeChecked();
        // Off, the app does not hold the key: other apps keep it.
        expect(await shortcutHeld(app)).toBe(false);
        expect(new Set(await page.evaluate(() => Object.keys((globalThis as { neoreDictationSettings?: object }).neoreDictationSettings ?? {})))).toStrictEqual(
            new Set(["download", "flushed", "get", "onChanged", "onFlush", "remove", "update"]),
        );
        expect(await page.evaluate(() => [typeof (globalThis as { neoreNative?: unknown }).neoreNative, typeof (globalThis as { require?: unknown }).require])).toStrictEqual(["undefined", "undefined"]);

        await switchControl.check();
        await expect.poll(async () => JSON.parse(await readFile(path.join(userData, "dictation", "settings.json"), "utf8")).enabled).toBe(true);
        const held = { held: true, platform: expect.any(String), refused: false, registered: true, wanted: true };

        if (OS_MAY_REFUSE_SHORTCUT) {
            // The GitHub-hosted Windows arm64 runner has some process holding Ctrl+Shift+D and, intermittently, Ctrl+Shift+Y, so the
            // OS refuses `register` there whatever the app does. Wait for the OS's answer; when it is a refusal, what stays checkable
            // is that the app says so rather than claiming the key: not held, not registered, still wanted, refusal reported.
            await expect.poll(async () => (await shortcutState(app)).held || (await shortcutState(app)).refused, { message: "the OS neither granted nor refused the shortcut" }).toBe(true);

            if ((await shortcutState(app)).refused) {
                test.info().annotations.push({ description: "Windows arm64 refused the shortcut (another process holds it); the held-key assertion was skipped", type: "skipped" });
                expect(await shortcutState(app)).toEqual({ held: false, platform: expect.any(String), refused: true, registered: false, wanted: true });
            } else {
                expect(await shortcutState(app)).toEqual(held);
                await expect.poll(() => shortcutHeld(app)).toBe(true);
            }
        } else {
            // Polls the whole state: when it stays unheld, the failure shows whether the switch wanted it, and what the OS said.
            await expect.poll(() => shortcutState(app)).toEqual(held);
            // The app's state comes from its own constant; this checks the accelerator this spec names for the platform.
            await expect.poll(() => shortcutHeld(app)).toBe(true);
        }

        await page.getByLabel("Language").selectOption("de");
        await expect.poll(async () => JSON.parse(await readFile(path.join(userData, "dictation", "settings.json"), "utf8")).language).toBe("de");

        await page.getByRole("button", { name: "Delete Small from this computer" }).click();
        await expect.poll(() => readdir(models)).not.toContain("ggml-small.bin");
        expect(await readdir(models)).toStrictEqual(["ggml-large-v3-turbo-q5_0.bin"]);
        await expect(page.getByRole("status").filter({ hasText: "was deleted from this computer" })).toBeVisible();

        await switchControl.uncheck();
        await expect.poll(() => shortcutHeld(app)).toBe(false);

        // The window cannot reach the network either.
        const reached = await page.evaluate(async (site_) => {
            try {
                await fetch(site_);

                return "reached";
            } catch {
                return "blocked";
            }
        }, SITE);

        expect(reached).toBe("blocked");
    } finally {
        await app.close();
    }
});

// Registered only when a real recogniser is given (NEORE_WHISPER_CLI, NEORE_WHISPER_MODEL and NEORE_WHISPER_CLIP): `.github/workflows/dictation-desktop.yml` builds one, with a model and whisper.cpp's own spoken clip, on every supported OS.
if (REAL.cli !== undefined && REAL.model !== undefined && REAL.clip !== undefined) {
    test("recognises a spoken clip on the device", async () => {
        const { app } = await launch(REAL.clip);

        try {
            const site = await siteWindow(app);

            await app.evaluate((_electron, engine) => (globalThis as unknown as { neoreShell: { dictation: Probe } }).neoreShell.dictation.useTestEngine(engine), {
                args: [],
                command: REAL.cli as string,
                modelPath: REAL.model as string,
            });
            await dictate(app, pcmOf(await readFile(REAL.clip as string)));
            await call(app, "end");
            await expect.poll(() => call<string | undefined>(app, "outcome"), { timeout: 60_000 }).toBe("inserted");

            await expect.poll(async () => (await takeDraft(site))?.toLowerCase()).toContain(REAL.expect);
        } finally {
            await app.close();
        }
    });
}
