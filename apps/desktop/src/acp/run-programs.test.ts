import { describe, expect, it, vi } from "vitest";

import type { ProcessUsage } from "../device/usage/spent";
import { RunPrograms } from "./run-programs";

const program = (pid: number, ppid: number, more: Partial<ProcessUsage> = {}): ProcessUsage => {
    return { group: pid, hasEnded: false, name: "node", pid, ppid, servesEveryone: false, started: pid * 10, ...more };
};

const AGENT = program(100, 1);
const HELPER = program(101, 100);

/** What runs under the agent now, as the reader tells it. */
const setup = (...tables: ProcessUsage[][]) => {
    const read = vi.fn(async () => tables.shift() ?? []);

    return { programs: new RunPrograms(read), read };
};

describe("what an agent started during a run", () => {
    it("is nothing while only what was there before still runs", async () => {
        const { programs } = setup([AGENT, HELPER], [AGENT, HELPER, program(500, 1)]);

        await programs.note("s1", [100]);
        // The one beside the agent's tree is no program of its.
        await expect(programs.hasNew("s1", [100])).resolves.toBe(false);
    });

    it("is a program that came since, however deep, also one with a number that was used before", async () => {
        const { programs } = setup([AGENT, HELPER], [AGENT, HELPER, program(102, 101)], [AGENT, program(101, 100, { started: 5 })]);

        await programs.note("s1", [100]);
        await expect(programs.hasNew("s1", [100])).resolves.toBe(true);
        await expect(programs.hasNew("s1", [100])).resolves.toBe(true);
    });

    it("is no program that has ended and waits to be asked how", async () => {
        const { programs } = setup([AGENT], [AGENT, program(102, 100, { hasEnded: true })]);

        await programs.note("s1", [100]);
        await expect(programs.hasNew("s1", [100])).resolves.toBe(false);
    });

    it("may be there wherever nobody can tell: no reader, no first look, a look that fails", async () => {
        const none = new RunPrograms(undefined);
        const failing = new RunPrograms(vi.fn().mockRejectedValue(new Error("slow")));
        const { programs } = setup([AGENT]);

        await none.note("s1", [100]);
        await failing.note("s1", [100]);

        await expect(none.hasNew("s1", [100])).resolves.toBe(true);
        await expect(failing.hasNew("s1", [100])).resolves.toBe(true);
        await expect(programs.hasNew("s1", [100])).resolves.toBe(true);
    });
});
