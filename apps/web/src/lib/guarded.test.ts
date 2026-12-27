import { describe, expect, it, vi } from "vitest";

import { guarded } from "./guarded";

const settle = async (): Promise<void> => {
    await new Promise((resolve) => {
        setTimeout(resolve, 0);
    });
};

describe("guarded", () => {
    it("gives a failure to onError, with nothing left rejected", async () => {
        const failure = new Error("boom");
        const onError = vi.fn();

        guarded(async (_name: string) => {
            throw failure;
        }, onError)("a");
        await settle();

        expect(onError).toHaveBeenCalledWith(failure);
    });

    it("logs a failure by default, and passes the arguments on", async () => {
        const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
        const handler = vi.fn(async (_a: number) => {
            throw new Error("boom");
        });

        expect(guarded(handler)(1)).toBeUndefined();
        await settle();

        expect(handler).toHaveBeenCalledWith(1);
        expect(log).toHaveBeenCalledOnce();
        log.mockRestore();
    });
});
