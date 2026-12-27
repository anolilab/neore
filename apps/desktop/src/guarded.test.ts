import { describe, expect, it, vi } from "vitest";

import { guarded } from "./guarded";

const settle = async (): Promise<void> => {
    await new Promise((resolve) => {
        setImmediate(resolve);
    });
};

describe("guarded", () => {
    it("gives a failure and the call's arguments to onError instead of rejecting", async () => {
        const failure = new Error("boom");
        const onError = vi.fn();
        const unhandled = vi.fn();

        process.on("unhandledRejection", unhandled);

        try {
            guarded(async (_name: string) => {
                throw failure;
            }, onError)("a");
            await settle();
        } finally {
            process.off("unhandledRejection", unhandled);
        }

        expect(onError).toHaveBeenCalledWith(failure, "a");
        expect(unhandled).not.toHaveBeenCalled();
    });

    it("logs a failure by default", async () => {
        const log = vi.spyOn(console, "error").mockImplementation(() => undefined);

        guarded(async () => {
            throw new Error("boom");
        })();
        await settle();

        expect(log).toHaveBeenCalledWith("[desktop] a handler failed: boom");
        log.mockRestore();
    });

    it("passes the arguments on and returns nothing", async () => {
        const handler = vi.fn(async (_a: number, _b: number) => 7);

        expect(guarded(handler)(1, 2)).toBeUndefined();
        await settle();

        expect(handler).toHaveBeenCalledWith(1, 2);
    });
});
