/* eslint-disable sonarjs/no-hardcoded-ip -- the addresses are the cases */
import { describe, expect, it } from "vitest";

import type { PortView } from "../ports/ports";
import type { PortListener, PortListeners } from "../ports/process-table";
import { parseLsofListeners } from "../ports/process-table";
import { MIN_PREVIEW_PORT, PREVIEW_REFUSAL, previewTarget } from "./eligibility";

const view = (over: Partial<PortView> = {}): PortView => {
    return { address: "127.0.0.1", agent: false, name: "vite", pid: 30, port: 5173, startedAt: "Mon Nov 3 10:00:00 2026", ...over };
};

const listener = (address: string, pids: number[], port = 5173): PortListener => {
    return { address, pids, port };
};

const read = (listeners: PortListener[], complete = true): PortListeners => {
    return { complete, listeners };
};

/** The target of a row the agent's tree owns alone on its port. */
const targetOf = (row: PortView, listeners: PortListener[]) => previewTarget(row, read(listeners), [row]);

/** The refusal of a row, or undefined when it may be opened. */
const refusalOf = (row: PortView, listeners: PortListener[], siblings: PortView[] = [row], complete = true): string | undefined => {
    const target = previewTarget(row, read(listeners, complete), siblings);

    return target.ok ? undefined : target.reason;
};

describe("which listening rows may be previewed", () => {
    it("takes the loopback address as reported and builds the URL from it", () => {
        const row = view();

        expect(targetOf(row, [listener("127.0.0.1", [30])])).toEqual({
            address: "127.0.0.1",
            host: "127.0.0.1:5173",
            ok: true,
            origin: "http://127.0.0.1:5173",
            port: 5173,
            url: "http://127.0.0.1:5173/",
        });

        const other = view({ address: "127.0.0.2" });

        expect(targetOf(other, [listener("127.0.0.2", [30])])).toMatchObject({ host: "127.0.0.2:5173", ok: true });
    });

    it("brackets an IPv6 loopback address in the URL and the host", () => {
        const row = view({ address: "::1" });

        expect(targetOf(row, [listener("::1", [30])])).toMatchObject({
            address: "::1",
            host: "[::1]:5173",
            ok: true,
            origin: "http://[::1]:5173",
            url: "http://[::1]:5173/",
        });
    });

    it.each(["*", "0.0.0.0", "::"])("maps the all-interfaces address %s to 127.0.0.1", (address) => {
        const row = view({ address });

        expect(targetOf(row, [listener(address, [30])])).toMatchObject({ address: "127.0.0.1", ok: true, url: "http://127.0.0.1:5173/" });
    });

    it("refuses the agent's own socket", () => {
        expect(refusalOf(view({ agent: true }), [])).toBe(PREVIEW_REFUSAL.agent);
    });

    it.each([1, 80, 443, MIN_PREVIEW_PORT - 1])("refuses port %i below the floor", (port) => {
        expect(refusalOf(view({ port }), [listener("127.0.0.1", [30], port)])).toBe(PREVIEW_REFUSAL.port);
    });

    it("refuses a port outside the valid range", () => {
        expect(refusalOf(view({ port: 65_536 }), [])).toBe(PREVIEW_REFUSAL.port);
        expect(refusalOf(view({ port: 5173.5 }), [])).toBe(PREVIEW_REFUSAL.port);
    });

    it("refuses every denylisted port, the inspector range and the debug ports among them", () => {
        for (const port of [9222, 9229, 9230, 9231, 9232, 9233, 9234, 9235, 5037, 5432, 3306, 6379, 27_017]) {
            expect(refusalOf(view({ port }), [listener("127.0.0.1", [30], port)]), String(port)).toBe(PREVIEW_REFUSAL.denied);
        }

        // The range ends at 9235.
        expect(refusalOf(view({ port: 9236 }), [listener("127.0.0.1", [30], 9236)])).toBeUndefined();
    });

    it.each(["localhost", "example.com", "192.168.1.5", "10.0.0.2", "100.99.169.70", "127.0.0.1%lo", "fe80::1", "::ffff:127.0.0.1", "127.0.0", "127.0.0.256", "127.000.000.001", ""])(
        "refuses the address %j: it is neither loopback nor all interfaces, and no name is resolved",
        (address) => {
            expect(refusalOf(view({ address }), [listener(address, [30])])).toBe(PREVIEW_REFUSAL.address);
        },
    );
});

describe("a listener that could answer in place of the agent's", () => {
    it("refuses a wildcard row while another process holds 127.0.0.1 on that port", () => {
        const row = view({ address: "0.0.0.0" });

        expect(refusalOf(row, [listener("0.0.0.0", [30]), listener("127.0.0.1", [999])])).toBe(PREVIEW_REFUSAL.shadowed);
        expect(refusalOf(view({ address: "*" }), [listener("*", [30]), listener("127.0.0.1", [999])])).toBe(PREVIEW_REFUSAL.shadowed);
    });

    it("refuses an all-interfaces row whose 127.0.0.1 holder has no readable owner", () => {
        // `ss` shows another user's socket without a `users:` column: it is still not ours.
        expect(refusalOf(view({ address: "0.0.0.0" }), [listener("0.0.0.0", [30]), listener("127.0.0.1", [])])).toBe(PREVIEW_REFUSAL.shadowed);
    });

    it("refuses a `::` row while another process holds 0.0.0.0 or 127.0.0.1: it would be dialled at 127.0.0.1", () => {
        const row = view({ address: "::" });

        expect(refusalOf(row, [listener("::", [30]), listener("0.0.0.0", [999])])).toBe(PREVIEW_REFUSAL.shadowed);
        expect(refusalOf(row, [listener("::", [30]), listener("127.0.0.1", [999])])).toBe(PREVIEW_REFUSAL.shadowed);
    });

    it("refuses a loopback row that a second socket on the same address could take (a reuse-port duplicate)", () => {
        expect(refusalOf(view(), [listener("127.0.0.1", [30]), listener("127.0.0.1", [999])])).toBe(PREVIEW_REFUSAL.shadowed);
        expect(refusalOf(view(), [listener("127.0.0.1", [30]), listener("127.0.0.1", [])])).toBe(PREVIEW_REFUSAL.shadowed);
    });

    it("does not count a listener on another port, another loopback address or the other IP family", () => {
        const row = view();

        expect(refusalOf(row, [listener("127.0.0.1", [30]), listener("127.0.0.1", [999], 5174)])).toBeUndefined();
        expect(refusalOf(row, [listener("127.0.0.1", [30]), listener("127.0.0.2", [999])])).toBeUndefined();
        expect(refusalOf(row, [listener("127.0.0.1", [30]), listener("::1", [999])])).toBeUndefined();
        expect(refusalOf(view({ address: "::1" }), [listener("::1", [30]), listener("0.0.0.0", [999])])).toBeUndefined();
        expect(refusalOf(row, [listener("127.0.0.1", [30]), listener("127.0.0.53%lo", [999])])).toBeUndefined();
    });

    it("accepts sockets that only the agent's own tree holds, such as workers sharing one listening socket", () => {
        const row = view({ address: "0.0.0.0" });
        const worker = view({ address: "0.0.0.0", name: "node", pid: 31 });

        expect(refusalOf(row, [listener("0.0.0.0", [30, 31]), listener("127.0.0.1", [30, 31])], [row, worker])).toBeUndefined();
    });

    it("refuses a socket that only a sibling or the agent holds: the dial would reach another process than the one checked", () => {
        const row = view({ address: "0.0.0.0" });
        const sibling = view({ address: "127.0.0.1", name: "node", pid: 31 });

        expect(refusalOf(row, [listener("0.0.0.0", [30]), listener("127.0.0.1", [31])], [row, sibling])).toBe(PREVIEW_REFUSAL.shadowed);
        expect(refusalOf(row, [listener("0.0.0.0", [30]), listener("127.0.0.1", [10])], [row, view({ agent: true, pid: 10 })])).toBe(PREVIEW_REFUSAL.shadowed);
    });

    it("counts a socket tied to one interface, which still takes loopback connections", () => {
        expect(refusalOf(view(), [listener("127.0.0.1", [30]), listener("127.0.0.1%lo", [999])])).toBe(PREVIEW_REFUSAL.shadowed);
        expect(refusalOf(view({ address: "0.0.0.0" }), [listener("0.0.0.0", [30]), listener("0.0.0.0%eth0", [999])])).toBe(PREVIEW_REFUSAL.shadowed);
    });

    it("counts a socket held by the tree and someone else as not ours", () => {
        const row = view();

        expect(refusalOf(row, [listener("127.0.0.1", [30, 999])])).toBe(PREVIEW_REFUSAL.shadowed);
    });

    it("refuses a row when no socket of its own process was found: the listener closed between the two reads", () => {
        expect(refusalOf(view(), [])).toBe(PREVIEW_REFUSAL.unconfirmed);
        expect(refusalOf(view(), [listener("127.0.0.1", [30], 5174)])).toBe(PREVIEW_REFUSAL.unconfirmed);
        // A socket on this address that only another process of the tree holds is not this process's.
        const sibling = view({ name: "node", pid: 31 });

        expect(refusalOf(view(), [listener("127.0.0.1", [31])], [view(), sibling])).toBe(PREVIEW_REFUSAL.shadowed);
    });

    it("refuses two independent reuse-port sockets held by two processes of the tree, as lsof reports them", () => {
        const sockets = parseLsofListeners("p30\nf5\nD0xaaa\nn127.0.0.1:5173\np31\nf7\nD0xbbb\nn127.0.0.1:5173\n");
        const row = view();
        const sibling = view({ name: "node", pid: 31 });
        const target = previewTarget(row, read(sockets, false), [row, sibling]);

        expect(target).toEqual({ ok: false, reason: PREVIEW_REFUSAL.shadowed });
    });

    it("refuses an all-interfaces row when the read cannot see other users' sockets (macOS without root)", () => {
        const row = view({ address: "0.0.0.0" });

        expect(refusalOf(row, [listener("0.0.0.0", [30])], [row], false)).toBe(PREVIEW_REFUSAL.unverifiable);
        // A row bound to loopback is not shadowed by a wildcard socket, so a partial read does not refuse it.
        expect(refusalOf(view(), [listener("127.0.0.1", [30])], undefined, false)).toBeUndefined();
    });

    it("keeps a refusal order that names the cheapest reason first", () => {
        expect(refusalOf(view({ agent: true, port: 80 }), [])).toBe(PREVIEW_REFUSAL.agent);
        expect(refusalOf(view({ address: "10.0.0.1", port: 80 }), [])).toBe(PREVIEW_REFUSAL.port);
    });
});
