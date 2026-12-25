/**
 * Android emulators, through the SDK's `adb` and `emulator`. Never a phone: a serial has to be an emulator's own, and the device behind it
 * has to say that it is one. `adb shell` hands its arguments to a shell ON the device, so everything sent there is a number of ours, a word
 * from a fixed list, or quoted (`typeCommands`).
 */
import { ANDROID_PACKAGE } from "./app-id.js";
import type { Device, DeviceDriver, DeviceKey, DeviceList, DeviceStep, Picture, Place, ScreenElement, ScreenSize } from "./devices.js";
import { countOn } from "./devices.js";
import { MAX_PICTURE_BYTES, readPicture } from "./picture.js";
import type { RunTool, StartTool, ToolAnswer, ToolCall } from "./run-tool.js";
import { must } from "./run-tool.js";
import { ANOTHER_DEVICE, SimulatorError } from "./simulator-error.js";
import type { ToolPlaces } from "./tools.js";

const SERIAL = /^emulator-\d{4,5}$/u;
/** What the SDK lets a virtual device be called. */
const AVD = /^\w[\w.-]{0,99}$/u;
const AVD_ID = "avd:";

const LINE_BREAK = /\r?\n/u;
const TRANSPORT = / transport_id:(\d{1,9})$/u;
/** Said by `adb` of a connection that is over. */
const GONE = /no device with transport id/u;
const SPACES = /\s+/u;
const RELEASE = /^[\w.]{1,20}$/u;
const BOOT = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u;
const NOT_STARTED = /No activities found|monkey aborted/iu;

const INSTALL_MS = 140_000;
const TREE_MS = 9000;
/** An emulator that has not shown itself by then is not coming. */
const START_MS = 3 * 60_000;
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
    transport?: string;
}

/** The emulators of `adb devices`. A phone, on a cable or on the network, is left out here and never named again. */
export const parseAdbDevices = (output: string): AdbDevice[] =>
    output.split(LINE_BREAK).flatMap((line) => {
        const [serial = "", state = ""] = line.trim().split(SPACES, 2);

        const transport = TRANSPORT.exec(line)?.[1];

        return SERIAL.test(serial) ? [{ isOnline: state === "device", serial, ...transport !== undefined && { transport } }] : [];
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

const kindOf = (className: string): string => {
    const name = className.split(".").at(-1) ?? "";

    if (name.endsWith("Button")) {
        return "button";
    }

    return name.endsWith("EditText") ? "text field" : "element";
};

/**
 * What a touch at a place would reach, in the tree `uiautomator` prints: the last clickable thing there, which lies on top, else the last
 * thing at all. A button that only holds a text is called by that text.
 */
export const elementInTree = (tree: string, x: number, y: number): ScreenElement | undefined => {
    // Split and not matched: each character is looked at once, whatever a device sends.
    const parts = tree.split("<node ", MAX_NODES + 2).slice(1);

    // What lies on top comes last: cut short, the tree would name what is under it.
    if (parts.length > MAX_NODES) {
        return undefined;
    }

    const nodes = parts.flatMap((node): TreeNode[] => {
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

    return { kind: kindOf(hit.attributes["class"] ?? ""), label };
};

/**
 * Made by the kernel when it starts. It is in the memory, so an emulator that wakes from a saved state has the one it was saved with: it tells one
 * emulator from another and not each start from the last. That is what the connection's number is for.
 */
const BOOT_ID = "cat /proc/sys/kernel/random/boot_id";
/** One question for all of it, answered a line each: this is asked every few seconds. */
const ABOUT = `getprop ro.kernel.qemu; getprop ro.boot.qemu; getprop ro.build.version.release; getprop sys.boot_completed; ${BOOT_ID}`;
const NO_NAME = "This emulator does not say which virtual device it is, so what the user agrees to could land on another one. Agents cannot use it; the user can, in the simulator window.";
const NO_HOLD =
    "“adb” is too old to hold on to this emulator, and the emulator does not say when it started, so what the user agrees to could land on another one. Agents cannot use it until “Android SDK Platform-Tools” is updated; the user can, in the simulator window.";

/** The exit code of a command that found itself on another device. */
const ELSEWHERE = 97;

/** The number of a connection begins anew with the `adb` server, so the command also looks where it is, and does nothing on another device. */
const onlyOn = ({ boot }: Device, command: string): string =>
    boot === undefined ? command : `[ "$(${BOOT_ID})" = ${boot} ] || exit ${String(ELSEWHERE)}; ${command}`;

export class AndroidEmulators implements DeviceDriver {
    /** The virtual devices that were started here and have not shown themselves yet, by name. */
    private readonly starting = new Map<string, number>();

    public constructor(
        private readonly tools: () => ToolPlaces,
        private readonly run: RunTool,
        private readonly startProgram: StartTool,
        private readonly options: {
            /** Called before `adb` is, which starts a server of its own when there is none. */
            beforeAdb: () => Promise<void>;
            now: () => number;
        },
    ) {}

    public async list(): Promise<DeviceList> {
        const { adb, emulator } = this.tools();

        if (adb === undefined && emulator === undefined) {
            return { devices: [], notes: ["Android emulators: the Android SDK was not found. It comes with Android Studio."] };
        }

        const found = adb === undefined ? [] : await this.running(adb);

        this.forgetStarted(found);

        // One that does not say its name yet is the one that is starting, which has its line below.
        const running = found.filter(({ id, name }) => name !== id || this.starting.size === 0);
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
                        return { id: `${AVD_ID}${name}`, kind: "android", name, os: "", state: this.starting.has(name) ? "changing" : "stopped", touch: true };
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

        if (this.starting.has(name)) {
            throw new SimulatorError("This emulator is starting already.");
        }

        const end = (): void => {
            this.starting.delete(name);
        };

        this.starting.set(name, this.options.now());

        try {
            // Its screen is shown here, so it needs no window of its own.
            await this.startProgram({ args: ["-avd", name, "-no-window"], file: emulator }, end);
        } catch (error) {
            end();

            throw error;
        }
    }

    public async stop({ id }: Device): Promise<void> {
        // The emulator's own console, which is found by its port alone.
        must(await this.adb({ id }, ["emu", "kill"]), "The emulator could not be stopped.");
    }

    public async picture(device: Device, signal?: AbortSignal): Promise<Picture> {
        const { stdout } = await this.adb(device, ["exec-out", onlyOn(device, "screencap -p")], { maxBytes: MAX_PICTURE_BYTES, signal });

        return readPicture(stdout);
    }

    public async act(device: Device, step: DeviceStep, signal?: AbortSignal): Promise<void> {
        for (const command of commandsOf(step)) {
            // eslint-disable-next-line no-await-in-loop -- in order
            must(await this.shell(device, command, signal), "The emulator did not take the input.");
        }
    }

    public async elementsAt(device: Device, places: Place[], { height, width }: ScreenSize, signal?: AbortSignal): Promise<(ScreenElement | undefined)[]> {
        const options = { maxBytes: MAX_TREE_BYTES, signal, timeoutMs: TREE_MS };
        const { code, stdout } = await this.adb(device, ["exec-out", onlyOn(device, "uiautomator dump /dev/tty")], options);
        const tree = stdout.toString("utf8");

        // A screen that never rests gives no tree; the person is told that it is not known.
        return places.map(({ x, y }) => (code === 0 ? elementInTree(tree, x * width, y * height) : undefined));
    }

    // eslint-disable-next-line class-methods-use-this -- of the driver, like the rest
    public requireBuild(build: string): void {
        if (!build.endsWith(".apk")) {
            throw new SimulatorError("An Android emulator takes an .apk file.");
        }
    }

    public async holdsApp(build: string, app: string, signal?: AbortSignal): Promise<boolean> {
        const { aapt } = this.tools();

        if (aapt === undefined) {
            return true;
        }

        const { code, stdout } = await this.run({ args: ["dump", "packagename", build], file: aapt, signal });

        return code === 0 && stdout.toString("utf8").trimEnd() === app;
    }

    public async install(device: Device, build: string, signal?: AbortSignal): Promise<void> {
        this.requireBuild(build);
        // `install` is none of the device's shell: the number of the connection holds it, and an `adb` too old for one is asked right before.
        must(await this.shell(device, "true", signal), "The emulator did not answer.");
        must(await this.adb(device, ["install", "-r", build], { signal, timeoutMs: INSTALL_MS }), "The emulator did not take the build. Is it signed, and made for this emulator's processor?");
    }

    public async launch(device: Device, app: string, signal?: AbortSignal): Promise<void> {
        if (!ANDROID_PACKAGE.test(app)) {
            throw new SimulatorError("That is not the name of an Android package.");
        }

        const answer = await this.shell(device, `monkey -p ${app} -c android.intent.category.LAUNCHER 1`, signal);

        if (answer.code !== 0 || NOT_STARTED.test(answer.stdout.toString("utf8") + answer.stderr)) {
            throw new SimulatorError("The app could not be started. Is it installed on this emulator?");
        }
    }

    private forgetStarted(found: Device[]): void {
        const names = new Set(found.map(({ name }) => name));

        for (const [name, at] of this.starting) {
            if (names.has(name) || at + START_MS < this.options.now()) {
                this.starting.delete(name);
            }
        }
    }

    private async running(adb: string): Promise<Device[]> {
        await this.options.beforeAdb();

        const { code, stdout } = await this.run({ args: ["devices", "-l"], file: adb });

        if (code !== 0) {
            throw new SimulatorError("“adb” gave no list of the emulators.");
        }

        const found = await Promise.all(
            parseAdbDevices(stdout.toString("utf8")).map(async ({ isOnline, serial, transport }): Promise<Device | undefined> => {
                // The emulator itself answers this one, also before its Android does.
                const avd = await this.adb({ id: serial }, ["emu", "avd", "name"]);
                const [said = "", end = ""] = avd.stdout.toString("utf8").split(LINE_BREAK, 2);
                const name = end === "OK" && avd.code === 0 && AVD.test(said) ? said : undefined;

                if (!isOnline) {
                    return { id: serial, kind: "android", name: name ?? serial, os: "", state: "changing", touch: true };
                }

                const about = await this.adb({ id: serial, transport }, ["shell", ABOUT]);
                const [kernel = "", boot = "", release = "", booted = "", bootId = ""] = about.stdout.toString("utf8").split(LINE_BREAK).map((line) => line.trim());

                if (kernel !== "1" && boot !== "1") {
                    return undefined;
                }

                const isHeld = transport !== undefined || BOOT.test(bootId);

                return {
                    ...BOOT.test(bootId) && { boot: bootId },
                    ...transport !== undefined && { transport },
                    ...name === undefined && { noAgents: NO_NAME },
                    ...!isHeld && { noAgents: NO_HOLD },
                    id: serial,
                    kind: "android",
                    name: name ?? serial,
                    os: RELEASE.test(release) ? `Android ${release}` : "Android",
                    state: booted === "1" ? "running" : "changing",
                    touch: true,
                };
            }),
        );

        return found.filter((device) => device !== undefined);
    }

    /** A command for the device's shell, on this run of the device or nowhere. */
    private async shell(device: Device, command: string, signal?: AbortSignal): Promise<ToolAnswer> {
        const answer = await this.adb(device, ["shell", onlyOn(device, command)], { signal });

        if (answer.code === ELSEWHERE) {
            throw new SimulatorError(ANOTHER_DEVICE);
        }

        return answer;
    }

    private async adb(
        { id, transport }: Pick<Device, "id" | "transport">,
        args: string[],
        options: Pick<ToolCall, "maxBytes" | "signal" | "timeoutMs"> = {},
    ): Promise<ToolAnswer> {
        const { adb } = this.tools();

        if (adb === undefined || !SERIAL.test(id)) {
            throw new SimulatorError("This emulator is not running.");
        }

        const answer = await this.run({ args: [...transport === undefined ? ["-s", id] : ["-t", transport], ...args], file: adb, ...options });

        if (answer.code !== 0 && GONE.test(answer.stderr)) {
            throw new SimulatorError(ANOTHER_DEVICE);
        }

        return answer;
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
