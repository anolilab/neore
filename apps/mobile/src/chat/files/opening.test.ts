import { describe, expect, it, vi } from "vitest";

import { createOpening } from "./opening";

describe(createOpening, () => {
    it("runs one at a time, tells its readers, and is free again after a failure", async () => {
        const opening = createOpening();
        const listener = vi.fn<() => void>();
        const second = vi.fn<() => Promise<string>>();
        const { promise, reject } = Promise.withResolvers<string>();

        opening.subscribe(listener);

        const first = opening.run(async () => await promise);

        expect(opening.isOpening()).toBe(true);
        await expect(opening.run(second)).resolves.toBeUndefined();
        expect(second).not.toHaveBeenCalled();

        reject(new Error("gone"));

        await expect(first).rejects.toThrow("gone");
        expect(opening.isOpening()).toBe(false);
        expect(listener).toHaveBeenCalledTimes(2);
    });
});
