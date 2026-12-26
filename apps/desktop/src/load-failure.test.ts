import { describe, expect, it, vi } from "vitest";

import { reportLoadFailure } from "./load-failure";

describe("reportLoadFailure", () => {
    it("tells a failed load to the report, and leaves no rejection behind", async () => {
        const report = vi.fn();
        const unhandled = vi.fn();

        process.on("unhandledRejection", unhandled);

        try {
            reportLoadFailure(Promise.reject(new Error("ERR_FILE_NOT_FOUND")), "the settings page", report);
            await new Promise((resolve) => {
                setImmediate(resolve);
            });
        } finally {
            process.off("unhandledRejection", unhandled);
        }

        expect(report).toHaveBeenCalledWith("[desktop] the settings page did not load: ERR_FILE_NOT_FOUND");
        expect(unhandled).not.toHaveBeenCalled();
    });

    it("says nothing for a load that worked", async () => {
        const report = vi.fn();

        reportLoadFailure(Promise.resolve(), "the settings page", report);
        await Promise.resolve();

        expect(report).not.toHaveBeenCalled();
    });
});
