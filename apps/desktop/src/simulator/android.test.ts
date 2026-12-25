import { describe, expect, it } from "vitest";

import { AndroidEmulators, commandsOf, elementInTree, parseAdbDevices, parseAvds, typeCommands } from "./android.js";
import type { Device } from "./devices.js";
import type { RunTool, ToolCall } from "./run-tool.js";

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

const setup = (answers: (args: string) => ReturnType<typeof answer> | undefined) => {
    const calls: ToolCall[] = [];
    const run: RunTool = async (call) => {
        calls.push(call);

        return answers(call.args.join(" ")) ?? answer();
    };
    const started: string[][] = [];
    const emulators = new AndroidEmulators(
        () => {
            return { adb: "/sdk/platform-tools/adb", emulator: "/sdk/emulator/emulator" };
        },
        run,
        async ({ args }) => {
            started.push(args);
        },
    );

    return { calls, emulators, started };
};

const device = (id = "emulator-5554"): Device => {
    return { id, kind: "android", name: "Pixel_9", os: "Android 16", state: "running", touch: true };
};

describe("android emulators", () => {
    it("never lists a phone, on a cable, on the network or one that says it is an emulator", async () => {
        expect(
            parseAdbDevices(
                "List of devices attached\nR5CT900ABCD device usb:1 model:SM_S911B\n192.168.1.20:5555 device\nemulator-5554 device product:sdk\nemulator-5556 offline\nemulator-5558;id device\n",
            ),
        ).toStrictEqual([
            { isOnline: true, serial: "emulator-5554" },
            { isOnline: false, serial: "emulator-5556" },
        ]);

        // A phone may choose its serial number; it does not run on the emulator's kernel.
        const { emulators } = setup((args) => {
            if (args === "devices -l") {
                return answer("emulator-5554 device\nemulator-5556 device\n");
            }

            if (args.startsWith("-s emulator-5554 shell getprop")) {
                return answer("1\r\n1\r\n16\r\n1\r\n");
            }

            if (args === "-s emulator-5554 emu avd name") {
                return answer("Pixel_9\r\nOK\r\n");
            }

            return answer(args === "-list-avds" ? "INFO    | Storing crashdata in: /tmp/x\nPixel_9\nTablet\n" : "\n\n14\n1\n");
        });

        await expect(emulators.list()).resolves.toStrictEqual({
            devices: [
                { id: "emulator-5554", kind: "android", name: "Pixel_9", os: "Android 16", state: "running", touch: true },
                { id: "avd:Tablet", kind: "android", name: "Tablet", os: "", state: "stopped", touch: true },
            ],
            notes: [],
        });
    });

    it("says what is missing", async () => {
        const none = new AndroidEmulators(() => {
            return {};
        }, async () => answer(), async () => {});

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
        expect(calls.at(-1)?.args).toStrictEqual(["-s", "emulator-5554", "install", "-r", "/copies/a b/demo.apk"]);
        await expect(emulators.launch(device(), "com.a;reboot")).rejects.toThrow("not the name");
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

    it("reads the names of virtual devices and nothing of the emulator's log", () => {
        expect(parseAvds("INFO    | x\nPixel_9\n-qemu\n../x\nPixel_9\n")).toStrictEqual(["Pixel_9"]);
    });
});
