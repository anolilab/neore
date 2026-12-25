/** The simulator window's page. Everything a device calls itself goes in as text; its screen is decoded and drawn here, in a sandboxed process. */
import type { SimulatorView } from "..";
import type { Device, Place } from "../devices";
import type { WindowStep } from "../window-input";
import type { SimulatorApi } from "./api";

declare const neoreSimulator: SimulatorApi;

const $ = <Element extends HTMLElement = HTMLElement>(id: string): Element => {
    const found = document.querySelector<Element>(`#${id}`);

    if (found === null) {
        throw new Error(`missing #${id}`);
    }

    return found;
};

/** At most this many pictures a second. */
const FRAME_MS = 100;
/** After a picture that failed: the device may be starting or going. */
const RETRY_MS = 1500;
const LIST_MS = 4000;
/** A drag shorter than this share of the screen is a tap. */
const TAP_SHARE = 0.015;
/** What is typed quickly goes as one text. */
const TYPING_MS = 120;
const MAX_TEXT = 1000;
const IPC_PREFIX = /^Error invoking remote method '[^']+': (?:\w*Error: )?/u;

const canvas = $<HTMLCanvasElement>("screen");
const context = canvas.getContext("2d");
const state: {
    busy: boolean;
    /** What was chosen, by its name: an emulator has another id while it runs. */
    chosen?: Pick<Device, "kind" | "name">;
    down?: { at: Place; time: number };
    isSending: boolean;
    selected?: string;
    text: string;
    typing?: ReturnType<typeof setTimeout>;
    view?: SimulatorView;
} = { busy: false, isSending: false, text: "" };

const say = (problem: string): void => {
    $("problem").textContent = problem;
    $("problem").hidden = problem === "";
};

const attempt = async (action: () => Promise<void>): Promise<void> => {
    try {
        await action();
        say("");
    } catch (error) {
        say(String(error instanceof Error ? error.message : error).replace(IPC_PREFIX, ""));
    }
};

const selected = (): Device | undefined => state.view?.devices.find(({ id }) => id === state.selected);

const STATES: Readonly<Record<Device["state"], string>> = { changing: "starting or stopping…", running: "running", stopped: "off" };

const setHidden = (id: string, isHidden: boolean): void => {
    $(id).hidden = isHidden;
};

const describeWork = (isHeld: boolean, worker: string | undefined, noAgents: string | undefined): string => {
    if (isHeld) {
        return "You have control. Agents cannot use this device.";
    }

    if (noAgents !== undefined) {
        return noAgents;
    }

    return worker === undefined ? "Agents may use this device, each time after asking you." : `${worker} is working here.`;
};

const render = (): void => {
    const { agents = false, devices = [], held = [], notes = [], work = [] } = state.view ?? {};
    const device = selected();
    const isRunning = device?.state === "running";
    const { activeElement } = document;
    const focused = activeElement instanceof HTMLElement ? activeElement.dataset["device"] : undefined;

    $("devices").replaceChildren(
        ...devices.map(({ id, kind, name, os, state: now }) => {
            const item = document.createElement("li");
            const button = document.createElement("button");
            const about = document.createElement("small");

            button.type = "button";
            button.textContent = name;
            button.dataset["device"] = id;
            button.setAttribute("aria-current", String(id === state.selected));
            about.textContent = [os, STATES[now]].filter((part) => part !== "").join(", ");
            button.append(about);
            button.addEventListener("click", () => {
                // What was typed is for the device it was typed at.
                flush();
                state.selected = id;
                state.chosen = { kind, name };
                say("");
                render();
            });
            item.append(button);

            return item;
        }),
    );

    // The list is made anew while somebody may be moving through it with the keyboard.
    if (focused !== undefined) {
        [...document.querySelectorAll<HTMLElement>("#devices button")].find((button) => button.dataset["device"] === focused)?.focus();
    }

    $("notes").replaceChildren(
        ...notes.map((note) => {
            const item = document.createElement("li");

            item.textContent = note;

            return item;
        }),
    );
    $("empty").textContent = state.view === undefined ? "Looking for simulators and emulators…" : "None on this computer.";
    setHidden("empty", devices.length > 0);

    $("name").textContent = [device?.name, device?.os].filter((part) => part !== undefined && part !== "").join(" · ");
    $("power").textContent = device?.state === "stopped" ? "Start" : "Stop";
    ($("power") as HTMLButtonElement).disabled = state.busy || device?.state === "changing";
    setHidden("power", device === undefined);

    const worker = work.find((entry) => entry.device === device?.id)?.agent;
    const isHeld = device !== undefined && held.includes(device.id);

    setHidden("work", !isHeld && (!isRunning || (worker === undefined && !agents)));
    $("work-text").textContent = describeWork(isHeld, worker, device?.noAgents);
    setHidden("hold", !isHeld && device?.noAgents !== undefined);
    $("hold").textContent = isHeld ? "Let agents use it again" : "Take control";

    canvas.setAttribute("aria-label", device === undefined ? "" : `Screen of ${device.name}`);
    setHidden("screen", !isRunning);
    setHidden("off", isRunning);
    $("off").textContent = device === undefined ? "Choose a device." : `This device is ${STATES[device.state]}.`;
    setHidden("keys", !isRunning || !device.touch);
    setHidden("help", !isRunning);
    $("help").textContent =
        device?.touch === false
            ? "You can only look at this simulator here: Apple's tools cannot send touches or keys to it. With the free helper AXe installed (from Homebrew), Neore can."
            : "Click to tap, drag to swipe. What you type goes to the device while its screen has the keyboard; the Tab key leaves it.";

    for (const button of document.querySelectorAll<HTMLElement>("#keys .android")) {
        button.hidden = device?.kind !== "android";
    }
};

/** Reads the list. One that cannot be read leaves what is shown; the next is a moment away. */
const refresh = async (): Promise<void> => {
    try {
        state.view = await neoreSimulator.list();
    } catch {
        return;
    }

    const { devices, select } = state.view;

    // What was chosen stays, under the id it has now; at first, what an agent works on, else what runs.
    if (state.selected !== undefined && selected() === undefined) {
        state.selected = devices.find(({ kind, name }) => kind === state.chosen?.kind && name === state.chosen.name)?.id ?? state.selected;
    }

    state.selected ??= select ?? devices.find((device) => device.state === "running")?.id;
    state.chosen = selected() ?? state.chosen;
    render();
};

/** Draws one picture. The next is asked for when this one is on the screen, so a slow device or window is never behind. */
const drawFrame = async (id: string): Promise<boolean> => {
    const frame = await neoreSimulator.frame(id);

    if (frame === null || context === null || id !== state.selected) {
        return false;
    }

    const picture = await createImageBitmap(new Blob([frame.png as Uint8Array<ArrayBuffer>], { type: "image/png" }));

    if (canvas.width !== picture.width || canvas.height !== picture.height) {
        canvas.width = picture.width;
        canvas.height = picture.height;
    }

    context.drawImage(picture, 0, 0);
    picture.close();

    return true;
};

/** Does something again and again; it says how long to rest, and never overlaps itself. */
const repeat = (task: () => Promise<number>): void => {
    const next = async (): Promise<void> => {
        const rest = await task();

        setTimeout(next, rest);
    };

    next();
};

const showScreen = async (): Promise<number> => {
    const device = selected();

    if (device?.state !== "running" || document.visibilityState !== "visible") {
        return FRAME_MS * 2;
    }

    const began = performance.now();

    try {
        return await drawFrame(device.id) ? Math.max(0, FRAME_MS - (performance.now() - began)) : FRAME_MS;
    } catch {
        // The list says why, if the device is gone.
        return RETRY_MS;
    }
};

const watchList = async (): Promise<number> => {
    if (document.visibilityState === "visible") {
        await refresh();
    }

    return LIST_MS;
};

/** Steps go one after the other, in the order they were made. */
const steps: { device: string; step: WindowStep }[] = [];

const carryOut = async (): Promise<void> => {
    if (state.isSending) {
        return;
    }

    state.isSending = true;

    for (let next = steps.shift(); next !== undefined; next = steps.shift()) {
        const { device, step } = next;

        // eslint-disable-next-line no-await-in-loop -- in order
        await attempt(() => neoreSimulator.act(device, step));
    }

    state.isSending = false;
};

const send = (step: WindowStep): void => {
    const device = selected();

    if (device?.state === "running" && device.touch) {
        steps.push({ device: device.id, step });
        carryOut();
    }
};

const flush = (): void => {
    clearTimeout(state.typing);

    const { text } = state;

    state.text = "";

    for (let start = 0; start < text.length; start += MAX_TEXT) {
        send({ do: "type", text: text.slice(start, start + MAX_TEXT) });
    }
};

const type = (text: string): void => {
    state.text += text;
    clearTimeout(state.typing);
    state.typing = setTimeout(flush, TYPING_MS);
};

const placeOf = (event: PointerEvent): Place => {
    const box = canvas.getBoundingClientRect();
    const share = (value: number, size: number): number => Math.min(1, Math.max(0, value / size));

    return { x: share(event.clientX - box.left, box.width), y: share(event.clientY - box.top, box.height) };
};

canvas.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) {
        return;
    }

    canvas.setPointerCapture(event.pointerId);
    state.down = { at: placeOf(event), time: performance.now() };
});
canvas.addEventListener("pointerup", (event) => {
    const { down } = state;

    state.down = undefined;

    if (down === undefined) {
        return;
    }

    flush();

    const to = placeOf(event);
    const ms = performance.now() - down.time;

    // A press that stays in its place goes as a swipe to itself, which is a long press.
    send(Math.hypot(to.x - down.at.x, to.y - down.at.y) < TAP_SHARE && ms < 400 ? { at: down.at, do: "tap" } : { at: down.at, do: "swipe", ms, to });
});
canvas.addEventListener("pointercancel", () => {
    state.down = undefined;
});

const KEYS: Readonly<Record<string, "backspace" | "down" | "enter" | "left" | "right" | "up">> = {
    ArrowDown: "down",
    ArrowLeft: "left",
    ArrowRight: "right",
    ArrowUp: "up",
    Backspace: "backspace",
    Enter: "enter",
};

canvas.addEventListener("keydown", (event) => {
    if (event.metaKey || (event.ctrlKey && !event.altKey) || event.isComposing) {
        return;
    }

    const key = KEYS[event.key];

    if (key !== undefined) {
        event.preventDefault();
        flush();
        send({ do: "key", key });
    } else if ([...event.key].length === 1) {
        event.preventDefault();
        type(event.key);
    }
});
document.addEventListener("paste", (event) => {
    if (document.activeElement !== canvas) {
        return;
    }

    event.preventDefault();
    type((event.clipboardData?.getData("text/plain") ?? "").replaceAll(/[\r\n]+/gu, " "));
});

$("keys").addEventListener("click", (event) => {
    const { key } = (event.target as HTMLElement).dataset;

    if (key !== undefined) {
        flush();
        send({ do: "key", key } as WindowStep);
    }
});
$("power").addEventListener("click", async () => {
    const device = selected();

    if (device === undefined) {
        return;
    }

    state.busy = true;
    render();
    await attempt(async () => {
        await (device.state === "stopped" ? neoreSimulator.start(device.id) : neoreSimulator.stop(device.id));
        await refresh();
    });
    state.busy = false;
    render();
});
$("hold").addEventListener("click", () => {
    const device = selected();

    if (device !== undefined) {
        attempt(() => neoreSimulator.hold(device.id, state.view?.held.includes(device.id) !== true));
    }
});
neoreSimulator.onChanged(() => {
    refresh();
});
render();

repeat(watchList);
repeat(showScreen);
