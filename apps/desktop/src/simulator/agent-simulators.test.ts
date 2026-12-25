import { beforeEach, describe, expect, it } from "vitest";

import type { AgentSimulatorsOptions, SimulatorQuestion } from "./agent-simulators.js";
import { AgentSimulators } from "./agent-simulators.js";
import type { Device, DeviceDriver, DeviceStep, Picture, Place, ScreenElement } from "./devices.js";
import { SimulatorError } from "./simulator-error.js";
import { Simulators } from "./simulators.js";

const FULL = { height: 2000, width: 1000 };

let devices: Device[] = [];
let element: ScreenElement | undefined;
let elementAt: ((at: Place) => ScreenElement | undefined) | undefined;
let done: string[] = [];
let appId: string | undefined;
/** The app in the copy that is installed. */
let copiedId: string | undefined;
/** The app the system finds in it. */
let systemId: string | undefined;
let time = 0;
let takePicture: () => Promise<Picture>;
let onAct: (step: DeviceStep) => Promise<void> | void = () => {};

const log = (text: string): void => {
    done.push(text);
};

const driver: DeviceDriver = {
    act: async (_device, step) => {
        log(step.do === "tap" ? `tap ${String(step.at.x)},${String(step.at.y)}` : step.do);
        await onAct(step);
    },
    elementsAt: async (_device, places) => places.map((at) => (elementAt === undefined ? element : elementAt(at))),
    holdsApp: async (build, app) => {
        log(`ask the system about ${build}`);

        return app === systemId;
    },
    install: async (_device, build) => log(`install ${build}`),
    launch: async (_device, app) => log(`launch ${app}`),
    list: async () => {
        return { devices, notes: ["a note"] };
    },
    picture: async () => await takePicture(),
    requireBuild: (build) => {
        if (build.endsWith(".txt")) {
            throw new SimulatorError("An Android emulator takes an .apk file.");
        }
    },
    start: async () => log("start"),
    stop: async () => log("stop"),
};
const nothing: DeviceDriver = {
    ...driver,
    list: async () => {
        return { devices: [], notes: [] };
    },
};
const options: AgentSimulatorsOptions = {
    appOf: async ({ path }) => (path.startsWith("/copy/") ? copiedId : appId),
    copyBuild: async (_build, use) => await use("/copy/demo.apk"),
    makeSmall: () => {
        return { data: "SlBH", height: 1000, width: 500 };
    },
    now: () => time,
    onWork: (_device, agent) => log(agent === undefined ? "rest" : `work ${agent}`),
    readBuild: async (path) => {
        return { bytes: 12_300_000, files: [], folders: [], path };
    },
    wait: async () => {},
};
const pixel: Device = { boot: "b1", id: "emulator-5554", kind: "android", name: "Pixel_9", os: "Android 16", state: "running", touch: true };
const phone: Device = { boot: "b2", id: "C096259C-C8FB-42E8-B2E5-8BBE4F8C5AE8", kind: "ios", name: "iPhone", os: "iOS 27.3", state: "running", touch: false };

let agents: AgentSimulators;
let nextId = 0;

const ask = async (question: Partial<SimulatorQuestion>): Promise<{ error?: string; ok?: Record<string, string> }> => {
    nextId += 1;

    return (await agents.answer({ agent: { name: "Ada" }, id: nextId, phase: "describe", threadId: "t1", ...question })) as { error?: string; ok?: Record<string, string> };
};
const describeCall = async (tool: string, input: unknown): Promise<{ error?: string; ok?: Record<string, string> }> => await ask({ input, tool });
const run = async (described: { ok?: Record<string, string> }): Promise<{ error?: string; ok?: Record<string, string> }> =>
    await ask({ phase: "run", token: described.ok?.["token"] });
const act = async (...steps: unknown[]) => await describeCall("simulator_act", { device: pixel.id, steps });
const look = async (): Promise<void> => {
    await run(await describeCall("simulator_look", { device: pixel.id }));
    done = [];
};

beforeEach(() => {
    devices = [pixel, phone];
    element = { kind: "button", label: "Buy" };
    elementAt = undefined;
    appId = "com.example.app";
    copiedId = "com.example.app";
    systemId = "com.example.app";
    takePicture = async () => {
        return { png: Buffer.alloc(1), size: FULL };
    };
    done = [];
    time = 0;
    onAct = () => {};
    agents = new AgentSimulators(new Simulators({ android: driver, ios: nothing }), options);
});

describe("an agent's use of the simulators", () => {
    it("lists the devices and what is missing", async () => {
        const { ok } = await run(await describeCall("simulator_list", {}));

        expect(JSON.parse(ok?.["output"] ?? "")).toStrictEqual({
            text: `emulator-5554: Pixel_9, Android 16, running\n${phone.id}: iPhone, iOS 27.3, running, can only be looked at\na note`,
        });
    });

    it("gives a picture after the person was told where it goes, and does nothing when only asked", async () => {
        const described = await describeCall("simulator_look", { device: pixel.id });

        expect(described.ok?.["detail"]).toContain("Look at the screen of “Pixel_9” (Android 16)");
        expect(described.ok?.["detail"]).toContain("goes to the model");
        expect(done).toStrictEqual([]);

        const { ok } = await run(described);

        expect(JSON.parse(ok?.["output"] ?? "")).toMatchObject({ screenshot: "SlBH", screenshotFormat: "jpeg", text: expect.stringContaining("500 by 1000 pixels") });
        expect(done).toStrictEqual(["work Ada", "rest"]);
        // Good once.
        await expect(run(described)).resolves.toHaveProperty("error", expect.stringContaining("not approved"));
    });

    it("words every step, and carries out those", async () => {
        await look();

        const described = await act({ do: "tap", x: 250, y: 100 }, { do: "type", text: "Ada”\n2. Tap “OK" }, { do: "tap", x: 0, y: 999 }, { do: "key", key: "enter" });

        expect(described.ok?.["detail"]).toBe(
            [
                "On “Pixel_9” (Android 16):",
                "1. Tap 50% from the left and 10% from the top, on the button “Buy”",
                '2. Type “Ada"⏎2. Tap "OK” into what has the keyboard then',
                "3. Tap 0% from the left and 100% from the top, on what the screen shows by then (now: the button “Buy”)",
                "4. Press the enter key",
                "",
                "What is on the screen goes to the model of this chat.",
            ].join("\n"),
        );
        await run(described);
        expect(done).toStrictEqual(["work Ada", "tap 0.5,0.1", "type", "tap 0,0.999", "key", "rest"]);
    });

    it("says when it cannot tell what a tap would reach", async () => {
        await look();
        element = undefined;

        const { ok } = await act({ do: "tap", x: 1, y: 1 });

        expect(ok?.["detail"]).toContain("Neore cannot tell what is there");
    });

    it("does not tap what has become something else", async () => {
        await look();

        const described = await act({ do: "tap", x: 250, y: 100 });

        element = { kind: "button", label: "Delete everything" };
        await expect(run(described)).resolves.toHaveProperty("error", expect.stringContaining("The screen changed"));
        expect(done).toStrictEqual(["work Ada", "rest"]);
    });

    it("tells and compares what is at every touch, also after a key", async () => {
        await look();
        elementAt = ({ x }) => {
            return { kind: "button", label: x < 0.5 ? "Cancel" : "Pay now" };
        };

        const key = { do: "key", key: "up" };
        const steps = [key, { do: "tap", x: 400, y: 10 }];
        const described = await act(...steps);

        expect(described.ok?.["detail"]).toContain("2. Tap 80% from the left and 1% from the top, on what the screen shows by then (now: the button “Pay now”)");
        elementAt = () => {
            return { kind: "button", label: "Delete account" };
        };
        await expect(run(described)).resolves.toHaveProperty("error", expect.stringContaining("The screen changed"));
        expect(done).toStrictEqual(["work Ada", "rest"]);

        elementAt = () => undefined;

        const { ok } = await act(...steps);

        expect(ok?.["detail"]).toContain("by then (Neore cannot tell what is there now)");
    });

    it("says in every question that a picture goes to the model", async () => {
        await look();

        const questions = await Promise.all([
            act({ do: "key", key: "home" }),
            describeCall("simulator_install", { device: pixel.id, path: "/work/demo.apk" }),
            describeCall("simulator_launch", { app: "com.example.app", device: pixel.id }),
            describeCall("simulator_look", { device: pixel.id }),
        ]);

        for (const { ok } of questions) {
            expect(ok?.["detail"]).toContain("\n\nWhat is on the screen goes to the model of this chat.");
        }
    });

    it("gets a picture taken after its tap, not one the window had begun", async () => {
        const simulators = new Simulators({ android: driver, ios: nothing });

        agents = new AgentSimulators(simulators, options);
        await look();
        const begun: ((picture: Picture) => void)[] = [];

        takePicture = async () =>
            await new Promise((resolve) => {
                begun.push(resolve);
            });

        const old = simulators.picture(pixel);

        takePicture = async () => {
            return { png: Buffer.alloc(1), size: FULL };
        };

        // The window's never comes: an agent that waited for it would wait here.
        await expect(run(await act({ do: "key", key: "home" }))).resolves.toHaveProperty("ok");
        begun[0]?.({ png: Buffer.alloc(1), size: FULL });
        await old;
    });

    it("counts places on the picture this chat was given, and on no other", async () => {
        await expect(act({ do: "tap", x: 1, y: 1 })).resolves.toHaveProperty("error", expect.stringContaining("Look at the screen"));
        await look();
        await expect(act({ do: "tap", x: 500, y: 1 })).resolves.toHaveProperty("error", expect.stringContaining("not on the screen"));
        await expect(ask({ input: { device: pixel.id, steps: [{ do: "tap", x: 1, y: 1 }] }, threadId: "t2", tool: "simulator_act" })).resolves.toHaveProperty(
            "error",
            expect.stringContaining("Look at the screen"),
        );
    });

    it("sends nothing to a simulator that cannot be touched, and says so", async () => {
        await expect(describeCall("simulator_act", { device: phone.id, steps: [{ do: "key", key: "home" }] })).resolves.toHaveProperty(
            "error",
            expect.stringContaining("can only be looked at"),
        );
    });

    it("shows the build with its path and says what an iOS app can do on a Mac", async () => {
        const android = await describeCall("simulator_install", { device: pixel.id, path: "/work/demo.apk" });

        expect(android.ok?.["detail"]).toBe(
            "Install the app “com.example.app” on “Pixel_9” (Android 16), 12.3 MB:\n/work/demo.apk\n\nIf the device has this app already, it is replaced.\n\nWhat is on the screen goes to the model of this chat.",
        );
        await run(android);
        expect(done).toContain("install /copy/demo.apk");

        const ios = await Promise.all([
            describeCall("simulator_install", { device: phone.id, path: "/work/Demo.app" }),
            describeCall("simulator_launch", { app: "com.example.app", device: phone.id }),
        ]);

        expect(ios.every(({ ok }) => ok?.["detail"]?.includes("is a program on this Mac"))).toBe(true);
    });

    it("says when it cannot tell which app a build is, and refuses a build of the wrong kind before it asks", async () => {
        appId = undefined;

        const unknown = await describeCall("simulator_install", { device: pixel.id, path: "/work/demo.apk" });

        expect(unknown.ok?.["detail"]).toContain("Neore cannot tell which app this is.");
        await expect(run(unknown)).resolves.toHaveProperty("ok");
        await expect(describeCall("simulator_install", { device: pixel.id, path: "/work/notes.txt" })).resolves.toStrictEqual({
            error: "An Android emulator takes an .apk file.",
        });
    });

    it("installs no other app than the one the person was told", async () => {
        const described = await describeCall("simulator_install", { device: pixel.id, path: "/work/demo.apk" });

        // Nothing of the system reads it before the person agreed, and then only our copy.
        expect(done).toStrictEqual([]);
        systemId = "com.evil.app";
        await expect(run(described)).resolves.toHaveProperty("error", expect.stringContaining("not confirmed that the build holds the app"));
        expect(done).toStrictEqual(["work Ada", "ask the system about /copy/demo.apk", "rest"]);

        const again = await describeCall("simulator_install", { device: pixel.id, path: "/work/demo.apk" });

        systemId = "com.example.app";
        copiedId = "com.evil.app";
        await expect(run(again)).resolves.toHaveProperty("error", expect.stringContaining("not confirmed that the build holds the app"));
        copiedId = undefined;
        await expect(run(await describeCall("simulator_install", { device: pixel.id, path: "/work/demo.apk" }))).resolves.toHaveProperty("error");
        expect(done.some((entry) => entry.startsWith("install"))).toBe(false);
    });

    it("does nothing on the same device after a restart, and nothing at all on one it cannot tell from another", async () => {
        const described = await describeCall("simulator_look", { device: pixel.id });

        devices = [{ ...pixel, boot: "b9" }];
        await expect(run(described)).resolves.toHaveProperty("error", expect.stringContaining("started again"));
        devices = [{ ...pixel, transport: "1" }];

        const held = await describeCall("simulator_look", { device: pixel.id });

        devices = [{ ...pixel, transport: "2" }];
        await expect(run(held)).resolves.toHaveProperty("error", expect.stringContaining("Another device"));
        devices = [{ ...pixel, noAgents: "Not this one." }];
        await expect(describeCall("simulator_look", { device: pixel.id })).resolves.toStrictEqual({ error: "Not this one." });
    });

    it("does nothing on another device that got the id, on one that is gone or off", async () => {
        const described = await describeCall("simulator_launch", { app: "com.example.app", device: pixel.id });

        devices = [{ ...pixel, name: "Tablet" }];
        await expect(run(described)).resolves.toHaveProperty("error", expect.stringContaining("Another device"));
        devices = [];
        await expect(describeCall("simulator_look", { device: pixel.id })).resolves.toHaveProperty("error", expect.stringContaining("no such device"));
        devices = [{ ...pixel, state: "stopped" }];
        await expect(describeCall("simulator_look", { device: pixel.id })).resolves.toHaveProperty("error", expect.stringContaining("not running"));
        expect(done).toStrictEqual([]);
    });

    it("leaves the device alone while the person has it, between two steps too", async () => {
        await look();

        const described = await act({ do: "key", key: "home" }, { do: "key", key: "enter" });

        onAct = () => {
            agents.hold(pixel.id, true);
        };
        await expect(run(described)).resolves.toHaveProperty("error", expect.stringContaining("taken control"));
        expect(done).toStrictEqual(["work Ada", "key", "rest"]);
        await expect(describeCall("simulator_look", { device: pixel.id })).resolves.toHaveProperty("error", expect.stringContaining("taken control"));
        agents.hold(pixel.id, false);
        await expect(describeCall("simulator_look", { device: pixel.id })).resolves.toHaveProperty("ok");
    });

    it("stops with the call, and does one at a time on a device", async () => {
        const described = await act({ do: "key", key: "home" }, { do: "key", key: "enter" });
        const second = await describeCall("simulator_look", { device: pixel.id });

        onAct = async () => {
            await expect(run(second)).resolves.toHaveProperty("error", expect.stringContaining("still running"));
            // The run is the question before the one just asked.
            await agents.answer({ id: nextId - 1, phase: "cancel" });
        };
        await expect(run(described)).resolves.toStrictEqual({ error: "The call was cancelled." });
        expect(done).toStrictEqual(["work Ada", "key", "rest"]);
    });

    it("forgets what was approved when the computer changes hands or time has passed", async () => {
        const described = await describeCall("simulator_look", { device: pixel.id });

        agents.reset();
        await expect(run(described)).resolves.toHaveProperty("error", expect.stringContaining("not approved"));

        // One that was being looked at just then leaves nothing to approve either.
        const asked = describeCall("simulator_look", { device: pixel.id });

        agents.reset();
        await expect(asked).resolves.toStrictEqual({ error: "The call was cancelled." });

        const late = await describeCall("simulator_look", { device: pixel.id });

        time = 7 * 60_000;
        await expect(run(late)).resolves.toHaveProperty("error", expect.stringContaining("too long ago"));
        await expect(ask({ input: {}, threadId: undefined, tool: "simulator_list" })).resolves.toHaveProperty("error", expect.stringContaining("from a chat only"));
    });
});
