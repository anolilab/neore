import { describe, expect, it, vi } from "vitest";

import { readSkills } from "./skill-reader";

const fakeContext = () => {
    const findFirst = vi.fn(async () => null);

    return { context: { db: { skills: { findFirst } } } as never, findFirst };
};

describe("readSkills", () => {
    it("reads from the default replica unless asked for the primary", async () => {
        const { context, findFirst } = fakeContext();

        await readSkills(context, ["a"]);

        expect(findFirst).toHaveBeenCalledWith({ where: { _id: "a" } });
    });

    it("passes consistency primary through to the read", async () => {
        const { context, findFirst } = fakeContext();

        await readSkills(context, ["a"], { consistency: "primary" });

        expect(findFirst).toHaveBeenCalledWith({ consistency: "primary", where: { _id: "a" } });
    });
});
