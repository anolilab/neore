import { describe, expect, it, vi } from "vitest";

import type { AgentProcess } from "./process";
import { withSudoSession } from "./sudo-session";
import type { SpawnPlan } from "./types";

const plan = (env: Record<string, string>): SpawnPlan => ({ args: [], command: "agent", cwd: "/work", env }) as unknown as SpawnPlan;

const running = (): { child: AgentProcess; exit: () => void } => {
    let exit = (): void => undefined;
    // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the compile target predates it
    const gone = new Promise<void>((resolve) => {
        exit = resolve;
    });

    // What the agent left running is still ending: the session does not wait for that.
    return { child: { exited: new Promise(() => {}), gone, pid: 42 } as unknown as AgentProcess, exit: () => exit() };
};

describe(withSudoSession, () => {
    it("names the agent's process at once, and ends its session once that is gone and not before", async () => {
        const sudoSessionEnded = vi.fn();
        const sudoSessionStarted = vi.fn();
        const { child, exit } = running();
        const spawn = withSudoSession(() => child, { sudoSessionEnded, sudoSessionStarted });

        expect(spawn(plan({ NEORE_SUDO_SESSION: "abc" }), "codex")).toBe(child);
        expect(sudoSessionStarted).toHaveBeenCalledExactlyOnceWith("abc", 42);

        await Promise.resolve();

        expect(sudoSessionEnded).not.toHaveBeenCalled();

        exit();
        await vi.waitFor(() => expect(sudoSessionEnded).toHaveBeenCalledWith("abc"));
        expect(sudoSessionEnded).toHaveBeenCalledTimes(1);
    });

    it("ends the session of an agent that did not start", () => {
        const sudoSessionEnded = vi.fn();
        const sudoSessionStarted = vi.fn();
        const spawn = withSudoSession(
            () => {
                throw new Error("no such program");
            },
            { sudoSessionEnded, sudoSessionStarted },
        );

        expect(() => spawn(plan({ NEORE_SUDO_SESSION: "abc" }), "codex")).toThrow("no such program");
        expect(sudoSessionEnded).toHaveBeenCalledWith("abc");
        expect(sudoSessionStarted).not.toHaveBeenCalled();
    });

    it("has nothing to end for an agent with no session", async () => {
        const sudoSessionEnded = vi.fn();
        const sudoSessionStarted = vi.fn();
        const { child, exit } = running();

        withSudoSession(() => child, { sudoSessionEnded, sudoSessionStarted })(plan({}), "codex");
        exit();
        await child.gone;
        await Promise.resolve();

        expect(sudoSessionEnded).not.toHaveBeenCalled();
        expect(sudoSessionStarted).not.toHaveBeenCalled();
    });
});
