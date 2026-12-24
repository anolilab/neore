import { describe, expect, it } from "vitest";

import { agentAdvertisesFork, hostForkRefusal } from "./host-fork-command";

const READY = { busy: false, hasFinishedTurn: true, hasText: false, starting: false, supported: true };

describe(agentAdvertisesFork, () => {
    it("finds a command of the agent's own named fork, whatever its case", () => {
        expect(agentAdvertisesFork([{ name: "compact" }, { name: "fork" }])).toBe(true);
        expect(agentAdvertisesFork([{ name: "Fork" }])).toBe(true);
    });

    it("finds none among other commands, nor in an empty list", () => {
        expect(agentAdvertisesFork([{ name: "forks" }, { name: "pork" }])).toBe(false);
        expect(agentAdvertisesFork([])).toBe(false);
    });
});

describe(hostForkRefusal, () => {
    it("lets a fork through once the agent supports it, a turn has ended and nothing is running", () => {
        expect(hostForkRefusal(READY)).toBeUndefined();
    });

    it.each([
        ["an agent that cannot fork", { supported: false }, "unsupported"],
        ["text after the command", { hasText: true }, "has_text"],
        ["an agent that is starting", { starting: true }, "starting"],
        ["a turn that runs, or a send in flight", { busy: true }, "busy"],
        ["a session with no finished turn", { hasFinishedTurn: false }, "no_reply"],
    ])("refuses %s", (_label: string, overrides: Partial<typeof READY>, refusal: string) => {
        expect(hostForkRefusal({ ...READY, ...overrides })).toBe(refusal);
    });

    it("names an agent that cannot fork before anything else, and a start before a running turn", () => {
        expect(hostForkRefusal({ busy: true, hasFinishedTurn: false, hasText: true, starting: true, supported: false })).toBe("unsupported");
        expect(hostForkRefusal({ ...READY, busy: true, starting: true })).toBe("starting");
    });
});
