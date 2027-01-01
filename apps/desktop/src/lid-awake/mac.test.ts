import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { MacSystem } from "./mac";
import { createMacLid, WATCHDOG } from "./mac";

/** The random part of a file's name. */
const RANDOM_PART = /-[\da-f-]{36}$|-may-be-off$/u;

let folder: string;

beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), "neore-lid "));
});

afterEach(() => {
    rmSync(folder, { force: true, recursive: true });
});

/** Never the real `pmset` or `osascript`: every command is answered here. */
const fakeSystem = ({ accepts = true, disabled = false } = {}) => {
    const state = { disabled };
    const system = {
        pid: 42,
        run: vi.fn(async (command: string, args: string[]) => {
            if (command === "/usr/bin/pmset") {
                return ` SleepDisabled\t\t${state.disabled ? "1" : "0"}\n`;
            }

            if (!accepts) {
                throw new Error("User canceled. (-128)");
            }

            if (args.some((argument) => argument.includes("disablesleep 0"))) {
                state.disabled = false;
            }

            return "";
        }),
        wait: vi.fn(async () => {}),
    } satisfies MacSystem;
    const prompts = (): string[][] => system.run.mock.calls.filter(([command]) => command === "/usr/bin/osascript").map(([, args]) => args);

    return { prompts, state, system };
};

const soon = (): number => Date.now() + 60_000;
/** The kinds of file in the folder: each name up to its random part. */
const names = (): string[] =>
    readdirSync(folder)
        .map((name) => name.replace(RANDOM_PART, ""))
        .toSorted((a, b) => a.localeCompare(b));

describe(createMacLid, () => {
    it("asks the system once at switch-on and then only writes and removes its own file", async () => {
        const { prompts, system } = fakeSystem();
        const lid = createMacLid(folder, system);

        const until = soon();

        await lid.arm(until);

        expect(prompts()).toHaveLength(1);
        expect(prompts()[0]?.slice(-6, -5)).toStrictEqual([WATCHDOG]);
        expect(prompts()[0]?.slice(-5, -4)).toStrictEqual(["42"]);
        expect(prompts()[0]?.slice(-2)).toStrictEqual([String(Math.floor(until / 1000)), "5"]);

        lid.hold(true, soon());

        expect(names()).toStrictEqual(["on", "running", "sleep"]);

        lid.hold(false, soon());

        expect(names()).toStrictEqual(["on", "sleep"]);

        lid.disarm();

        expect(names()).toStrictEqual(["sleep"]);
        expect(prompts()).toHaveLength(1);
    });

    it("leaves nothing behind when the prompt is not accepted", async () => {
        const { system } = fakeSystem({ accepts: false });

        await expect(createMacLid(folder, system).arm(soon())).rejects.toThrow("not accepted");

        expect(readdirSync(folder)).toStrictEqual([]);
    });

    it("leaves a Mac alone whose sleep the person switched off", async () => {
        const { prompts, system } = fakeSystem({ disabled: true });

        await expect(createMacLid(folder, system).arm(soon())).rejects.toThrow("already switched off");

        expect(prompts()).toHaveLength(0);
    });

    it("asks at the next start to restore a setting that was left behind", async () => {
        const { prompts, state, system } = fakeSystem({ disabled: true });

        writeFileSync(path.join(folder, "sleep-may-be-off"), "");
        await createMacLid(folder, system).restoreLeftover?.();

        expect(system.wait).toHaveBeenCalled();
        expect(prompts()).toHaveLength(1);
        expect(state.disabled).toBe(false);
        expect(readdirSync(folder)).toStrictEqual([]);
    });

    it("keeps asking at later starts while the prompt is refused", async () => {
        const { system } = fakeSystem({ accepts: false, disabled: true });

        writeFileSync(path.join(folder, "sleep-may-be-off"), "");

        await expect(createMacLid(folder, system).restoreLeftover?.()).rejects.toThrow("canceled");
        expect(existsSync(path.join(folder, "sleep-may-be-off"))).toBe(true);
    });

    it.each([
        ["there is no marker", false, true],
        ["sleep was already given back", true, false],
    ])("asks nothing at the start when %s", async (_name, marked, disabled) => {
        const { prompts, system } = fakeSystem({ disabled });

        if (marked) {
            writeFileSync(path.join(folder, "sleep-may-be-off"), "");
        }

        await createMacLid(folder, system).restoreLeftover?.();

        expect(prompts()).toHaveLength(0);
        expect(readdirSync(folder)).toStrictEqual([]);
    });
});

/** The root script itself, run by the real shell with stand-ins for the three system tools it reads and writes with. */
describe.runIf(process.platform !== "win32")("the watchdog script", () => {
    let children: ChildProcess[] = [];

    const file = (name: string): string => path.join(folder, name);
    const read = (name: string): string => (existsSync(file(name)) ? readFileSync(file(name), "utf8") : "");

    const tool = (name: string, body: string): void => {
        writeFileSync(file(name), `#!/bin/sh\n${body}\n`);
        chmodSync(file(name), 0o755);
    };

    beforeEach(() => {
        writeFileSync(file("disabled"), "0");
        writeFileSync(file("source"), "AC Power");
        writeFileSync(file("lid"), "No");
        tool(
            "pmset",
            [
                'case "$*" in',
                `"-g") echo " SleepDisabled  $(cat '${file("disabled")}')" ;;`,
                `"-g ps") echo "Now drawing from '$(cat '${file("source")}')'" ;;`,
                `"-a disablesleep "*) printf '%s' "$3" > '${file("disabled")}'; echo "$3" >> '${file("calls")}' ;;`,
                `"sleepnow") echo sleepnow >> '${file("calls")}' ;;`,
                "esac",
            ].join("\n"),
        );
        tool("ioreg", `echo "\\"AppleClamshellState\\" = $(cat '${file("lid")}')"\necho '"AppleClamshellCausesSleep" = Yes'`);
        writeFileSync(file("on"), "");
    });

    afterEach(() => {
        for (const child of children) {
            child.kill("SIGKILL");
        }

        children = [];
    });

    const app = (): ChildProcess => {
        const child = spawn("/bin/sleep", ["30"]);

        children.push(child);

        return child;
    };

    const watch = (pid: number, seconds = 30): ChildProcess => {
        // The stand-ins come first: the script's own list of folders has none of them.
        const script = WATCHDOG.split("PATH=/usr/bin:/bin:/usr/sbin").join(`PATH='${folder}':/usr/bin:/bin`);
        const end = Math.floor(Date.now() / 1000) + seconds;
        const child = spawn("/bin/sh", ["-c", script, "neore-lid", String(pid), file("on"), file("running"), String(end), "0.05"]);

        children.push(child);

        return child;
    };

    const becomes = async (name: string, value: string): Promise<void> => {
        await vi.waitFor(
            () => {
                expect(read(name).trim()).toBe(value);
            },
            { interval: 20, timeout: 5000 },
        );
    };

    it("switches sleep off only while a run is in progress on mains", async () => {
        watch(app().pid as number);
        writeFileSync(file("running"), "");
        await becomes("disabled", "1");

        writeFileSync(file("source"), "Battery Power");
        await becomes("disabled", "0");

        writeFileSync(file("source"), "AC Power");
        await becomes("disabled", "1");

        rmSync(file("running"));
        await becomes("disabled", "0");

        // The lid is open: nothing is put to sleep.
        expect(read("calls")).not.toContain("sleepnow");
    });

    it.each(["the app dies", "the switch goes off", "the limit passes"])("gives sleep back and ends when %s", async (how) => {
        const shell = app();

        writeFileSync(file("running"), "");
        writeFileSync(file("lid"), "Yes");

        const watchdog = watch(shell.pid as number, how === "the limit passes" ? 2 : 30);
        const ended = once(watchdog, "exit");

        await becomes("disabled", "1");

        if (how === "the app dies") {
            shell.kill("SIGKILL");
        } else if (how === "the switch goes off") {
            rmSync(file("on"));
        }

        await ended;

        expect(read("disabled")).toBe("0");
        // The lid is shut, so the Mac is put to sleep where shutting it should have.
        expect(read("calls")).toContain("sleepnow");
    });

    it("gives sleep back when it is ended itself, without putting a shutting-down Mac to sleep", async () => {
        writeFileSync(file("running"), "");
        writeFileSync(file("lid"), "Yes");

        const watchdog = watch(app().pid as number);
        const ended = once(watchdog, "exit");

        await becomes("disabled", "1");
        watchdog.kill("SIGTERM");
        await ended;

        expect(read("disabled")).toBe("0");
        expect(read("calls")).not.toContain("sleepnow");
    });

    it("never takes over, and so never gives back, a setting the person switched off", async () => {
        writeFileSync(file("disabled"), "1");
        writeFileSync(file("running"), "");

        const shell = app();
        const ended = once(watch(shell.pid as number), "exit");

        await new Promise((resolve) => {
            setTimeout(resolve, 300);
        });
        shell.kill("SIGKILL");
        await ended;

        expect(read("disabled")).toBe("1");
        expect(read("calls")).toBe("");
    });
});
