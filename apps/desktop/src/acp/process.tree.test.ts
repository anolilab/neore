/**
 * How a Windows stop ends an agent: the end of its input, then `taskkill`, then a kill, each bounded, and a warning (never a
 * hang) for an agent that survives all three. Run on every platform with a stand-in for the child.
 */
import type { ChildProcess } from "node:child_process";

import { describe, expect, it, vi } from "vitest";

import { taskkillArguments, taskkillPath, windowsTree } from "./process";

/** A child that ends when `endsOn` happens (`input`, `taskkill`, `kill`) or never (`undefined`). */
const agent = (endsOn: "input" | "kill" | "taskkill" | undefined) => {
    let end: () => void = () => {};
    const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
        end = () => {
            resolve({ code: 0, signal: null });
        };
    });
    const calls: string[] = [];
    const child = {
        kill: () => {
            calls.push("kill");

            if (endsOn === "kill") {
                end();
            }

            return true;
        },
        pid: 4242,
        stdin: {
            end: () => {
                calls.push("input");

                if (endsOn === "input") {
                    end();
                }
            },
        },
    } as unknown as ChildProcess;

    return { calls, child, end, exited };
};

const quick = { graceMs: 10, killWaitMs: 10 };

describe("a Windows stop", () => {
    it("ends at the end of the agent's input when the agent obeys it, and runs nothing else", async () => {
        const killer = vi.fn(async (_pid: number) => {});
        const { calls, child, exited } = agent("input");

        await windowsTree({ ...quick, taskkill: killer }).stop(child, exited);

        expect(calls).toEqual(["input"]);
        expect(killer).not.toHaveBeenCalled();
    });

    it("falls back to taskkill, then to a kill of the agent, and gives up with a warning rather than waiting forever", async () => {
        const warn = vi.fn();
        const killer = vi.fn(async (_pid: number) => {});
        const one = agent("taskkill");
        const tree = windowsTree({
            ...quick,
            taskkill: async (pid) => {
                await killer(pid);
                one.end();
            },
            warn,
        });

        await tree.stop(one.child, one.exited);
        expect(killer).toHaveBeenCalledWith(4242);
        expect(one.calls).toEqual(["input"]);
        expect(warn).not.toHaveBeenCalled();

        // An agent that ignores its input, and a taskkill that fails: the kill of the process ends it.
        const failing = agent("kill");

        await windowsTree({
            ...quick,
            taskkill: async () => {
                throw new Error("taskkill could not run");
            },
        }).stop(failing.child, failing.exited);
        expect(failing.calls).toEqual(["input", "kill"]);

        // An agent nothing ends, and a taskkill that never returns: the stop still returns, and says so.
        const stuck = agent(undefined);

        await windowsTree({ ...quick, taskkill: async () => await new Promise<void>(() => {}), warn }).stop(stuck.child, stuck.exited);
        expect(stuck.calls).toEqual(["input", "kill"]);
        expect(warn).toHaveBeenCalledOnce();
        expect(String(warn.mock.calls[0]?.[0])).toContain("4242");
    });

    it("kills the agent itself when the app quits, and starts nothing", () => {
        const { calls, child } = agent(undefined);

        windowsTree(quick).killNow(child);
        expect(calls).toEqual(["kill"]);
    });

    it("runs taskkill from System32 by its absolute path, with the tree and force flags", () => {
        expect(taskkillPath({ SystemRoot: String.raw`D:\Win` })).toBe(String.raw`D:\Win\System32\taskkill.exe`);
        expect(taskkillPath({})).toBe(String.raw`C:\Windows\System32\taskkill.exe`);
        expect(taskkillArguments(4242)).toEqual(["/T", "/F", "/PID", "4242"]);
    });
});
