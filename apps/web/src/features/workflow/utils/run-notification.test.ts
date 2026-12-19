import { describe, expect, it, vi } from "vitest";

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
    it("tells the native shell which page a click opens, only for a hidden page", async () => {
        const notifyNative = vi.fn();

        vi.resetModules();
        vi.doMock("@/lib/native/bridge", () => {
            return { isNativeShell: () => true, notifyNative };
        });
        vi.stubGlobal("document", { hidden: true });

        const { announceRunFinished } = await import("./run-notification");

        announceRunFinished({ path: "/workflow/w1", tag: "w1", title: "Workflow run finished" });

        expect(notifyNative).toHaveBeenCalledExactlyOnceWith({ path: "/workflow/w1", title: "Workflow run finished" });

        vi.unstubAllGlobals();
        vi.doUnmock("@/lib/native/bridge");
    });
});
