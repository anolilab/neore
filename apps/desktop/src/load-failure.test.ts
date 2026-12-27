import { describe, expect, it, vi } from "vitest";

import { reportLoadFailure } from "./load-failure";

describe("reportLoadFailure", () => {
    it("tells a failed load to the report, and leaves no rejection behind", async () => {
        const report = vi.fn();
        const unhandled = vi.fn();
        const failure = Object.assign(new Error("ERR_FILE_NOT_FOUND (-6) loading 'file:///app/settings.html'"), { code: "ERR_FILE_NOT_FOUND", errno: -6 });

        process.on("unhandledRejection", unhandled);

        try {
            reportLoadFailure(Promise.reject(failure), "the settings page", report);
            await new Promise((resolve) => {
                setImmediate(resolve);
            });
        } finally {
            process.off("unhandledRejection", unhandled);
        }

        expect(report).toHaveBeenCalledWith("[desktop] the settings page did not load: ERR_FILE_NOT_FOUND (-6)");
        expect(unhandled).not.toHaveBeenCalled();
    });

    it("leaves the address out of what it says, since an address can hold a sign-in", async () => {
        const report = vi.fn();

        reportLoadFailure(Promise.reject(new Error("ERR_FAILED (-2) loading 'https://app.example/cb?code=secret#token=secret'")), "the page", report);
        await new Promise((resolve) => {
            setImmediate(resolve);
        });

        expect(report).toHaveBeenCalledWith("[desktop] the page did not load: an error");
        expect(String(report.mock.calls[0]?.[0])).not.toContain("secret");
    });

    it("says nothing for a load that worked", async () => {
        const report = vi.fn();

        reportLoadFailure(Promise.resolve(), "the settings page", report);
        await Promise.resolve();

        expect(report).not.toHaveBeenCalled();
    });
});
