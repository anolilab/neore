import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { MacSystem } from "./mac";
import { createMacLid, macSystem, WATCHDOG } from "./mac";

let folder: string;

beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), "neore-lid "));
});

afterEach(() => {
    vi.useRealTimers();
    rmSync(folder, { force: true, maxRetries: 3, recursive: true });
});

const MARKER = "sleep-may-be-off";
const mark = (): void => writeFileSync(path.join(folder, MARKER), "");
const isMarked = (): boolean => existsSync(path.join(folder, MARKER));

/** The kinds of file in the folder: each name up to its first dash. */
const names = (): string[] =>
    readdirSync(folder)
        .map((name) => name.split("-", 1).join(""))
        .toSorted((a, b) => a.localeCompare(b));

/** Never the real `pmset`, `ioreg`, `ps` or `osascript`: every command is answered here. */
const fakeSystem = ({ disabled = false, hasLid = true } = {}) => {
    const state = {
        /** What `osascript` does: run, be cancelled, fail, or run without the setting changing. */
        answer: "accept" as "accept" | "cancel" | "fail" | "no-effect",
        disabled,
        /** The command lines `ps` lists. */
        processes: "",
    };
    const system = {
        pid: 42,
        run: vi.fn(async (command: string, args: string[]) => {
            if (command === "/usr/bin/pmset") {
                return ` SleepDisabled\t\t${state.disabled ? "1" : "0"}\n`;
            }

            if (command === "/usr/sbin/ioreg") {
                return `"SleepDisabled" = ${state.disabled ? "Yes" : "No"}\n${hasLid ? '"AppleClamshellState" = No\n' : ""}`;
            }

            if (command === "/bin/ps") {
                return state.processes;
            }

            if (state.answer === "cancel") {
                throw new Error("execution error: User canceled. (-128)");
            }

            if (state.answer === "fail") {
                throw new Error("execution error: something else (-10004)");
            }

            if (state.answer === "accept" && args.some((argument) => argument.includes("disablesleep 0"))) {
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

        lid.hold(true, until);

        expect(names()).toStrictEqual(["on", "running", "sleep"]);

        lid.hold(false, until);

        expect(names()).toStrictEqual(["on", "sleep"]);

        lid.disarm();

        expect(names()).toStrictEqual(["sleep"]);
        expect(prompts()).toHaveLength(1);
    });

    it("starts the root script in an empty environment", async () => {
        const { prompts, system } = fakeSystem();

        await createMacLid(folder, system).arm(soon());

        expect(prompts()[0]?.some((line) => line.includes('"/usr/bin/env -i /bin/sh -c "'))).toBe(true);
    });

    it.runIf(process.platform !== "win32")("hands a command none of the app's environment", async () => {
        vi.stubEnv("NEORE_LID_PROBE", "leak");

        await expect(macSystem.run("/usr/bin/env", [])).resolves.toBe("");

        vi.unstubAllEnvs();
    });

    it("is not switched on on a Mac without a lid", async () => {
        const { prompts, system } = fakeSystem({ hasLid: false });

        await expect(createMacLid(folder, system).arm(soon())).rejects.toThrow("no lid");
        expect(prompts()).toHaveLength(0);
    });

    it("leaves nothing behind when the prompt is not accepted", async () => {
        const { state, system } = fakeSystem();

        state.answer = "cancel";

        await expect(createMacLid(folder, system).arm(soon())).rejects.toThrow("not accepted");
        expect(readdirSync(folder)).toStrictEqual([]);
    });

    it("keeps an earlier marker when the prompt is not accepted", async () => {
        const { state, system } = fakeSystem();

        mark();
        state.answer = "cancel";

        await expect(createMacLid(folder, system).arm(soon())).rejects.toThrow("not accepted");
        expect(isMarked()).toBe(true);
    });

    it("leaves a Mac alone whose sleep the person switched off", async () => {
        const { prompts, system } = fakeSystem({ disabled: true });

        await expect(createMacLid(folder, system).arm(soon())).rejects.toThrow("already switched off");
        expect(system.wait).not.toHaveBeenCalled();
        expect(prompts()).toHaveLength(0);
    });

    it("waits for the script of the app that just quit to give sleep back", async () => {
        const { prompts, state, system } = fakeSystem({ disabled: true });

        mark();
        system.wait.mockImplementation(async () => {
            state.disabled = false;
        });

        await createMacLid(folder, system).arm(soon());

        expect(prompts()).toHaveLength(1);
    });

    it("starts no script over a setting that stays left behind, which none would end on battery", async () => {
        const { prompts, system } = fakeSystem({ disabled: true });

        mark();

        await expect(createMacLid(folder, system).arm(soon())).rejects.toThrow("already switched off");
        expect(prompts()).toHaveLength(0);
        expect(isMarked()).toBe(true);
    });

    it("says it holds only once the script runs and the kernel has sleep off", async () => {
        vi.useFakeTimers();

        const { prompts, state, system } = fakeSystem();
        const lid = createMacLid(folder, system);
        const until = soon();

        await lid.arm(until);

        state.processes = `/bin/sh -c x neore-lid 42 ${prompts()[0]?.find((argument) => argument.startsWith(folder)) ?? ""}`;

        const tick = async (): Promise<string | undefined> => {
            const answer = lid.hold(true, until);

            await vi.advanceTimersByTimeAsync(5000);

            return answer;
        };

        await expect(tick()).resolves.toContain("Waiting");
        await tick();
        await expect(tick()).resolves.toContain("did not switch system sleep off");

        state.disabled = true;
        await tick();

        await expect(tick()).resolves.toBeUndefined();

        // The script was killed: the setting it left proves no hold.
        state.processes = "";
        await tick();

        await expect(tick()).resolves.toContain("has ended");
    });

    it.each([
        ["drops the marker once the setting is seen given back", false, false],
        ["keeps the marker while sleep stays off", true, true],
    ])("%s after a switch-off", async (_name, disabled, marked) => {
        const { state, system } = fakeSystem();
        const lid = createMacLid(folder, system);

        await lid.arm(soon());
        state.disabled = disabled;
        lid.disarm();

        await vi.waitFor(() => {
            expect(system.run.mock.calls.at(-1)?.[1]).toStrictEqual(["-g"]);
        });

        expect(isMarked()).toBe(marked);
    });

    it("asks at the next start to restore a setting that was left behind", async () => {
        const { prompts, state, system } = fakeSystem({ disabled: true });

        mark();
        await createMacLid(folder, system).restoreLeftover?.();

        expect(system.wait).toHaveBeenCalled();
        expect(prompts()).toHaveLength(1);
        expect(state.disabled).toBe(false);
        expect(isMarked()).toBe(false);
    });

    it("takes Cancel for an answer, and does not ask at a later start", async () => {
        const { prompts, state, system } = fakeSystem({ disabled: true });

        mark();
        state.answer = "cancel";
        await createMacLid(folder, system).restoreLeftover?.();
        await createMacLid(folder, system).restoreLeftover?.();

        expect(prompts()).toHaveLength(1);
        expect(isMarked()).toBe(false);
    });

    it.each([
        ["the command failed", "fail" as const],
        ["the setting did not change", "no-effect" as const],
    ])("keeps asking at later starts when %s", async (_name, answer) => {
        const { state, system } = fakeSystem({ disabled: true });

        mark();
        state.answer = answer;

        await expect(createMacLid(folder, system).restoreLeftover?.()).rejects.toThrow(Error);
        expect(isMarked()).toBe(true);
    });

    it("asks nothing when the person switched on while it waited, whose hold a restore would end", async () => {
        const { prompts, state, system } = fakeSystem({ disabled: true });
        let resume: (() => void) | undefined;

        mark();
        system.wait.mockImplementationOnce(
            async () =>
                await new Promise<undefined>((resolve) => {
                    resume = () => {
                        resolve(undefined);
                    };
                }),
        );

        const lid = createMacLid(folder, system);
        const restored = lid.restoreLeftover?.();

        await vi.waitFor(() => {
            expect(resume).toBeDefined();
        });

        // The old script gave it back, the person switched on, and the new script has switched sleep off for a run.
        state.disabled = false;
        await lid.arm(soon());
        state.disabled = true;
        resume?.();
        await restored;

        expect(prompts()).toHaveLength(1);
        expect(state.disabled).toBe(true);
        expect(isMarked()).toBe(true);
    });

    it.each([
        ["there is no marker", false, true],
        ["sleep was already given back", true, false],
    ])("asks nothing at the start when %s", async (_name, marked, disabled) => {
        const { prompts, system } = fakeSystem({ disabled });

        if (marked) {
            mark();
        }

        await createMacLid(folder, system).restoreLeftover?.();

        expect(prompts()).toHaveLength(0);
        expect(readdirSync(folder)).toStrictEqual([]);
    });

    it("removes the files a crash left at the next start", async () => {
        const { system } = fakeSystem();

        writeFileSync(path.join(folder, "on-old"), "");
        writeFileSync(path.join(folder, "running-old"), "");
        await createMacLid(folder, system).restoreLeftover?.();

        expect(readdirSync(folder)).toStrictEqual([]);
    });
});

/** The root script itself, run by the real shell with stand-ins for the system tools it reads and writes with. */
describe.runIf(process.platform !== "win32")("the watchdog script", () => {
    let children: ChildProcess[] = [];

    const file = (name: string): string => path.join(folder, name);
    const read = (name: string): string => (existsSync(file(name)) ? readFileSync(file(name), "utf8").trim() : "");
    const put = (name: string, value = ""): void => writeFileSync(file(name), value);
    const calls = (): string[] => read("calls").split("\n").filter(Boolean);

    const tool = (name: string, body: string[]): void => {
        writeFileSync(file(name), ["#!/bin/sh", `cd '${folder}' || exit 1`, ...body, ""].join("\n"));
        chmodSync(file(name), 0o755);
    };

    beforeEach(() => {
        put("disabled", "0");
        put("source", "AC Power");
        put("lid", "No");
        put("kernel", "0");
        // Like the real one: a write is a preference, which may fail while it still exits 0. The kernel hears of it later.
        tool("pmset", [
            'case "$*" in',
            String.raw`"-g") printf 'System-wide power settings:\n SleepDisabled\t\t%s\n' "$(cat disabled)" ;;`,
            `"-g ps") echo "Now drawing from '$(cat source)'" ;;`,
            '"-a disablesleep "*)',
            '    echo "write $3" >> calls',
            `    if [ -f refuses ]; then echo "'pmset' failed to set the value."; exit 0; fi`,
            "    cp disabled kernel",
            '    printf %s "$3" > disabled',
            "    if [ -f lag ]; then cp lag left; else cp disabled kernel; fi",
            // The signal arrives while the write runs.
            '    if [ -f term ] && [ "$3" = 1 ]; then kill -TERM "$PPID"; fi ;;',
            '"sleepnow")',
            '    if [ "$(cat kernel)" = 1 ]; then echo refused >> calls; exit 71; fi',
            "    if [ -f busy ]; then rm busy; echo refused >> calls; exit 71; fi",
            "    echo sleepnow >> calls ;;",
            "esac",
        ]);
        // The kernel follows the preference after `left` more looks at it.
        tool("ioreg", [
            "left=$(cat left 2>/dev/null || echo 0)",
            'if [ "$left" -gt 0 ]; then echo $((left - 1)) > left; else cp disabled kernel; fi',
            'word() { if [ "$1" = 1 ]; then echo Yes; else echo No; fi; }',
            String.raw`echo "\"SleepDisabled\" = $(word "$(cat kernel)")"`,
            String.raw`echo "\"AppleClamshellState\" = $(cat lid)"`,
            `echo '"AppleClamshellCausesSleep" = Yes'`,
        ]);
        tool("ps", ["if [ -f reused ]; then echo another; exit 0; fi", 'exec /bin/ps "$@"']);
        put("on");
    });

    // Killing a shell leaves the command it was running, which still writes into the folder while that is removed. Every
    // process is started as the leader of a group of its own, and the whole group is ended.
    afterEach(async () => {
        await Promise.all(
            children.map(async (child) => {
                const ended = child.exitCode === null && child.signalCode === null ? once(child, "exit") : undefined;

                try {
                    process.kill(-(child.pid as number), "SIGKILL");
                } catch {
                    // Nothing of the group is left.
                }

                await ended;
            }),
        );

        children = [];
    });

    const app = (): ChildProcess => {
        const child = spawn("/bin/sleep", ["30"], { detached: true });

        children.push(child);

        return child;
    };

    const watch = (pid = app().pid as number, seconds = 600): ChildProcess => {
        // The stand-ins come first: the script's own list of folders has none of them.
        const script = WATCHDOG.split("PATH=/usr/bin:/bin:/usr/sbin").join(`PATH='${folder}':/usr/bin:/bin`);
        const end = Math.floor(Date.now() / 1000) + seconds;
        const child = spawn("/bin/sh", ["-c", script, "neore-lid", String(pid), file("on"), file("running"), String(end), "0.05"], { detached: true });

        children.push(child);

        return child;
    };

    const until = async (isSo: () => boolean): Promise<void> => {
        await vi.waitFor(
            () => {
                expect(isSo()).toBe(true);
            },
            { interval: 20, timeout: 5000 },
        );
    };

    const becomes = async (value: string): Promise<void> => await until(() => read("disabled") === value);

    const pause = async (ms = 300): Promise<void> => {
        await new Promise((resolve) => {
            setTimeout(resolve, ms);
        });
    };

    it("switches sleep off only while a run is in progress on mains", async () => {
        watch();
        put("running");
        await becomes("1");

        put("source", "Battery Power");
        await becomes("0");

        put("source", "AC Power");
        await becomes("1");

        rmSync(file("running"));
        await becomes("0");

        // The lid is open: nothing is put to sleep.
        await pause();

        expect(calls()).not.toContain("sleepnow");
        expect(calls()).not.toContain("refused");
    });

    it("puts a shut Mac to sleep only once the kernel heard that sleep is on again", async () => {
        put("lid", "Yes");
        put("lag", "2");
        put("running");
        watch();
        await becomes("1");

        put("source", "Battery Power");
        await until(() => calls().includes("sleepnow"));

        expect(calls()).not.toContain("refused");
    });

    it("asks a shut Mac to sleep again at the next look when it would not", async () => {
        put("lid", "Yes");
        put("running");
        watch();
        await becomes("1");

        put("busy");
        rmSync(file("running"));
        await until(() => calls().includes("sleepnow"));

        expect(calls()).toContain("refused");
    });

    it("tries again when giving sleep back did not take", async () => {
        put("running");
        watch();
        await becomes("1");

        put("refuses");
        rmSync(file("running"));
        await until(() => calls().includes("write 0"));
        await pause(100);

        expect(read("disabled")).toBe("1");

        rmSync(file("refuses"));
        await becomes("0");
    });

    it("tries again before it ends when giving sleep back did not take", async () => {
        put("running");

        const watchdog = watch();
        const ended = once(watchdog, "exit");

        await becomes("1");
        put("refuses");
        rmSync(file("on"));
        await until(() => calls().includes("write 0"));
        rmSync(file("refuses"));
        await ended;

        expect(read("disabled")).toBe("0");
    });

    it("does not count a setting it failed to write as its own, and tries again", async () => {
        put("refuses");
        put("running");
        watch();
        await until(() => calls().includes("write 1"));

        expect(read("disabled")).toBe("0");

        rmSync(file("refuses"));
        await becomes("1");
    });

    it("gives sleep back when it is ended while it switches it off", async () => {
        put("term");
        put("running");

        await once(watch(), "exit");

        expect(calls()).toStrictEqual(["write 1", "write 0"]);
        expect(read("disabled")).toBe("0");
    });

    it.each(["the app dies", "the app's pid is another program's", "the switch goes off", "the limit passes"] as const)(
        "gives sleep back and ends when %s",
        async (how) => {
            const shell = app();

            put("running");
            put("lid", "Yes");

            const watchdog = watch(shell.pid as number, how === "the limit passes" ? 2 : 600);
            const ended = once(watchdog, "exit");

            await becomes("1");

            const causes = {
                "the app's pid is another program's": () => put("reused"),
                "the app dies": () => shell.kill("SIGKILL"),
                "the limit passes": () => {},
                "the switch goes off": () => rmSync(file("on")),
            };

            causes[how]();
            await ended;

            expect(read("disabled")).toBe("0");
            // The lid is shut, so the Mac is put to sleep where shutting it should have.
            expect(calls()).toContain("sleepnow");
        },
    );

    it("gives sleep back when it is ended itself, without putting a shutting-down Mac to sleep", async () => {
        put("running");
        put("lid", "Yes");

        const watchdog = watch();
        const ended = once(watchdog, "exit");

        await becomes("1");
        watchdog.kill("SIGTERM");
        await ended;

        expect(read("disabled")).toBe("0");
        expect(calls()).not.toContain("sleepnow");
    });

    it("never takes over, and so never gives back, a setting the person switched off", async () => {
        put("disabled", "1");
        put("running");

        const shell = app();
        const ended = once(watch(shell.pid as number), "exit");

        await pause();
        shell.kill("SIGKILL");
        await ended;

        expect(read("disabled")).toBe("1");
        expect(calls()).toStrictEqual([]);
    });
});
