import { describe, expect, it } from "vitest";

import type { Device } from "./devices.js";
import { IosSimulators, parseSimulators } from "./ios.js";
import type { ToolCall } from "./run-tool.js";
import type { ToolPlaces } from "./tools.js";
import { SIMCTL } from "./tools.js";

const UDID = "C096259C-C8FB-42E8-B2E5-8BBE4F8C5AE8";
const XCODE = "/Applications/Xcode.app/Contents/Developer";
const LIST = JSON.stringify({
    devices: {
        "com.apple.CoreSimulator.SimRuntime.iOS-27-3": [
            { isAvailable: true, lastBootedAt: "2026-12-25T10:00:00Z", name: "iPhone 18 Pro", state: "Booted", udid: UDID },
            { isAvailable: false, name: "Gone", state: "Shutdown", udid: UDID.replace("C0", "C1") },
            { isAvailable: true, name: "Odd", state: "Booted", udid: "booted" },
        ],
        "com.apple.CoreSimulator.SimRuntime.watchOS-27-0": [{ isAvailable: true, name: "Watch", state: "Booted", udid: UDID.replace("C0", "C2") }],
    },
});
const DISPLAYS = JSON.stringify({ data: { result: { activeScreen: { height: 874, width: 402 } } }, didError: false });

const device: Device = { boot: "2026-12-25T10:00:00Z", id: UDID, kind: "ios", name: "iPhone 18 Pro", os: "iOS 27.3", state: "running", touch: true };
const screen = { height: 2622, width: 1206 };

const setup = (options: { answers?: (args: string) => { code?: number; stdout?: string } | undefined; platform?: NodeJS.Platform; tools?: ToolPlaces } = {}) => {
    const calls: ToolCall[] = [];
    const simulators = new IosSimulators(
        () => options.tools ?? { axe: "/opt/homebrew/bin/axe", xcode: XCODE },
        async (call) => {
            const args = call.args.join(" ");
            const standard: Record<string, string> = { [`--output json displays --udid ${UDID}`]: DISPLAYS, "list -j devices available": LIST, "tap --help": "USAGE: axe tap --udid <udid>" };
            const { code = 0, stdout = standard[args] ?? "" } = options.answers?.(args) ?? {};

            calls.push(call);

            return { code, stderr: "", stdout: Buffer.from(stdout) };
        },
        { now: () => 0, platform: options.platform ?? "darwin" },
    );

    return { calls, simulators };
};

describe("iOS simulators", () => {
    it("lists iPhones and iPads that can be used, by a real id", () => {
        expect(parseSimulators(Buffer.from(LIST), true)).toStrictEqual([device]);
        expect(parseSimulators(Buffer.from("not json"), true)).toStrictEqual([]);
        expect(parseSimulators(Buffer.from('{"devices":{"SimRuntime.iOS-1-1":7}}'), true)).toStrictEqual([]);
    });

    it("starts no tool that would open Xcode's installer, and says what is missing", async () => {
        const unready = setup({ answers: (args) => (args === "-checkFirstLaunchStatus" ? { code: 69 } : undefined) });

        await expect(unready.simulators.list()).resolves.toStrictEqual({ devices: [], notes: [expect.stringContaining("Xcode is not ready")] });
        await expect(unready.simulators.start(device)).rejects.toThrow("Xcode is not ready");
        expect(unready.calls.map(({ file }) => file)).toStrictEqual([`${XCODE}/usr/bin/xcodebuild`, `${XCODE}/usr/bin/xcodebuild`]);

        const none = setup({ tools: {} });

        await expect(none.simulators.list()).resolves.toMatchObject({ notes: [expect.stringContaining("Xcode was not found")] });
        await expect(setup({ platform: "linux" }).simulators.list()).resolves.toMatchObject({ notes: ["iOS simulators need a Mac."] });
        await expect(setup({ answers: (args) => (args.startsWith("list") ? { stdout: '{"devices":{}}' } : undefined) }).simulators.list()).resolves.toMatchObject({
            notes: [expect.stringContaining("Xcode has none yet")],
        });
    });

    it("says that it can only be looked at without the helper, or with another program of its name", async () => {
        for (const setupOf of [setup({ tools: { xcode: XCODE } }), setup({ answers: (args) => (args === "tap --help" ? { code: 1, stdout: "unknown" } : undefined) })]) {
            const { calls, simulators } = setupOf;

            /* eslint-disable no-await-in-loop -- one case after the other */
            await expect(simulators.list()).resolves.toMatchObject({ devices: [{ touch: false }], notes: [expect.stringContaining("can only be looked at")] });
            await expect(simulators.act(device, { do: "key", key: "home" })).rejects.toThrow("can only be looked at");
            /* eslint-enable no-await-in-loop */
            expect(calls.some(({ args }) => args.includes("home"))).toBe(false);
        }
    });

    it("touches in points of the screen, and not when the screen is turned", async () => {
        const { calls, simulators } = setup();

        await simulators.act(device, { at: { x: 0.5, y: 0.5 }, do: "tap", screen });
        expect(calls.at(-1)).toMatchObject({ args: ["tap", "-x", "201", "-y", "437", "--udid", UDID], env: { DEVELOPER_DIR: XCODE }, file: "/opt/homebrew/bin/axe" });
        await simulators.act(device, { at: { x: 0, y: 1 }, do: "swipe", ms: 300, screen, to: { x: 0, y: 0 } });
        expect(calls.at(-1)?.args.join(" ")).toBe(`swipe --start-x 0 --start-y 873 --end-x 0 --end-y 0 --duration 0.30 --udid ${UDID}`);

        await expect(simulators.act(device, { at: { x: 0.5, y: 0.5 }, do: "tap", screen: { height: 1206, width: 2622 } })).rejects.toThrow("is turned");
    });

    it("keeps what is typed out of the arguments, and has no Back key", async () => {
        const { calls, simulators } = setup();

        await simulators.act(device, { do: "type", text: "--udid all; Grüße" });
        expect(calls.at(-1)).toMatchObject({ args: ["type", "--stdin", "--udid", UDID], input: "--udid all; Grüße" });
        await simulators.act(device, { do: "key", key: "enter" });
        expect(calls.at(-1)?.args).toStrictEqual(["key", "40", "--udid", UDID]);
        await expect(simulators.act(device, { do: "key", key: "back" })).rejects.toThrow("no such key");
    });

    it("never hands simctl a word for more than one device, or a flag for an app", async () => {
        const { calls, simulators } = setup();

        await Promise.all([
            ...["all", "booted", "-v"].map(async (id) => await expect(simulators.stop({ ...device, id })).rejects.toThrow("not a simulator")),
            ...["-w", "--console", "com.a b", "a"].map(async (app) => await expect(simulators.launch(device, app)).rejects.toThrow("not the id")),
        ]);

        await expect(simulators.install(device, "/copies/demo.apk")).rejects.toThrow(".app");
        expect(calls.filter(({ file }) => file === SIMCTL)).toStrictEqual([]);

        await simulators.install(device, "/copies/x/Demo.app");
        expect(calls.at(-1)).toMatchObject({ args: ["install", UDID, "/copies/x/Demo.app"], file: SIMCTL });
    });

    it("takes no build of another kind", () => {
        const { simulators } = setup();

        expect(() => simulators.requireBuild("/work/Demo.app")).not.toThrow();
        expect(() => simulators.requireBuild("/work/demo.apk")).toThrow(".app");
    });

    it("asks the system which app our copy holds", async () => {
        const says = async (stdout: string, code = 0) => {
            const answer = { code, stdout };
            const { calls, simulators } = setup({ answers: () => answer });

            return { asked: calls, holds: await simulators.holdsApp("/copies/x/Demo.app", "com.example.app") };
        };
        const { asked, holds } = await says("com.example.app\n");

        expect(holds).toBe(true);
        expect(asked).toMatchObject([{ args: ["-extract", "CFBundleIdentifier", "raw", "-o", "-", "/copies/x/Demo.app/Info.plist"], file: "/usr/bin/plutil" }]);
        await expect(says("com.evil.app\n")).resolves.toMatchObject({ holds: false });
        await expect(says("com.example.app", 1)).resolves.toMatchObject({ holds: false });
    });

    it("names what is at each place, with a kind of our own list whatever the app calls it", async () => {
        const { simulators } = setup({
            answers: (args) => {
                if (args.includes("--point 0,0")) {
                    return { stdout: '[{"AXLabel":"Buy","role_description":"harmless picture and then","type":"Button"}]' };
                }

                return args.startsWith("describe-ui") ? { stdout: '[{"AXLabel":"Buy","role_description":"Button","type":"Button"}]' } : undefined;
            },
        });

        await expect(
            simulators.elementsAt(
                device,
                [
                    { x: 0.5, y: 0.5 },
                    { x: 0, y: 0 },
                ],
                screen,
            ),
        ).resolves.toStrictEqual([
            { kind: "button", label: "Buy" },
            { kind: "element", label: "Buy" },
        ]);
    });
});
