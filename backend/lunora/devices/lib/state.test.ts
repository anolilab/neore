/**
 * Whether a computer is outdated (`isDeviceOutdated`): its reported protocol is below the floor the backend still serves
 * (`MIN_DEVICE_PROTOCOL`), the same floor the refusal of a call to it uses. Only a report can say it: no report is not an old build.
 */
import { describe, expect, it } from "vitest";

import type { Doc } from "../../_generated/dataModel";
import { MIN_CONTEXT_PROTOCOL, MIN_DEVICE_PROTOCOL, MIN_FILES_PROTOCOL } from "./constants";
import { isContextCapable, isDeviceOutdated, isFilesCapable } from "./state";

describe("isDeviceOutdated", () => {
    it("is true for a protocol below the floor", () => {
        expect(isDeviceOutdated({ hostProtocol: MIN_DEVICE_PROTOCOL - 1 })).toBe(true);
        expect(isDeviceOutdated({ hostProtocol: 0 })).toBe(true);
    });

    it("is false at the floor, and above it", () => {
        expect(isDeviceOutdated({ hostProtocol: MIN_DEVICE_PROTOCOL })).toBe(false);
        expect(isDeviceOutdated({ hostProtocol: MIN_DEVICE_PROTOCOL + 1 })).toBe(false);
    });

    it("is false when the computer reported no protocol", () => {
        expect(isDeviceOutdated({})).toBe(false);
        expect(isDeviceOutdated({ hostProtocol: undefined })).toBe(false);
    });
});

describe("isContextCapable", () => {
    it("is true only for a protocol that knows the key with the computer's switch on", () => {
        expect(isContextCapable({ contextPush: true, hostProtocol: MIN_CONTEXT_PROTOCOL })).toBe(true);
        expect(isContextCapable({ contextPush: true, hostProtocol: MIN_CONTEXT_PROTOCOL + 1 })).toBe(true);
    });

    it("is false when the computer reported no protocol, unlike isDeviceOutdated: an old build would drop the key silently", () => {
        expect(isContextCapable({ contextPush: true })).toBe(false);
        expect(isContextCapable({ contextPush: true, hostProtocol: undefined })).toBe(false);
        expect(isDeviceOutdated({})).toBe(false);
    });

    it("is false below the context protocol, even with the switch on", () => {
        expect(isContextCapable({ contextPush: true, hostProtocol: MIN_CONTEXT_PROTOCOL - 1 })).toBe(false);
        expect(isContextCapable({ contextPush: true, hostProtocol: MIN_DEVICE_PROTOCOL })).toBe(false);
        expect(isContextCapable({ contextPush: true, hostProtocol: 0 })).toBe(false);
    });

    it("is false with the switch off or never reported", () => {
        expect(isContextCapable({ contextPush: false, hostProtocol: MIN_CONTEXT_PROTOCOL })).toBe(false);
        expect(isContextCapable({ hostProtocol: MIN_CONTEXT_PROTOCOL })).toBe(false);
    });
});

describe("isFilesCapable", () => {
    const capable: Parameters<typeof isFilesCapable>[0] = { filesFolders: ["f1"], hostProtocol: MIN_FILES_PROTOCOL };
    const viaDeviceId = "d1" as Doc<"devices">["viaDeviceId"];

    it("is true for the desktop app at the protocol, for a folder whose switch it reports on", () => {
        expect(isFilesCapable(capable, "f1")).toBe(true);
    });

    it("is false below the protocol, and when none was reported (an older build has no ticket check)", () => {
        expect(isFilesCapable({ ...capable, hostProtocol: MIN_FILES_PROTOCOL - 1 }, "f1")).toBe(false);
        expect(isFilesCapable({ filesFolders: ["f1"] }, "f1")).toBe(false);
    });

    it("is false for a folder whose switch is off, or when no folders were reported", () => {
        expect(isFilesCapable(capable, "f2")).toBe(false);
        expect(isFilesCapable({ hostProtocol: MIN_FILES_PROTOCOL }, "f1")).toBe(false);
        expect(isFilesCapable({ ...capable, filesFolders: [] }, "f1")).toBe(false);
    });

    it("is false for a server over SSH and for a machine paired by code", () => {
        expect(isFilesCapable({ ...capable, viaDeviceId }, "f1")).toBe(false);
        expect(isFilesCapable({ ...capable, transport: "ssh" }, "f1")).toBe(false);
        expect(isFilesCapable({ ...capable, transport: "headless" }, "f1")).toBe(false);
    });
});
