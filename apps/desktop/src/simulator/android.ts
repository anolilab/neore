/**
 * Android emulators, through the SDK's `adb` and `emulator`. Never a phone: a serial has to be an emulator's own, and the device behind it
 * has to say that it is one. `adb shell` hands its arguments to a shell ON the device, so everything sent there is a number of ours, a word
 * from a fixed list, or quoted (`typeCommands`).
 */
import type { Device, DeviceDriver, DeviceKey, DeviceStep, Place, ScreenElement, ScreenSize } from "./devices.js";
import { countOn } from "./devices.js";
import { MAX_PICTURE_BYTES, readPicture } from "./picture.js";
import type { RunTool, StartTool, ToolAnswer } from "./run-tool.js";
import { SimulatorError } from "./simulator-error.js";
import type { ToolPlaces } from "./tools.js";

const SERIAL = /^emulator-\d{4,5}$/u;
/** What the SDK lets a virtual device be called. */
const AVD = /^\w[\w.-]{0,99}$/u;
const AVD_ID = "avd:";
const PACKAGE = /^[a-z]\w*(?:\.\w+)+$/iu;

const LINE_BREAK = /\r?\n/u;
const SPACES = /\s+/u;
const RELEASE = /^[\w.]{1,20}$/u;
const NOT_STARTED = /No activities found|monkey aborted/iu;

const INSTALL_MS = 140_000;
const TREE_MS = 9000;
const MAX_TREE_BYTES = 2 * 1024 * 1024;

const KEY_CODES: Readonly<Record<DeviceKey, number>> = {
    "app-switcher": 187,
    back: 4,
    backspace: 67,
    down: 20,
    enter: 66,
    escape: 111,
    home: 3,
    left: 21,
    lock: 26,
    right: 22,
    tab: 61,
    up: 19,
};

export interface AdbDevice {
    isOnline: boolean;
    serial: string;
}

/** The emulators of `adb devices`. A phone, on a cable or on the network, is left out here and never named again. */
export const parseAdbDevices = (output: string): AdbDevice[] =>
    output.split(LINE_BREAK).flatMap((line) => {
        const [serial = "", state = ""] = line.trim().split(SPACES, 2);

        return SERIAL.test(serial) ? [{ isOnline: state === "device", serial }] : [];
    });

/** The names of `emulator -list-avds`, which prints lines of its log among them. */
export const parseAvds = (output: string): string[] => [
    ...new Set(
        output
            .split(LINE_BREAK)
            .map((line) => line.trim())
            .filter((line) => AVD.test(line)),
    ),
];

/** One word for the device's shell: everything between the marks is taken as it is there. */
const quoted = (text: string): string => `'${text.replaceAll("'", String.raw`'\''`)}'`;

const ASCII = /^[\u{20}-\u{7E}]+$/u;
const MAX_WORD = 200;

/**
 * The commands that type a text. `input text` reads `%s` as a space, so a space is written as one and a `%s` of the text's own is parted
 * between two commands.
 */
export const typeCommands = (text: string): string[] => {
    if (!ASCII.test(text)) {
        throw new SimulatorError("Only plain letters, digits and signs (ASCII, without line breaks) can be typed into an Android emulator.");
    }

    const pieces: string[] = [];
    let piece = "";

    for (const character of text) {
        if ((character === "s" && piece.endsWith("%")) || piece.length >= MAX_WORD) {
            pieces.push(piece);
            piece = "";
        }

        piece += character;
    }

    return [...pieces, piece].map((word) => `input text ${quoted(word.replaceAll(" ", "%s"))}`);
};

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", apos: "'", gt: ">", lt: "<", quot: '"' };

const ENTITY = /&(?:#(\d{1,7})|([a-z]{2,4}));/gu;
/** Every part has a bound: the text comes from whatever app is on the screen, and must not make this slow. */
const ATTRIBUTE = /([a-z-]{1,30})="([^"]*)"/gu;
const MAX_NODES = 5000;

const attributesOf = (node: string): Record<string, string> => {
    const attributes: Record<string, string> = {};

    for (const [, name = "", value = ""] of node.matchAll(ATTRIBUTE)) {
        attributes[name] = value.replaceAll(ENTITY, (whole, code: string | undefined, entity: string | undefined) =>
            code === undefined ? ENTITIES[entity ?? ""] ?? whole : String.fromCodePoint(Math.min(Number(code), 0x10_FF_FF)));
    }

    return attributes;
};

const BOUNDS = /^\[(-?\d{1,6}),(-?\d{1,6})\]\[(-?\d{1,6}),(-?\d{1,6})\]$/u;

interface TreeNode {
    attributes: Record<string, string>;
    bottom: number;
    left: number;
    right: number;
    top: number;
}

const isWithin = (inner: TreeNode, outer: TreeNode): boolean =>
    inner.left >= outer.left && inner.right <= outer.right && inner.top >= outer.top && inner.bottom <= outer.bottom;

const wordsOf = ({ attributes }: TreeNode): string =>
    // What a password field holds is nobody's to read out.
    attributes["password"] === "true" ? "" : attributes["text"] || attributes["content-desc"] || "";

/**
 * What a touch at a place would reach, in the tree `uiautomator` prints: the last clickable thing there, which lies on top, else the last
 * thing at all. A button that only holds a text is called by that text.
 */
export const elementInTree = (tree: string, x: number, y: number): ScreenElement | undefined => {
    // Split and not matched: each character is looked at once, whatever a device sends.
    const nodes = tree.split("<node ", MAX_NODES).slice(1).flatMap((node): TreeNode[] => {
        const end = node.indexOf(">");
        const attributes = end === -1 ? {} : attributesOf(node.slice(0, end));
        const bounds = BOUNDS.exec(attributes["bounds"] ?? "");

        if (bounds === null) {
            return [];
        }

        const [left = 0, top = 0, right = 0, bottom = 0] = bounds.slice(1).map(Number);

        return [{ attributes, bottom, left, right, top }];
    });
    const there = nodes.filter((node) => x >= node.left && x < node.right && y >= node.top && y < node.bottom);
    const hit = there.findLast((node) => node.attributes["clickable"] === "true") ?? there.at(-1);

    if (hit === undefined) {
        return undefined;
    }

    const label =
        wordsOf(hit) ||
        nodes
            .filter((node) => isWithin(node, hit))
            .map((node) => wordsOf(node))
            .filter((words) => words !== "")
            .slice(0, 3)
            .join(", ");
    const kind = attributesKind(hit.attributes["class"] ?? "");

    return { kind, label };
};

const attributesKind = (className: string): string => {
    const name = className.split(".").at(-1) ?? "";

    if (name.endsWith('Button')) {
        return "button";
    }

    return name.endsWith('EditText') ? "text field" : "element";
};

interface Known {
    avd: string;
    os: string;
}

/** The marks between the answers of one command, so that a value with odd characters in it cannot pass for the next. */
const ABOUT = "getprop ro.kernel.qemu; getprop ro.boot.qemu; getprop ro.build.version.release; getprop sys.boot_completed";

export class AndroidEmulators implements DeviceDriver {
    public constructor(
        private readonly tools: () => ToolPlaces,
        private readonly run: RunTool,
        private readonly startProgram: StartTool,
    ) {}

    public async list(): Promise<{ devices: Device[]; notes: string[] }> {
        const { adb, emulator } = this.tools();

        if (adb === undefined && emulator === undefined) {
            return { devices: [], notes: ["Android emulators: the Android SDK was not found. It comes with Android Studio."] };
        }

        const running = adb === undefined ? [] : await this.running(adb);
        const names = new Set(running.map(({ name }) => name));
        const listed = emulator === undefined ? undefined : await this.run({ args: ["-list-avds"], file: emulator });
        const avds = parseAvds(listed?.stdout.toString("utf8") ?? "");
        const notes: string[] = [];

        if (adb === undefined) {
            notes.push("Android emulators: “adb” was not found, so a running emulator cannot be shown. Install “Android SDK Platform-Tools”.");
        } else if (emulator === undefined) {
            notes.push("Android emulators: the “Android Emulator” is not installed, so none can be started from here.");
        } else if (avds.length === 0 && running.length === 0) {
            notes.push("Android emulators: there is no virtual device yet. Create one in Android Studio.");
        }

        return {
            devices: [
                ...running,
                ...avds
                    .filter((name) => !names.has(name))
                    .map((name): Device => {
                        return { id: `${AVD_ID}${name}`, kind: "android", name, os: "", state: "stopped", touch: true };
                    }),
            ],
            notes,
        };
    }

    public async start({ id }: Device): Promise<void> {
        const { emulator } = this.tools();
        const name = id.slice(AVD_ID.length);

        if (emulator === undefined || !id.startsWith(AVD_ID) || !AVD.test(name)) {
            throw new SimulatorError("This emulator cannot be started from here.");
        }

        // Its screen is shown here, so it needs no window of its own.
        await this.startProgram({ args: ["-avd", name, "-no-window"], file: emulator });
    }

    public async stop({ id }: Device): Promise<void> {
        await this.must(await this.adb(id, ["emu", "kill"]), "The emulator could not be stopped.");
    }

    public async picture({ id }: Device, signal?: AbortSignal): Promise<{ png: Buffer; size: ScreenSize }> {
        const { stdout } = await this.adb(id, ["exec-out", "screencap", "-p"], { maxBytes: MAX_PICTURE_BYTES, signal });

        return readPicture(stdout);
    }

    public async act({ id }: Device, step: DeviceStep, signal?: AbortSignal): Promise<void> {
        for (const command of commandsOf(step)) {
            // eslint-disable-next-line no-await-in-loop -- in order
            await this.must(await this.adb(id, ["shell", command], { signal }), "The emulator did not take the input.");
        }
    }

    public async elementAt({ id }: Device, at: Place, { height, width }: ScreenSize, signal?: AbortSignal): Promise<ScreenElement | undefined> {
        const { code, stdout } = await this.adb(id, ["exec-out", "uiautomator", "dump", "/dev/tty"], { maxBytes: MAX_TREE_BYTES, signal, timeoutMs: TREE_MS });

        // A screen that never rests gives no tree; the person is told that it is not known.
        return code === 0 ? elementInTree(stdout.toString("utf8"), at.x * width, at.y * height) : undefined;
    }

    public async install({ id }: Device, build: string, signal?: AbortSignal): Promise<void> {
        if (!build.endsWith(".apk")) {
            throw new SimulatorError("An Android emulator takes an .apk file.");
        }

        await this.must(await this.adb(id, ["install", "-r", build], { signal, timeoutMs: INSTALL_MS }), "The emulator did not take the build. Is it signed, and made for this emulator's processor?");
    }

    public async launch({ id }: Device, app: string, signal?: AbortSignal): Promise<void> {
        if (!PACKAGE.test(app)) {
            throw new SimulatorError("That is not the name of an Android package.");
        }

        const answer = await this.adb(id, ["shell", `monkey -p ${app} -c android.intent.category.LAUNCHER 1`], { signal });

        if (answer.code !== 0 || NOT_STARTED.test(answer.stdout.toString("utf8") + answer.stderr)) {
            throw new SimulatorError("The app could not be started. Is it installed on this emulator?");
        }
    }

    private async running(adb: string): Promise<Device[]> {
        const { code, stdout } = await this.run({ args: ["devices", "-l"], file: adb });

        if (code !== 0) {
            throw new SimulatorError("“adb” gave no list of the emulators.");
        }

        const found = await Promise.all(
            parseAdbDevices(stdout.toString("utf8")).map(async ({ isOnline, serial }): Promise<Device | undefined> => {
                if (!isOnline) {
                    return { id: serial, kind: "android", name: serial, os: "", state: "changing", touch: true };
                }

                const [about, avd] = await Promise.all([this.adb(serial, ["shell", ABOUT]), this.adb(serial, ["emu", "avd", "name"])]);
                const [kernel = "", boot = "", release = "", booted = ""] = about.stdout.toString("utf8").split(LINE_BREAK).map((line) => line.trim());

                if (kernel !== "1" && boot !== "1") {
                    return undefined;
                }

                const name = avd.stdout.toString("utf8").split(LINE_BREAK, 1)[0]?.trim() ?? "";
                const known: Known = { avd: AVD.test(name) ? name : serial, os: RELEASE.test(release) ? `Android ${release}` : "Android" };

                return { id: serial, kind: "android", name: known.avd, os: known.os, state: booted === "1" ? "running" : "changing", touch: true };
            }),
        );

        return found.filter((device) => device !== undefined);
    }

    private async adb(serial: string, args: string[], options: { maxBytes?: number; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<ToolAnswer> {
        const { adb } = this.tools();

        if (adb === undefined || !SERIAL.test(serial)) {
            throw new SimulatorError("This emulator is not running.");
        }

        return await this.run({ args: ["-s", serial, ...args], file: adb, ...options });
    }

    // eslint-disable-next-line class-methods-use-this -- beside what it judges
    private async must({ code }: ToolAnswer, message: string): Promise<void> {
        if (code !== 0) {
            throw new SimulatorError(message);
        }
    }
}

const pixels = ({ x, y }: Place, { height, width }: ScreenSize): string =>
    `${countOn(x, width)} ${countOn(y, height)}`;

/** A step as commands for the device's shell. */
export const commandsOf = (step: DeviceStep): string[] => {
    switch (step.do) {
        case "key": {
            return [`input keyevent ${String(KEY_CODES[step.key])}`];
        }
        case "swipe": {
            return [`input swipe ${pixels(step.at, step.screen)} ${pixels(step.to, step.screen)} ${String(Math.round(step.ms))}`];
        }
        case "tap": {
            return [`input tap ${pixels(step.at, step.screen)}`];
        }
        default: {
            return typeCommands(step.text);
        }
    }
};
