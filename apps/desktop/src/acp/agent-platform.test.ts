/**
 * Windows is a per-agent fact: Neore's own agent runs there (a real executable that holds its own tree in a Job Object),
 * every other agent stays unsupported. The decision is made on the plan, so it is tested here on every platform.
 */
import { describe, expect, it } from "vitest";

import { agentSupported, isFirstPartyAgent, requireSupported, UNSUPPORTED_ON_WINDOWS } from "./agent-platform";

describe("which agents run on Windows", () => {
    const own = (command: string) => {
        return { args: ["agent"], command };
    };

    it("knows Neore's own agent by its binary and its one argument", () => {
        expect(isFirstPartyAgent(own("@neore-host"))).toBe(true);
        expect(isFirstPartyAgent(own(String.raw`C:\Program Files\Neore\resources\neore-host\neore-host-x86_64-pc-windows-msvc.exe`))).toBe(false);
        expect(isFirstPartyAgent(own(String.raw`C:\Program Files\Neore\neore-host.exe`))).toBe(true);
        expect(isFirstPartyAgent(own("/opt/neore/neore-host"))).toBe(true);
        expect(isFirstPartyAgent(own("NEORE-HOST.EXE"))).toBe(true);
    });

    it("refuses the same binary with any other arguments, and any other program", () => {
        expect(isFirstPartyAgent({ args: [], command: "neore-host.exe" })).toBe(false);
        expect(isFirstPartyAgent({ args: ["agent", "--x"], command: "neore-host.exe" })).toBe(false);
        expect(isFirstPartyAgent({ args: ["--stdio"], command: "neore-host.exe" })).toBe(false);
        expect(isFirstPartyAgent(own("claude.cmd"))).toBe(false);
        expect(isFirstPartyAgent(own("not-neore-host.exe"))).toBe(false);
    });

    it("is supported everywhere off Windows, and on Windows only for Neore's own agent", () => {
        const other = { args: [], command: "claude.cmd" };

        for (const platform of ["darwin", "linux"] as const) {
            expect(agentSupported(other, platform)).toBe(true);
        }

        expect(agentSupported(other, "win32")).toBe(false);
        expect(agentSupported(own("neore-host.exe"), "win32")).toBe(true);
    });
});

describe("the one refusal", () => {
    it("words an unsupported agent the same wherever it is raised, and lets the rest through", () => {
        expect(() => {
            requireSupported({ args: [], command: "claude.cmd" }, "win32");
        }).toThrow(UNSUPPORTED_ON_WINDOWS);
        expect(() => {
            requireSupported({ args: ["agent"], command: "neore-host.exe" }, "win32");
        }).not.toThrow();
        expect(() => {
            requireSupported({ args: [], command: "claude" }, "linux");
        }).not.toThrow();
    });
});
