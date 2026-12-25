/* eslint-disable sonarjs/no-hardcoded-ip -- the addresses are the cases */
import { describe, expect, it, vi } from "vitest";

import type { PortView } from "../ports/ports";
import type { PortListener } from "../ports/process-table";
import type { PreviewDependencies, PreviewRequest, PreviewWindowHandle } from "./controller";
import { PREVIEW_REASON, PreviewController } from "./controller";
import { PREVIEW_REFUSAL } from "./eligibility";
import { PROBE_REFUSAL } from "./probe";

const STARTED = "Mon Nov 3 10:00:00 2026";
const SERVER: PortView = { address: "127.0.0.1", agent: false, name: "vite", pid: 30, port: 5173, startedAt: STARTED };
const REQUEST: PreviewRequest = { name: "vite", pid: 30, port: 5173, startedAt: STARTED };
const AGENT_ROW: PortView = { address: "127.0.0.1", agent: true, name: "agent", pid: 10, port: 2000, startedAt: STARTED };

class FakeWindow implements PreviewWindowHandle {
    public closes = 0;

    public focuses = 0;

    public readonly shared: boolean[] = [];

    public url = "";

    private listener: (() => void) | undefined;

    public close(): void {
        this.closes += 1;
    }

    public focus(): void {
        this.focuses += 1;
    }

    public onClosed(listener: () => void): void {
        this.listener = listener;
    }

    public setShared(isShared: boolean): void {
        this.shared.push(isShared);
    }

    /** The person closes the window. */
    public userCloses(): void {
        this.listener?.();
    }
}

const setup = (over: Partial<PreviewDependencies> = {}) => {
    const world = {
        agentPid: 10 as number | undefined,
        listeners: [{ address: "127.0.0.1", pids: [30], port: 5173 }] as PortListener[],
        listenFails: false,
        listFails: false,
        probe: { ok: true } as { ok: true } | { ok: false; reason: string },
        rows: [AGENT_ROW, SERVER] as PortView[],
    };
    const windows: FakeWindow[] = [];
    const ticks: (() => void)[] = [];
    const stops = vi.fn();
    const log = vi.fn();
    const onChange = vi.fn();
    const probe = vi.fn(async () => await world.probe);
    const dependencies: PreviewDependencies = {
        list: async () => {
            await Promise.resolve();

            if (world.listFails) {
                throw new Error("The ports list is not available on this computer");
            }

            return world.rows.map((row) => {
                return { ...row };
            });
        },
        listeners: async () => {
            await Promise.resolve();

            if (world.listenFails) {
                throw new Error("ss missing");
            }

            return { complete: true, listeners: world.listeners };
        },
        log,
        now: () => 1000,
        onChange,
        openWindow: (target) => {
            const window = new FakeWindow();

            window.url = target.url;
            windows.push(window);

            return window;
        },
        probe,
        repeat: (run, ms) => {
            expect(ms).toBeLessThanOrEqual(5000);
            ticks.push(run);

            return stops;
        },
        ...over,
    };
    const controller = new PreviewController(dependencies);

    return {
        controller,
        log,
        onChange,
        open: async (request: PreviewRequest = REQUEST, session = "s1") => await controller.open(session, request, () => world.agentPid),
        probe,
        stops,
        /** Runs the guard once and lets its reads finish. */
        tick: async () => {
            ticks.at(-1)?.();
            await new Promise((resolve) => {
                setImmediate(resolve);
            });
        },
        ticks,
        windows,
        world,
    };
};

describe("opening a preview", () => {
    it("opens the server below the agent at the address its own row gives, and marks the row", async () => {
        const t = setup();

        expect(await t.open()).toEqual({ opened: true });
        expect(t.windows.map((window) => window.url)).toEqual(["http://127.0.0.1:5173/"]);
        expect(t.probe).toHaveBeenCalledWith(expect.objectContaining({ address: "127.0.0.1", host: "127.0.0.1:5173", port: 5173 }));
        expect(t.controller.mark("s1", t.world.rows)).toEqual([AGENT_ROW, { ...SERVER, preview: { state: "open" } }]);
        expect(t.log).toHaveBeenCalledWith("[preview] open session=s1 port=5173");
        expect(t.onChange).toHaveBeenCalled();
    });

    it("maps an all-interfaces row to 127.0.0.1 and never builds the address from the request", async () => {
        const t = setup();

        t.world.rows = [AGENT_ROW, { ...SERVER, address: "*" }];
        t.world.listeners = [{ address: "*", pids: [30], port: 5173 }];

        // The request carries no address or URL at all; a field a caller adds is ignored.
        const sneaky = { ...REQUEST, address: "evil.example", url: "https://evil.example/" } as PreviewRequest;

        expect(await t.open(sneaky)).toEqual({ opened: true });
        expect(t.windows.map((window) => window.url)).toEqual(["http://127.0.0.1:5173/"]);
    });

    it("opens the loopback row of a process that also listens on another address of the same port", async () => {
        const t = setup();

        // `10.0.0.5` sorts before `127.0.0.1` in the ports list.
        t.world.rows = [AGENT_ROW, { ...SERVER, address: "10.0.0.5" }, SERVER];
        t.world.listeners = [
            { address: "10.0.0.5", pids: [30], port: 5173 },
            { address: "127.0.0.1", pids: [30], port: 5173 },
        ];

        expect(await t.open()).toEqual({ opened: true });
        expect(t.windows.map((window) => window.url)).toEqual(["http://127.0.0.1:5173/"]);

        // The guard follows the same row, so the other address does not end it.
        await t.tick();

        expect(t.windows[0]?.closes).toBe(0);
    });

    it("refuses the agent's own socket and a port that is not in the agent's tree", async () => {
        const t = setup();

        expect(await t.open({ name: "agent", pid: 10, port: 2000, startedAt: STARTED })).toEqual({ opened: false, reason: PREVIEW_REFUSAL.agent });
        expect(await t.open({ ...REQUEST, pid: 50, port: 5000 })).toEqual({ opened: false, reason: PREVIEW_REASON.gone });
        expect(t.windows).toHaveLength(0);
    });

    it.each([
        ["another start time", { startedAt: "Mon Nov 3 11:11:11 2026" }],
        ["another name", { name: "python3" }],
        ["another port", { port: 5174 }],
    ])("refuses a process that is not the one that was listed: %s", async (_name, change) => {
        const t = setup();

        expect(await t.open({ ...REQUEST, ...change })).toEqual({ opened: false, reason: PREVIEW_REASON.gone });
        expect(t.windows).toHaveLength(0);
        expect(t.probe).not.toHaveBeenCalled();
    });

    it("refuses when the agent's pid changed while the table was read (a reused pid)", async () => {
        let reads = 0;
        const t = setup({
            list: async () => {
                await Promise.resolve();
                // The agent ended during the read and its pid went to another process.
                t.world.agentPid = 11;
                reads += 1;

                return t.world.rows;
            },
        });

        expect(await t.open()).toEqual({ opened: false, reason: PREVIEW_REASON.sessionEnded });
        expect(reads).toBe(1);
        expect(t.windows).toHaveLength(0);
    });

    it("refuses a session whose agent already ended", async () => {
        const t = setup();

        t.world.agentPid = undefined;

        expect(await t.open()).toEqual({ opened: false, reason: PREVIEW_REASON.sessionEnded });
    });

    it("refuses a wildcard row while another process holds the loopback address, and a port that does not answer as HTTP", async () => {
        const t = setup();

        t.world.rows = [AGENT_ROW, { ...SERVER, address: "0.0.0.0" }];
        t.world.listeners = [
            { address: "0.0.0.0", pids: [30], port: 5173 },
            { address: "127.0.0.1", pids: [999], port: 5173 },
        ];

        expect(await t.open()).toEqual({ opened: false, reason: PREVIEW_REFUSAL.shadowed });

        const other = setup();

        other.world.probe = { ok: false, reason: PROBE_REFUSAL.notHttp };

        expect(await other.open()).toEqual({ opened: false, reason: PROBE_REFUSAL.notHttp });
        expect(other.windows).toHaveLength(0);
    });

    it("refuses when the server's socket is gone by the time the sockets are read", async () => {
        const t = setup();

        t.world.listeners = [];

        expect(await t.open()).toEqual({ opened: false, reason: PREVIEW_REFUSAL.unconfirmed });
        expect(t.windows).toHaveLength(0);
    });

    it.each([
        ["closed", (c: PreviewController) => c.close("s1"), PREVIEW_REASON.requested],
        ["forgotten", (c: PreviewController) => c.forget("s1"), PREVIEW_REASON.sessionEnded],
        ["quit", (c: PreviewController) => c.closeAll(), PREVIEW_REASON.quit],
    ])("opens no window for an open that was %s while its checks ran", async (_name, cancel, reason) => {
        const t = setup();

        t.probe.mockImplementationOnce(async () => {
            cancel(t.controller);
            await Promise.resolve();

            return { ok: true as const };
        });

        expect(await t.open()).toEqual({ opened: false, reason });
        expect(t.windows).toHaveLength(0);
        expect(t.log).not.toHaveBeenCalledWith("[preview] open session=s1 port=5173");
        // The cancel was for that open only: the next one goes through.
        expect(await t.open()).toEqual({ opened: true });
    });

    it("refuses when the sockets cannot be read, instead of opening on trust", async () => {
        const t = setup();

        t.world.listenFails = true;

        expect(await t.open()).toEqual({ opened: false, reason: PREVIEW_REASON.unreadable });
    });

    it("judges the server again after the probe: one that left meanwhile is not opened", async () => {
        const t = setup();

        t.probe.mockImplementationOnce(async () => {
            t.world.rows = [AGENT_ROW];

            return await { ok: true as const };
        });

        expect(await t.open()).toEqual({ opened: false, reason: PREVIEW_REASON.gone });
        expect(t.windows).toHaveLength(0);
    });

    it("refuses a second preview for the session, focuses the same one, and refuses a parallel open", async () => {
        const t = setup();

        t.world.rows = [AGENT_ROW, SERVER, { ...SERVER, name: "node", pid: 31, port: 3000 }];
        t.world.listeners = [
            { address: "127.0.0.1", pids: [30], port: 5173 },
            { address: "127.0.0.1", pids: [31], port: 3000 },
        ];

        const both = await Promise.all([t.open(), t.open()]);

        expect(both.filter((outcome) => outcome.opened)).toHaveLength(1);
        expect(both.find((outcome) => !outcome.opened)).toEqual({ opened: false, reason: PREVIEW_REASON.busy });
        expect(await t.open()).toEqual({ opened: true });
        expect(t.windows[0]?.focuses).toBe(1);
        expect(await t.open({ name: "node", pid: 31, port: 3000, startedAt: STARTED })).toEqual({ opened: false, reason: PREVIEW_REASON.already });
        // Another session is its own: it gets its own preview.
        expect(await t.open({ name: "node", pid: 31, port: 3000, startedAt: STARTED }, "s2")).toEqual({ opened: true });
        expect(t.windows).toHaveLength(2);
    });

    it("is unavailable where there is no window to open", async () => {
        const t = setup({ openWindow: undefined });

        expect(await t.open()).toEqual({ opened: false, reason: PREVIEW_REASON.unavailable });
    });

    it("throws what reading the ports throws, and can open again afterwards", async () => {
        const t = setup();

        t.world.listFails = true;
        await expect(t.open()).rejects.toThrow("not available");

        t.world.listFails = false;

        expect(await t.open()).toEqual({ opened: true });
    });
});

describe("what a share needs of an open preview", () => {
    it("says whether the server is still the same one: by the guard's last look, or a new one when that is too long ago", async () => {
        let clock = 0;
        const onEnded = vi.fn();
        const t = setup({ now: () => clock, onEnded });

        expect(t.controller.current("s1")).toBeUndefined();
        await t.open();

        const open = t.controller.current("s1");

        expect(open?.url).toBe("http://127.0.0.1:5173/");
        clock = 9000;
        t.world.rows = [AGENT_ROW];
        await expect(open?.stillServes()).resolves.toBe(true);
        // The computer slept: nobody has looked since.
        clock = 60_000;
        await expect(open?.stillServes()).resolves.toBe(false);
        expect(onEnded).toHaveBeenCalledExactlyOnceWith("s1");
        expect(t.controller.current("s1")).toBeUndefined();
    });

    it("lets everybody who asks after a sleep wait for the same look, and answers them all", async () => {
        let clock = 0;
        const t = setup({ now: () => clock });

        await t.open();

        const open = t.controller.current("s1");

        clock = 60_000;
        await expect(Promise.all([open?.stillServes(), open?.stillServes(), open?.stillServes()])).resolves.toEqual([true, true, true]);
    });

    it("puts the share on the row of the open preview only", async () => {
        const t = setup();
        const share = { connected: true, state: "shared", until: 5 } as const;

        expect(t.controller.mark("s1", t.world.rows, share)).toEqual(t.world.rows);
        await t.open();
        expect(t.controller.mark("s1", t.world.rows, share)).toEqual([AGENT_ROW, { ...SERVER, preview: { share, state: "open" } }]);
    });
});

describe("the guard while a preview is open", () => {
    it("checks again at least every 5 seconds, so a stopped server closes the window within 6", async () => {
        const t = setup();

        await t.open();

        expect(t.ticks).toHaveLength(1);

        t.world.rows = [AGENT_ROW];
        await t.tick();

        expect(t.windows[0]?.closes).toBe(1);
        expect(t.stops).toHaveBeenCalledTimes(1);
        expect(t.controller.mark("s1", [SERVER])).toEqual([{ ...SERVER, preview: { reason: PREVIEW_REASON.gone, state: "ended" } }]);
        expect(t.log).toHaveBeenCalledWith(`[preview] close session=s1 port=5173 reason=${PREVIEW_REASON.gone}`);
    });

    it("leaves the window alone while the same process still listens at the same address", async () => {
        const t = setup();

        await t.open();
        await t.tick();
        await t.tick();

        expect(t.windows[0]?.closes).toBe(0);
    });

    it.each([
        ["a reused pid", { pid: 77 }],
        ["another start time", { startedAt: "Mon Nov 3 12:00:00 2026" }],
        ["another name", { name: "python3" }],
    ])("closes when another process takes the port: %s", async (_name, change) => {
        const t = setup();

        await t.open();
        t.world.rows = [AGENT_ROW, { ...SERVER, ...change }];
        await t.tick();

        expect(t.windows[0]?.closes).toBe(1);
    });

    it("closes when a shadowing listener starts later", async () => {
        const t = setup();

        t.world.rows = [AGENT_ROW, { ...SERVER, address: "0.0.0.0" }];
        t.world.listeners = [{ address: "0.0.0.0", pids: [30], port: 5173 }];
        await t.open();

        t.world.listeners = [...t.world.listeners, { address: "127.0.0.1", pids: [999], port: 5173 }];
        await t.tick();

        expect(t.windows[0]?.closes).toBe(1);
        expect(t.controller.mark("s1", t.world.rows)[1]?.preview).toEqual({ reason: PREVIEW_REFUSAL.shadowed, state: "ended" });
    });

    it("closes when the server's address changes, when the table cannot be read, and when the session ends", async () => {
        const moved = setup();

        await moved.open();
        moved.world.rows = [AGENT_ROW, { ...SERVER, address: "127.0.0.2" }];
        moved.world.listeners = [{ address: "127.0.0.2", pids: [30], port: 5173 }];
        await moved.tick();

        expect(moved.controller.mark("s1", moved.world.rows)[1]?.preview).toEqual({ reason: PREVIEW_REASON.changed, state: "ended" });

        const unreadable = setup();

        await unreadable.open();
        unreadable.world.listFails = true;
        await unreadable.tick();

        expect(unreadable.windows[0]?.closes).toBe(1);

        const ended = setup();

        await ended.open();
        ended.world.agentPid = undefined;
        await ended.tick();

        expect(ended.controller.mark("s1", ended.world.rows)[1]?.preview).toEqual({ reason: PREVIEW_REASON.sessionEnded, state: "ended" });
    });

    it("does not start a second check while one is still reading", async () => {
        let release: (() => void) | undefined;
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the TypeScript lib in use has no `Promise.withResolvers`
        const held = new Promise<void>((resolve) => {
            release = resolve;
        });
        let lists = 0;
        const t = setup({
            list: async () => {
                lists += 1;

                if (lists > 2) {
                    await held;
                }

                return [AGENT_ROW, SERVER];
            },
        });

        await t.open();
        const afterOpen = lists;

        t.ticks.at(-1)?.();
        t.ticks.at(-1)?.();
        await Promise.resolve();

        expect(lists).toBe(afterOpen + 1);
        release?.();
    });

    it("stops checking once the person closes the window, and leaves no mark on the row", async () => {
        const t = setup();

        await t.open();
        t.windows[0]?.userCloses();

        expect(t.stops).toHaveBeenCalledTimes(1);
        expect(t.controller.mark("s1", t.world.rows)).toEqual(t.world.rows);
        // A second event for the same window changes nothing.
        t.windows[0]?.userCloses();

        expect(t.stops).toHaveBeenCalledTimes(1);
    });

    it("closes a preview on request, with its session and on quit, and forgets an ended session", async () => {
        const t = setup();

        await t.open();
        t.controller.close("s1");

        expect(t.windows[0]?.closes).toBe(1);

        await t.open();
        t.controller.forget("s1");

        expect(t.windows[1]?.closes).toBe(1);
        expect(t.controller.mark("s1", t.world.rows)).toEqual(t.world.rows);

        await t.open(REQUEST, "s2");
        t.controller.closeAll();

        expect(t.windows[2]?.closes).toBe(1);
        expect(t.log).toHaveBeenCalledWith(`[preview] close session=s2 port=5173 reason=${PREVIEW_REASON.quit}`);
    });
});
