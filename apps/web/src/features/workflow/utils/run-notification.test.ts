import { afterEach, describe, expect, it, vi } from "vitest";

import { runNotificationChannel } from "./run-notification";

describe("runNotificationChannel", () => {
    it("announces only a finished run in a hidden tab", () => {
        expect(runNotificationChannel({ browserPermission: "granted", documentHidden: false, native: false })).toBe("none");
        expect(runNotificationChannel({ browserPermission: "granted", documentHidden: true, native: false })).toBe("browser");
    });

    it("uses the native shell instead of the browser API when running inside it", () => {
        expect(runNotificationChannel({ browserPermission: "denied", documentHidden: true, native: true })).toBe("native");
    });

    it("stays silent unless the browser has granted permission", () => {
        for (const browserPermission of ["default", "denied", "unsupported"] as const) {
            expect(runNotificationChannel({ browserPermission, documentHidden: true, native: false })).toBe("none");
        }
    });
});

describe("announceRunFinished", () => {
    const notifyNative = vi.fn();

    const announce = async (hidden: boolean) => {
        vi.resetModules();
        vi.doMock("@/lib/native/bridge", () => {
            return { isNativeShell: () => true, notifyNative };
        });
        vi.stubGlobal("document", { hidden });

        const { announceRunFinished } = await import("./run-notification");

        announceRunFinished({ path: "/workflow/w1", tag: "w1", title: "Workflow run finished" });
    };

    afterEach(() => {
        notifyNative.mockClear();
        vi.unstubAllGlobals();
        vi.doUnmock("@/lib/native/bridge");
    });

    it("tells the native shell which page a click opens when the page is hidden", async () => {
        await announce(true);

        expect(notifyNative).toHaveBeenCalledExactlyOnceWith({ path: "/workflow/w1", title: "Workflow run finished" });
    });

    it("says nothing to the native shell while the page is visible", async () => {
        await announce(false);

        expect(notifyNative).not.toHaveBeenCalled();
    });
});
