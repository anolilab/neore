/**
 * iOS simulators, through Apple's `simctl`. It lists, starts, stops, pictures, installs and launches, and has no command for a touch; nor
 * has any other tool that comes with Xcode and can be used without the person's administrator password (`docs/agents/desktop-simulators.md`).
 * So a simulator is to look at, unless the person has AXe, a helper of their own.
 */
import { IOS_BUNDLE } from "./app-id.js";
import type { Device, DeviceDriver, DeviceKey, DeviceList, DeviceStep, Picture, Place, ScreenElement, ScreenSize } from "./devices.js";
import { countOn } from "./devices.js";
import { MAX_PICTURE_BYTES, readPicture } from "./picture.js";
import type { RunTool, ToolAnswer, ToolCall } from "./run-tool.js";
import { must } from "./run-tool.js";
import { SimulatorError } from "./simulator-error.js";
import type { ToolPlaces } from "./tools.js";
import { SIMCTL } from "./tools.js";

const UDID = /^[\dA-F]{8}(?:-[\dA-F]{4}){3}-[\dA-F]{12}$/u;
const BOOTED_AT = /^[\d:.TZ+-]{10,40}$/u;
const RUNTIME = /SimRuntime\.iOS-(\d{1,3})-(\d{1,3})/u;

/** Part of macOS. */
const PLUTIL = "/usr/bin/plutil";

const START_MS = 120_000;
const INSTALL_MS = 140_000;
/** How long Xcode's word that it is ready is taken. */
const READY_MS = 5 * 60_000;
const CHECK_MS = 30_000;
/** The person waits for the answer to come up as a question, at most half a minute in all. */
const READY_CHECK_MS = 12_000;

export const NO_TOUCH =
    "This simulator can only be looked at: Apple's tools cannot send touches or keys to it. With the free helper AXe installed (from Homebrew), Neore can.";

/** USB HID usage codes, which is how AXe names keys. */
const KEY_CODES: Readonly<Partial<Record<DeviceKey, number>>> = { backspace: 42, down: 81, enter: 40, escape: 41, left: 80, right: 79, tab: 43, up: 82 };
/** The kinds of things a screen reader names, as it does. An app can call its own anything, and that would stand outside the quotes. */
const KINDS: ReadonlySet<string> = new Set(["button", "cell", "heading", "image", "link", "search field", "secure text field", "slider", "switch", "tab", "text", "text field"]);
const BUTTONS: Readonly<Partial<Record<DeviceKey, string>>> = { home: "home", lock: "lock" };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const parseJson = (output: Buffer): unknown => {
    try {
        return JSON.parse(output.toString("utf8"));
    } catch {
        return undefined;
    }
};

const STATES: Readonly<Record<string, Device["state"]>> = { Booted: "running", Shutdown: "stopped" };

/** The iPhones and iPads of `simctl list -j devices available`; watches and televisions are left out. */
export const parseSimulators = (output: Buffer, touch: boolean): Device[] => {
    const list = parseJson(output);
    const byRuntime = isRecord(list) && isRecord(list["devices"]) ? list["devices"] : {};

    return Object.entries(byRuntime).flatMap(([runtime, devices]) => {
        const version = RUNTIME.exec(runtime);

        if (version === null || !Array.isArray(devices)) {
            return [];
        }

        return devices.flatMap((device: unknown): Device[] => {
            if (!isRecord(device) || typeof device["udid"] !== "string" || !UDID.test(device["udid"]) || device["isAvailable"] === false) {
                return [];
            }

            const { lastBootedAt } = device;

            return [
                {
                    // Unlike a port, this id is one simulator's for good: without the time it still names no other.
                    boot: typeof lastBootedAt === "string" && BOOTED_AT.test(lastBootedAt) ? lastBootedAt : device["udid"],
                    id: device["udid"],
                    kind: "ios",
                    name: typeof device["name"] === "string" ? device["name"].slice(0, 100) : "Simulator",
                    os: `iOS ${String(version[1])}.${String(version[2])}`,
                    state: STATES[String(device["state"])] ?? "changing",
                    touch,
                },
            ];
        });
    });
};

const textIn = (record: Record<string, unknown>, ...names: string[]): string => {
    for (const name of names) {
        const value = record[name];

        if (typeof value === "string" && value.trim() !== "") {
            return value;
        }
    }

    return "";
};

export class IosSimulators implements DeviceDriver {
    private canTouch: { axe: string; is: boolean } | undefined;

    private readyUntil = 0;

    public constructor(
        private readonly tools: () => ToolPlaces,
        private readonly run: RunTool,
        private readonly options: { now: () => number; platform: NodeJS.Platform },
    ) {}

    public async list(): Promise<DeviceList> {
        if (this.options.platform !== "darwin") {
            return { devices: [], notes: ["iOS simulators need a Mac."] };
        }

        const problem = await this.problem();

        if (problem !== undefined) {
            return { devices: [], notes: [`iOS simulators: ${problem}`] };
        }

        const [answer, touch] = await Promise.all([this.simctl(["list", "-j", "devices", "available"], { timeoutMs: READY_CHECK_MS }), this.hasHelper()]);

        if (answer.code !== 0) {
            throw new SimulatorError("Xcode gave no list of the simulators.");
        }

        const devices = parseSimulators(answer.stdout, touch);

        if (devices.length === 0) {
            return { devices, notes: ["iOS simulators: Xcode has none yet. Add iOS in Xcode's settings, under Components."] };
        }

        return { devices, notes: touch ? [] : [`iOS simulators: ${NO_TOUCH.replace("This simulator", "They")}`] };
    }

    public async start({ id }: Device): Promise<void> {
        must(await this.simctl(["boot", udid(id)], { timeoutMs: START_MS }), "The simulator could not be started.");
    }

    public async stop({ id }: Device): Promise<void> {
        must(await this.simctl(["shutdown", udid(id)], { timeoutMs: START_MS }), "The simulator could not be stopped.");
    }

    public async picture({ id }: Device, signal?: AbortSignal): Promise<Picture> {
        const { stdout } = await this.simctl(["io", udid(id), "screenshot", "--type=png", "-"], { maxBytes: MAX_PICTURE_BYTES, signal });

        return readPicture(stdout);
    }

    public async act({ id }: Device, step: DeviceStep, signal?: AbortSignal): Promise<void> {
        const failed = "The simulator did not take the input.";

        if (step.do === "type") {
            // Over its standard input: what is typed may be a password, and arguments are for every program here to read.
            must(await this.axe(["type", "--stdin", "--udid", udid(id)], { input: step.text, signal, timeoutMs: CHECK_MS }), failed);

            return;
        }

        if (step.do === "key") {
            const button = BUTTONS[step.key];
            const code = KEY_CODES[step.key];

            if (button === undefined && code === undefined) {
                throw new SimulatorError("An iOS simulator has no such key.");
            }

            must(await this.axe([...button === undefined ? ["key", String(code)] : ["button", button], "--udid", udid(id)], { signal }), failed);

            return;
        }

        const points = await this.points(id, step.screen, signal);
        const [x, y] = at(step.at, points);

        if (step.do === "tap") {
            must(await this.axe(["tap", "-x", x, "-y", y, "--udid", udid(id)], { signal }), failed);

            return;
        }

        const [toX, toY] = at(step.to, points);

        must(
            await this.axe(
                ["swipe", "--start-x", x, "--start-y", y, "--end-x", toX, "--end-y", toY, "--duration", (step.ms / 1000).toFixed(2), "--udid", udid(id)],
                { signal },
            ),
            failed,
        );
    }

    public async elementsAt({ id }: Device, places: Place[], screen: ScreenSize, signal?: AbortSignal): Promise<(ScreenElement | undefined)[]> {
        const points = await this.points(id, screen, signal);

        const elements: (ScreenElement | undefined)[] = [];

        for (const place of places) {
            // eslint-disable-next-line no-await-in-loop -- AXe takes one command for a device at a time
            elements.push(await this.elementAt(id, at(place, points), signal));
        }

        return elements;
    }

    // eslint-disable-next-line class-methods-use-this -- of the driver, like the rest
    public requireBuild(build: string): void {
        if (!build.endsWith(".app")) {
            throw new SimulatorError("An iOS simulator takes an .app folder built for the simulator.");
        }
    }

    public async holdsApp(build: string, app: string, signal?: AbortSignal): Promise<boolean> {
        const { code, stdout } = await this.run({ args: ["-extract", "CFBundleIdentifier", "raw", "-o", "-", `${build}/Info.plist`], file: PLUTIL, signal });

        return code === 0 && stdout.toString("utf8").trimEnd() === app;
    }

    public async install({ id }: Device, build: string, signal?: AbortSignal): Promise<void> {
        this.requireBuild(build);
        must(
            await this.simctl(["install", udid(id), build], { signal, timeoutMs: INSTALL_MS }),
            "The simulator did not take the build. Was it built for the simulator, and not for a phone?",
        );
    }

    public async launch({ id }: Device, app: string, signal?: AbortSignal): Promise<void> {
        if (!IOS_BUNDLE.test(app)) {
            throw new SimulatorError("That is not the id of an iOS app.");
        }

        must(await this.simctl(["launch", udid(id), app], { signal, timeoutMs: CHECK_MS }), "The app could not be started. Is it installed on this simulator?");
    }

    /**
     * Why the simulators cannot be used now. Xcode is asked whether it still has something to install, a question that changes nothing:
     * `simctl` started before that is done opens the installer and asks for the administrator's password.
     */
    private async problem(): Promise<string | undefined> {
        const { xcode } = this.tools();

        if (xcode === undefined) {
            return "Xcode was not found. They come with it.";
        }

        if (this.readyUntil > this.options.now()) {
            return undefined;
        }

        const { code } = await this.run({
            args: ["-checkFirstLaunchStatus"],
            env: { DEVELOPER_DIR: xcode },
            file: `${xcode}/usr/bin/xcodebuild`,
            timeoutMs: READY_CHECK_MS,
        });

        if (code !== 0) {
            return "Xcode is not ready. Open it once and let it finish what it installs.";
        }

        this.readyUntil = this.options.now() + READY_MS;

        return undefined;
    }

    /** Another program may have the name `axe`: only one that says it can tap a simulator by its id is the helper. */
    private async hasHelper(): Promise<boolean> {
        const { axe } = this.tools();

        if (axe === undefined) {
            return false;
        }

        if (this.canTouch?.axe !== axe) {
            const { code, stdout } = await this.run({ args: ["tap", "--help"], file: axe });

            this.canTouch = { axe, is: code === 0 && stdout.toString("utf8").includes("--udid") };
        }

        return this.canTouch.is;
    }

    private async elementAt(id: string, [x, y]: [string, string], signal?: AbortSignal): Promise<ScreenElement | undefined> {
        const { code, stdout } = await this.axe(["describe-ui", "--point", `${x},${y}`, "--udid", udid(id)], { signal });
        const nodes = code === 0 ? parseJson(stdout) : undefined;
        const node: unknown = Array.isArray(nodes) ? nodes[0] : undefined;

        if (!isRecord(node)) {
            return undefined;
        }

        const kind = textIn(node, "role_description", "type").toLowerCase();

        return { kind: KINDS.has(kind) ? kind : "element", label: textIn(node, "AXLabel", "title") };
    }

    /** The size of the screen in points, which touches are counted in. */
    private async points(id: string, screen: ScreenSize, signal?: AbortSignal): Promise<ScreenSize> {
        const { code, stdout } = await this.axe(["--output", "json", "displays", "--udid", udid(id)], { signal });
        const answer = code === 0 ? parseJson(stdout) : undefined;
        const data = isRecord(answer) && isRecord(answer["data"]) ? answer["data"]["result"] : undefined;
        const active = isRecord(data) ? data["activeScreen"] : undefined;
        const { height, width } = isRecord(active) ? active : {};

        if (typeof width !== "number" || typeof height !== "number" || width <= 0 || height <= 0) {
            throw new SimulatorError("The size of the simulator's screen is not known.");
        }

        // A picture of the screen as it was before it turned, or of another one: a place on it is another place now.
        if (Math.abs(width / height - screen.width / screen.height) > 0.02) {
            throw new SimulatorError("The simulator's screen is turned. Turn it upright and look at it again.");
        }

        return { height, width };
    }

    private async axe(args: string[], options: Pick<ToolCall, "input" | "signal" | "timeoutMs"> = {}): Promise<ToolAnswer> {
        const { axe, xcode } = this.tools();

        if (axe === undefined || xcode === undefined || !(await this.hasHelper())) {
            throw new SimulatorError(NO_TOUCH);
        }

        return await this.run({ args, env: { DEVELOPER_DIR: xcode }, file: axe, ...options });
    }

    private async simctl(args: string[], options: Pick<ToolCall, "maxBytes" | "signal" | "timeoutMs"> = {}): Promise<ToolAnswer> {
        const problem = await this.problem();
        const { xcode } = this.tools();

        if (problem !== undefined || xcode === undefined) {
            throw new SimulatorError(problem ?? "Xcode was not found.");
        }

        return await this.run({ args, env: { DEVELOPER_DIR: xcode }, file: SIMCTL, ...options });
    }
}

/** Never `booted` or `all`, which `simctl` takes in the place of an id. */
const udid = (id: string): string => {
    if (!UDID.test(id)) {
        throw new SimulatorError("That is not a simulator.");
    }

    return id;
};

const at = ({ x, y }: Place, { height, width }: ScreenSize): [string, string] => [countOn(x, width), countOn(y, height)];
