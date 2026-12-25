/** What the window and the agents' calls know of a device, and the steps that can be done on one. */

export interface Device {
    /** Ours, from a list just read. `simctl`'s id, `adb`'s `emulator-<port>`, or `avd:<name>` for an emulator that is off. */
    id: string;
    kind: "android" | "ios";
    name: string;
    /** Such as "iOS 27.3". Empty when it is not known yet. */
    os: string;
    state: "changing" | "running" | "stopped";
    /** Whether touches and keys can be sent to it. */
    touch: boolean;
}

export interface DeviceList {
    devices: Device[];
    /** What is not here, in words: a tool that is missing, or that is not ready. */
    notes: string[];
}

/** A place on the screen, as a share of its width and height, on a picture of the size given. */
export interface Place {
    x: number;
    y: number;
}

export interface ScreenSize {
    height: number;
    width: number;
}

/** A share of a side as a whole number on it, never past its end. */
export const countOn = (share: number, size: number): string => {
    const count = Math.round(share * size);

    return String(Math.min(size - 1, Math.max(0, count)));
};

export const DEVICE_KEYS = ["app-switcher", "back", "backspace", "down", "enter", "escape", "home", "left", "lock", "right", "tab", "up"] as const;

export type DeviceKey = (typeof DEVICE_KEYS)[number];

export type DeviceStep =
    | { at: Place; do: "tap"; screen: ScreenSize }
    | { at: Place; do: "swipe"; ms: number; screen: ScreenSize; to: Place }
    | { do: "key"; key: DeviceKey }
    | { do: "type"; text: string };

export interface Picture {
    png: Buffer;
    size: ScreenSize;
}

/** What is at a place on the screen, by the device's own accessibility tree. */
export interface ScreenElement {
    kind: string;
    label: string;
}

/** One family of devices. Every call names a device of a list just read. */
export interface DeviceDriver {
    act: (device: Device, step: DeviceStep, signal?: AbortSignal) => Promise<void>;
    elementAt: (device: Device, at: Place, screen: ScreenSize, signal?: AbortSignal) => Promise<ScreenElement | undefined>;
    install: (device: Device, build: string, signal?: AbortSignal) => Promise<void>;
    launch: (device: Device, app: string, signal?: AbortSignal) => Promise<void>;
    list: () => Promise<DeviceList>;
    picture: (device: Device, signal?: AbortSignal) => Promise<Picture>;
    start: (device: Device) => Promise<void>;
    stop: (device: Device) => Promise<void>;
}
