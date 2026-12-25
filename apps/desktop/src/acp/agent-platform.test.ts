/**
 * Windows is a per-agent fact: Neore's own agent runs there (a real executable that holds its own tree in a Job Object),
 * every other agent stays unsupported. The decision is the core's flag (`first_party` on the saved command and arguments),
 * read from a plan or from an agent of the core's view; nothing here compares a command, so it is tested on every platform.
 */
import { describe, expect, it } from "vitest";

import { agentSupported, isFirstPartyAgent, requireSupported, UNSUPPORTED_ON_WINDOWS } from "./agent-platform";

describe("which agents run on Windows", () => {
    const own = { firstParty: true };
    const other = { firstParty: false };

    it("takes the core's flag and nothing else for Neore's own agent", () => {
        expect(isFirstPartyAgent(own)).toBe(true);
        expect(isFirstPartyAgent(other)).toBe(false);
        // The command and the arguments are not looked at: a program that is merely called `neore-host` is not it.
        expect(isFirstPartyAgent({ args: ["agent"], command: "neore-host.exe", firstParty: false } as { firstParty: boolean })).toBe(false);
        expect(isFirstPartyAgent({ args: ["claude"], command: "claude.cmd", firstParty: true } as { firstParty: boolean })).toBe(true);
    });

    it("is supported everywhere off Windows, and on Windows only for Neore's own agent", () => {
        for (const platform of ["darwin", "linux"] as const) {
            expect(agentSupported(other, platform)).toBe(true);
        }

        expect(agentSupported(other, "win32")).toBe(false);
        expect(agentSupported(own, "win32")).toBe(true);
    });
});

describe("the one refusal", () => {
    it("words an unsupported agent the same wherever it is raised, and lets the rest through", () => {
        expect(() => {
            requireSupported({ firstParty: false }, "win32");
        }).toThrow(UNSUPPORTED_ON_WINDOWS);
        expect(() => {
            requireSupported({ firstParty: true }, "win32");
        }).not.toThrow();
        expect(() => {
            requireSupported({ firstParty: false }, "linux");
        }).not.toThrow();
    });
});
