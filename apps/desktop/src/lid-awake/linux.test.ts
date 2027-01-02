import type { ChildProcess } from "node:child_process";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { LinuxSystem } from "./linux";
import { createLinuxLid, linuxIsOnMains } from "./linux";

const holders = (...list: string[][]): string => JSON.stringify({ data: [list], type: "a(ssssuu)" });

// eslint-disable-next-line unicorn/prefer-event-target -- stands in for `ChildProcess`
const emitter = (): EventEmitter => new EventEmitter();

type FakeChild = EventEmitter & { kill: () => void; stdin: EventEmitter & { end: () => void } };

/** Never the real login service: every command is answered here. */
const fakeSystem = (inhibitors = holders(), refuses = false) => {
    const children: FakeChild[] = [];
    const system = {
        run: vi.fn(async (command: string) => {
            if (command === "busctl") {
                return inhibitors;
            }

            if (refuses) {
                throw new Error("Access denied");
            }

            return "";
        }),
        spawn: vi.fn(() => {
            const child: FakeChild = Object.assign(emitter(), { kill: vi.fn(), stdin: Object.assign(emitter(), { end: vi.fn() }) });

            children.push(child);

            return child as unknown as ChildProcess;
        }),
    } satisfies LinuxSystem;

    return { children, system };
};

const soon = (): number => Date.now() + 60_000;

const charger = { online: "1", type: "Mains" };

/** What the kernel lists, and whether that is mains: for the app's rule and for its copy in the command under the lock. */
const SUPPLY_CASES: [name: string, list: Record<string, string>[], isOnMains: boolean][] = [
    ["a charger is online and the battery charges", [charger, { status: "Charging", type: "Battery" }], true],
    ["the charger is off", [{ online: "0", type: "Mains" }, { status: "Discharging", type: "Battery" }], false],
    ["the battery drains although a port is online", [{ online: "1", type: "USB" }, { status: "Discharging", type: "Battery" }], false],
    ["only a mouse's battery drains", [charger, { scope: "Device", status: "Discharging", type: "Battery" }], true],
    ["the kernel lists no charger", [{ status: "Full", type: "Battery" }], false],
];

/** A folder like `/sys/class/power_supply` that says `list`. */
const listSupplies = (list: Record<string, string>[]): string => {
    const folder = mkdtempSync(path.join(tmpdir(), "neore-power-"));

    for (const [index, files] of list.entries()) {
        const supply = path.join(folder, `supply${String(index)}`);

        mkdirSync(supply);

        for (const [name, value] of Object.entries(files)) {
            writeFileSync(path.join(supply, name), `${value}\n`);
        }
    }

    return folder;
};

describe(createLinuxLid, () => {
    it("holds the lid lock through a child that reads our pipe, watches the power and ends at the limit", async () => {
        const { children, system } = fakeSystem();
        const lid = createLinuxLid(system);

        await lid.arm(soon());

        expect(lid.hold(true, soon())).toBeUndefined();
        expect(system.spawn).toHaveBeenCalledWith("systemd-inhibit", [
            "--what=handle-lid-switch",
            "--who=Neore",
            "--mode=block",
            "--why=A run is in progress",
            "--no-ask-password",
            "timeout",
            "60",
            "sh",
            "-c",
            expect.stringContaining("on_mains"),
            "neore-lid",
            "/sys/class/power_supply",
            "5",
        ]);

        lid.hold(true, soon());

        expect(system.spawn).toHaveBeenCalledTimes(1);

        lid.hold(false, soon());

        expect(children[0]?.stdin.end).toHaveBeenCalled();
        expect(children[0]?.kill).toHaveBeenCalled();
    });

    it("says so when the child ends while it is still wanted, and not when we let it go", async () => {
        const { children, system } = fakeSystem();
        const lid = createLinuxLid(system);

        lid.hold(true, soon());
        children[0]?.emit("exit", 1);

        expect(lid.hold(true, soon())).toContain("did not let Neore hold the lid");

        lid.hold(false, soon());
        children[1]?.emit("exit", 0);

        expect(lid.hold(true, soon())).toBeUndefined();
    });

    it("reports no failure for a child that ends because the laptop left mains", () => {
        const { children, system } = fakeSystem();
        const lid = createLinuxLid(system);

        lid.hold(true, soon());
        children[0]?.emit("exit", 0);

        expect(lid.hold(true, soon())).toBeUndefined();
        expect(system.spawn).toHaveBeenCalledTimes(2);
    });

    it("does not offer itself where another program decides what the lid does", async () => {
        const { system } = fakeSystem(holders(["handle-power-key:handle-lid-switch", "PowerDevil", "KDE handles power events", "block"]));

        await expect(createLinuxLid(system).arm(soon())).rejects.toThrow("PowerDevil decides what closing the lid does");
    });

    it("ignores locks that are not a block on the lid, and its own", async () => {
        const { system } = fakeSystem(
            holders(["sleep", "Other", "busy", "block"], ["handle-lid-switch", "Neore", "A run is in progress", "block"]),
        );

        await expect(createLinuxLid(system).arm(soon())).resolves.toBeUndefined();
    });

    it("is told at switch-on that the system refuses the lock", async () => {
        const { system } = fakeSystem(holders(), true);

        await expect(createLinuxLid(system).arm(soon())).rejects.toThrow("did not let Neore hold the lid");
    });

    /** The real command under the lock, without the lock, over a list of power supplies of our own. */
    describe.runIf(process.platform === "linux")("the command under the lock", () => {
        let folder: string;
        let started: ChildProcess | undefined;

        const put = (supply: string, name: string, value: string): void => {
            mkdirSync(path.join(folder, supply), { recursive: true });
            writeFileSync(path.join(folder, supply, name), `${value}\n`);
        };

        const start = (): Promise<unknown[]> => {
            const lid = createLinuxLid(
                {
                    run: async () => "",
                    spawn: (_command, args) => {
                        const command = args.slice(args.indexOf("timeout"));

                        started = spawn(command[0] as string, command.slice(1), { stdio: ["pipe", "ignore", "ignore"] });

                        return started;
                    },
                },
                folder,
                "0.05",
            );

            lid.hold(true, soon());

            return once(started as ChildProcess, "exit");
        };

        const isRunning = async (): Promise<boolean> => {
            await new Promise((resolve) => {
                // repo-rule-disable-next-line real-delay-in-test -- the command under the lock must still run after a beat, and only time shows that it does not end by itself
                setTimeout(resolve, 300);
            });

            return started?.exitCode === null && started.signalCode === null;
        };

        beforeEach(() => {
            folder = mkdtempSync(path.join(tmpdir(), "neore-supplies-"));
            put("ac", "type", "Mains");
            put("ac", "online", "1");
            put("battery", "type", "Battery");
            put("battery", "status", "Charging");
        });

        afterEach(() => {
            started?.kill("SIGKILL");
            rmSync(folder, { force: true, recursive: true });
        });

        // What ends the lock when the app dies: the kernel closes the pipe, and the command under the lock ends by itself.
        it("runs on mains and ends as soon as the pipe closes", async () => {
            const exited = start();

            await expect(isRunning()).resolves.toBe(true);

            started?.stdin?.destroy();

            await exited;
        });

        it.each(SUPPLY_CASES)("keeps the lock only on mains when %s, as the app's rule does", async (_name, list, expected) => {
            rmSync(folder, { force: true, recursive: true });
            folder = listSupplies(list);

            const exited = start();

            await expect(isRunning()).resolves.toBe(expected);

            started?.stdin?.destroy();
            await exited;
        });

        it.each([
            ["the charger is unplugged", "ac", "online", "0"],
            ["the battery drains", "battery", "status", "Discharging"],
        ])("ends by itself when %s, whatever the app does", async (_name, supply, file, value) => {
            const exited = start();

            await expect(isRunning()).resolves.toBe(true);

            put(supply, file, value);

            await exited;
        });
    });
});

describe(linuxIsOnMains, () => {
    let folder: string | undefined;

    afterEach(() => {
        if (folder !== undefined) {
            rmSync(folder, { force: true, recursive: true });
        }
    });

    it.each(SUPPLY_CASES)("answers when %s", (_name, list, expected) => {
        folder = listSupplies(list);

        expect(linuxIsOnMains(folder)).toBe(expected);
    });

    it("throws where there is no list, which reads as the battery", () => {
        expect(() => linuxIsOnMains(path.join(tmpdir(), "neore-no-power-list"))).toThrow("ENOENT");
    });
});
