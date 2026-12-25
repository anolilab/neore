/** What the window's page may ask for, read field by field. */
import type { DeviceStep, Place, ScreenSize } from "./devices.js";
import { DEVICE_KEYS } from "./devices.js";

const MAX_TEXT = 1000;
const MIN_SWIPE_MS = 50;
const MAX_SWIPE_MS = 3000;

/** A step of the person's, before main adds the size of the picture they saw. */
export type WindowStep =
    | { at: Place; do: "swipe"; ms: number; to: Place }
    | { at: Place; do: "tap" }
    | { do: "key"; key: (typeof DEVICE_KEYS)[number] }
    | { do: "type"; text: string };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

const isShare = (value: unknown): value is number => typeof value === "number" && value >= 0 && value <= 1;

const readPlace = (value: unknown): Place | undefined =>
    isRecord(value) && isShare(value["x"]) && isShare(value["y"]) ? { x: value["x"], y: value["y"] } : undefined;

/** `screen` is the size of the last picture main gave the window; without one there is nothing to touch. */
export const readStep = (value: unknown, screen: ScreenSize | undefined): DeviceStep => {
    const step = isRecord(value) ? value : {};
    const at = readPlace(step["at"]);
    const to = readPlace(step["to"]);
    const { key, ms, text } = step;

    if (at !== undefined && screen !== undefined && step["do"] === "tap") {
        return { at, do: "tap", screen };
    }

    if (at !== undefined && to !== undefined && screen !== undefined && typeof ms === "number" && step["do"] === "swipe" && Number.isFinite(ms)) {
        return { at, do: "swipe", ms: Math.min(MAX_SWIPE_MS, Math.max(MIN_SWIPE_MS, ms)), screen, to };
    }

    const known = DEVICE_KEYS.find((candidate) => candidate === key);

    if (known !== undefined && step["do"] === "key") {
        return { do: "key", key: known };
    }

    if (typeof text === "string" && text !== "" && step["do"] === "type" && text.length <= MAX_TEXT) {
        return { do: "type", text };
    }

    throw new TypeError("simulator: not a step");
};
