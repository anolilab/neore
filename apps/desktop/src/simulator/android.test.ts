import { describe, expect, it } from "vitest";

import { AndroidEmulators, commandsOf, elementInTree, parseAdbDevices, parseAvds, typeCommands } from "./android.js";
import type { Device } from "./devices.js";
import type { RunTool, ToolCall } from "./run-tool.js";
import type { ToolPlaces } from "./tools.js";

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]), Buffer.from("IHDR"), Buffer.alloc(30, 1)]);

/** A picture 1080 by 2400, as far as its header goes. */
const picture = (width = 1080, height = 2400): Buffer => {
    const png = Buffer.from(PNG);

    png.writeUInt32BE(width, 16);
    png.writeUInt32BE(height, 20);

    return png;
};

const answer = (stdout: Buffer | string = "", code: number | null = 0) => {
    return { code, stderr: "", stdout: Buffer.from(stdout) };
};

const BOOT = "0f5f2ad1-3c1b-4a52-9c0e-1f2e3d4c5b6a";
/** What each command for the device's shell begins with. */
const HERE = `[ "$(cat /proc/sys/kernel/random/boot_id)" = ${BOOT} ] || exit 97; `;

const setup = (answers: (args: string) => ReturnType<typeof answer> | undefined, tools: ToolPlaces = {}) => {
    const calls: ToolCall[] = [];
    const clock = { now: 0 };
    const ends: (() => void)[] = [];
    const run: RunTool = async (call) => {
        calls.push(call);

        return answers(call.args.join(" ")) ?? answer();
    };
    const started: string[][] = [];
    const emulators = new AndroidEmulators(
        () => {
            return { adb: "/sdk/platform-tools/adb", emulator: "/sdk/emulator/emulator", ...tools };
        },
        run,
        async ({ args }, onEnd) => {
            started.push(args);
            ends.push(onEnd);
        },
        { beforeAdb: async () => {}, now: () => clock.now },
    );

    return { calls, clock, emulators, ends, started };
};

const device = (id = "emulator-5554"): Device => {
    return { boot: BOOT, id, kind: "android", name: "Pixel_9", os: "Android 16", state: "running", touch: true, transport: "7" };
};

describe("android emulators", () => {
    it("never lists a phone, on a cable, on the network or one that says it is an emulator", async () => {
        expect(
            parseAdbDevices(
                "List of devices attached\nR5CT900ABCD device usb:1 model:SM_S911B transport_id:1\n192.168.1.20:5555 device\nemulator-5554 device product:sdk transport_id:12\nemulator-5556 offline\nemulator-5558;id device\n",
            ),
        ).toStrictEqual([
            { isOnline: true, serial: "emulator-5554", transport: "12" },
            { isOnline: false, serial: "emulator-5556" },
        ]);

        // A phone may choose its serial number; it does not run on the emulator's kernel.
        const { emulators } = setup((args) => {
            if (args === "devices -l") {
                return answer("emulator-5554 device transport_id:7\nemulator-5556 device transport_id:8\n");
            }

            if (args.startsWith("-t 7 shell getprop")) {
                return answer(`1\r\n1\r\n16\r\n1\r\n${BOOT}\r\n`);
            }

            if (args === "-s emulator-5554 emu avd name") {
                return answer("Pixel_9\r\nOK\r\n");
            }

            return answer(args === "-list-avds" ? "INFO    | Storing crashdata in: /tmp/x\nPixel_9\nTablet\n" : "\n\n14\n1\n");
        });

        await expect(emulators.list()).resolves.toStrictEqual({
            devices: [
                device(),
                { id: "avd:Tablet", kind: "android", name: "Tablet", os: "", state: "stopped", touch: true },
            ],
            notes: [],
        });
    });

    it("says what is missing", async () => {
        const none = new AndroidEmulators(() => {
            return {};
        }, async () => answer(), async () => {}, { beforeAdb: async () => {}, now: () => 0 });

        await expect(none.list()).resolves.toMatchObject({ devices: [], notes: [expect.stringContaining("Android SDK was not found")] });
    });

    it("types a text the device's shell cannot read as anything else", () => {
        expect(typeCommands("a b")).toStrictEqual(["input text 'a%sb'"]);
        expect(typeCommands("'; reboot; $(id) `id` \"x\" && \\")).toStrictEqual([String.raw`input text ''\'';%sreboot;%s$(id)%s${"`id`"}%s"x"%s&&%s\'`]);
        // The device would read `%s` as a space.
        expect(typeCommands("50%sure")).toStrictEqual(["input text '50%'", "input text 'sure'"]);
        expect(typeCommands("x".repeat(450)).map((command) => command.length)).toStrictEqual([213, 213, 63]);

        for (const refused of ["Grüße", "a\nid", "a\u{0}b", "😀", ""]) {
            expect(() => typeCommands(refused)).toThrow("Only plain letters");
        }
    });

    it("sends touches as numbers inside the screen", () => {
        const screen = { height: 2400, width: 1080 };

        expect(commandsOf({ at: { x: 0.5, y: 0.5 }, do: "tap", screen })).toStrictEqual(["input tap 540 1200"]);
        expect(commandsOf({ at: { x: 0, y: 0 }, do: "swipe", ms: 299.6, screen, to: { x: 1, y: 1 } })).toStrictEqual(["input swipe 0 0 1079 2399 300"]);
        expect(commandsOf({ do: "key", key: "back" })).toStrictEqual(["input keyevent 4"]);
    });

    it("names an emulator by its serial alone and stops at one that is none", async () => {
        const { calls, emulators, started } = setup(() => undefined);

        await emulators.stop(device());
        expect(calls[0]).toMatchObject({ args: ["-s", "emulator-5554", "emu", "kill"], file: "/sdk/platform-tools/adb" });

        await Promise.all(
            ["R5CT900ABCD", "avd:Pixel_9", "-a", "emulator-5554 shell"].map(async (id) => await expect(emulators.stop(device(id))).rejects.toThrow("not running")),
        );

        await emulators.start({ ...device("avd:Tablet"), state: "stopped" });
        await expect(emulators.start(device("avd:-qemu"))).rejects.toThrow("cannot be started");
        expect(started).toStrictEqual([["-avd", "Tablet", "-no-window"]]);
    });

    it("installs only an .apk and starts only a package", async () => {
        const { calls, emulators } = setup((args) => (args.includes("monkey") ? answer("** No activities found to run, monkey aborted.") : undefined));

        await expect(emulators.install(device(), "/copies/Demo.app")).rejects.toThrow(".apk");
        await emulators.install(device(), "/copies/a b/demo.apk");
        // Held to the connection by its number: the port may be another emulator's by then.
        expect(calls.map(({ args }) => args)).toStrictEqual([
            ["-t", "7", "shell", `${HERE}true`],
            ["-t", "7", "install", "-r", "/copies/a b/demo.apk"],
        ]);
        await expect(emulators.launch(device(), "com.a;reboot")).rejects.toThrow("not the name");
        await expect(emulators.launch(device(), "com.example.\u{212A}ey")).rejects.toThrow("not the name");
        await expect(emulators.launch(device(), "com.example.app")).rejects.toThrow("Is it installed");
    });

    it("takes a picture past a warning, and none that is something else or claims to be huge", async () => {
        const of = async (output: Buffer) => await setup(() => answer(output)).emulators.picture(device());

        const warning = Buffer.from("[Warning] Multiple displays were found\n");
        const both = Buffer.concat([warning, picture()]);

        await expect(of(both)).resolves.toMatchObject({ size: { height: 2400, width: 1080 } });
        await expect(of(Buffer.from("error: device offline"))).rejects.toThrow("no picture");
        await expect(of(picture(100_000, 100_000))).rejects.toThrow("too large");
        await expect(of(picture(0, 5))).rejects.toThrow("too large");
    });

    it("tells what is at a place, and never what a password field holds", () => {
        const tree = `<?xml version='1.0'?><hierarchy><node class="android.widget.FrameLayout" text="" clickable="false" bounds="[0,0][1000,2000]">
            <node class="android.view.ViewGroup" text="" clickable="true" bounds="[0,100][1000,300]"><node class="android.widget.TextView" text="Buy &amp; pay &#10;now" clickable="false" bounds="[10,110][500,200]" /></node>
            <node class="android.widget.EditText" text="hunter2" password="true" clickable="true" bounds="[0,400][1000,500]" />
            <node class="android.widget.ImageButton" content-desc="Close" clickable="true" bounds="[0,600][100,700]" /></node></hierarchy>`;

        expect(elementInTree(tree, 700, 200)).toStrictEqual({ kind: "element", label: "Buy & pay \nnow" });
        expect(elementInTree(tree, 5, 450)).toStrictEqual({ kind: "text field", label: "" });
        expect(elementInTree(tree, 50, 650)).toStrictEqual({ kind: "button", label: "Close" });
        expect(elementInTree("ERROR: could not get idle state.", 1, 1)).toBeUndefined();
        // An app that would keep the main process busy with its text.
        expect(elementInTree(`<node ${"a".repeat(2_000_000)}`, 1, 1)).toBeUndefined();
        expect(elementInTree("<node ".repeat(300_000), 1, 1)).toBeUndefined();
    });

    it("does not name what lies under something it did not read", () => {
        const cancel = '<node text="Cancel" clickable="true" bounds="[0,0][100,100]" />';
        const filler = '<node text="" clickable="false" bounds="[0,0][1,1]" />';
        const pay = '<node text="Pay now" clickable="true" bounds="[0,0][100,100]" />';

        expect(elementInTree(cancel + filler.repeat(4998) + pay, 50, 50)?.label).toBe("Pay now");
        expect(elementInTree(cancel + filler.repeat(4999) + pay, 50, 50)).toBeUndefined();
    });

    it("holds every command to the run of the device the person was asked about", async () => {
        const { calls, emulators } = setup((args) => (args.includes("input") ? answer("", 97) : undefined));

        await expect(emulators.act(device(), { do: "key", key: "home" })).rejects.toThrow("Another device has taken the place");
        await expect(emulators.launch(device(), "com.example.app")).resolves.toBeUndefined();
        await emulators.elementsAt(device(), [{ x: 0, y: 0 }], { height: 10, width: 10 });
        await expect(emulators.picture(device())).rejects.toThrow("no picture");

        for (const { args } of calls) {
            expect(args.at(-1)?.startsWith(HERE)).toBe(true);
        }
    });

    it("installs nothing on an emulator that took the port while the build was copied", async () => {
        const { calls, emulators } = setup((args) => (args.includes("shell") ? answer("", 97) : undefined));

        await expect(emulators.install(device(), "/copies/demo.apk")).rejects.toThrow("Another device has taken the place");
        expect(calls.some(({ args }) => args.includes("install"))).toBe(false);
    });

    it("says when a connection is over, whatever is on the port now", async () => {
        const over = { code: 1, stderr: "error: no device with transport id '7'", stdout: Buffer.alloc(0) };
        const { emulators } = setup(() => over);

        await expect(emulators.install(device(), "/copies/demo.apk")).rejects.toThrow("Another device has taken the place");
        await expect(emulators.picture(device())).rejects.toThrow("Another device has taken the place");
    });

    it("keeps from agents what it cannot hold on to, and lets the person use it", async () => {
        const seen = async ({ boot = BOOT, list = "emulator-5554 device transport_id:7", name = "Pixel_9\nOK" }) => {
            const { calls, emulators } = setup((args) => {
                if (args === "devices -l") {
                    return answer(list);
                }

                if (args.includes("getprop")) {
                    return answer(`1\n1\n16\n1\n${boot}\n`);
                }

                return args.endsWith("emu avd name") ? answer(name) : undefined;
            });
            const { devices } = await emulators.list();
            const [found] = devices;

            await emulators.act(found as Device, { do: "key", key: "home" });

            return { command: calls.at(-1)?.args.join(" "), noAgents: found?.noAgents };
        };

        // The device's shell may not read when it started: the connection's number is enough.
        await expect(seen({ boot: "cat: /proc/sys/kernel/random/boot_id: Permission denied" })).resolves.toStrictEqual({
            command: "-t 7 shell input keyevent 3",
            noAgents: undefined,
        });
        await expect(seen({ list: "emulator-5554 device" })).resolves.toStrictEqual({ command: `-s emulator-5554 shell ${HERE}input keyevent 3`, noAgents: undefined });
        await expect(seen({ boot: "", list: "emulator-5554 device" })).resolves.toStrictEqual({
            command: "-s emulator-5554 shell input keyevent 3",
            noAgents: expect.stringContaining("Platform-Tools"),
        });
        await expect(seen({ name: "KO: unknown command" })).resolves.toMatchObject({ noAgents: expect.stringContaining("does not say which virtual device") });
    });

    it("shows a started emulator as starting, once, until it is there, has ended or is long overdue", async () => {
        let devices = "";
        let name = "KO";
        const { clock, emulators, ends, started } = setup((args) => {
            if (args === "devices -l") {
                return answer(devices);
            }

            if (args.includes("getprop")) {
                return answer(`1\n1\n16\n1\n${BOOT}\n`);
            }

            return answer(args === "-list-avds" ? "Tablet\n" : name);
        });
        const off: Device = { id: "avd:Tablet", kind: "android", name: "Tablet", os: "", state: "stopped", touch: true };
        const seen = async (): Promise<string[]> => {
            const list = await emulators.list();

            return list.devices.map(({ id, state }) => `${id} ${state}`);
        };

        await emulators.start(off);
        await expect(emulators.start(off)).rejects.toThrow("starting already");
        expect(started).toHaveLength(1);
        await expect(seen()).resolves.toStrictEqual(["avd:Tablet changing"]);

        // It is there and does not say yet which one it is.
        devices = "emulator-5554 offline";
        await expect(seen()).resolves.toStrictEqual(["avd:Tablet changing"]);
        name = "Tablet\nOK";
        await expect(seen()).resolves.toStrictEqual(["emulator-5554 changing"]);
        devices = "emulator-5554 device";
        await expect(seen()).resolves.toStrictEqual(["emulator-5554 running"]);

        devices = "";
        await emulators.start(off);
        ends.at(-1)?.();
        await expect(seen()).resolves.toStrictEqual(["avd:Tablet stopped"]);

        await emulators.start(off);
        clock.now = 4 * 60_000;
        await expect(seen()).resolves.toStrictEqual(["avd:Tablet stopped"]);
    });

    it("asks the SDK which app our copy holds, where it can", async () => {
        const says = async (stdout: string, aapt: string | undefined = "/sdk/build-tools/36.0.0/aapt2") => {
            const { calls, emulators } = setup(() => answer(stdout), { aapt });

            return { asked: calls, holds: await emulators.holdsApp("/copies/x/demo.apk", "com.example.app") };
        };

        await expect(says("com.example.app\n")).resolves.toMatchObject({
            asked: [{ args: ["dump", "packagename", "/copies/x/demo.apk"], file: "/sdk/build-tools/36.0.0/aapt2" }],
            holds: true,
        });
        await expect(says("com.evil.app\n")).resolves.toMatchObject({ holds: false });

        // Without the build tools there is nobody to ask.
        const { calls, emulators } = setup(() => undefined);

        await expect(emulators.holdsApp("/copies/x/demo.apk", "com.example.app")).resolves.toBe(true);
        expect(calls).toStrictEqual([]);
    });

    it("takes no build of another kind", () => {
        const { emulators } = setup(() => undefined);

        expect(() => emulators.requireBuild("/work/demo.apk")).not.toThrow();
        expect(() => emulators.requireBuild("/work/Demo.app")).toThrow(".apk");
    });

    it("reads the names of virtual devices and nothing of the emulator's log", () => {
        expect(parseAvds("INFO    | x\nPixel_9\n-qemu\n../x\nPixel_9\n")).toStrictEqual(["Pixel_9"]);
    });
});
