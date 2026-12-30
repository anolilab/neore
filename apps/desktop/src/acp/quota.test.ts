import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AgentQuotas, createAgentQuotasHandler, QUOTA_FILE, quotaPoolsOf } from "./quota";

const keep = (text: string): string => text;
const NOW = Date.parse("2026-12-24T12:00:00Z");
const CLAUDE = { agentKey: "claude", agentLabel: "Claude Code" };

describe("quotaPoolsOf", () => {
    it("reads each window's label, share used, reset time and status", () => {
        // The shape `claude-agent-acp` 0.119.2 pushes (`dist/quota-status.js`).
        const pools = quotaPoolsOf(
            {
                pools: [
                    {
                        label: "Plan usage",
                        meters: [
                            { label: "5-hour limit", meterId: "five_hour", resetsAt: "2026-12-24T15:00:00.000Z", status: "ok", usedPercent: 41.5, window: "PT5H" },
                            { label: "Weekly limit", limit: 200, meterId: "seven_day", used: 50 },
                        ],
                        poolId: "plan",
                        url: "https://claude.ai/settings/usage",
                    },
                ],
            },
            keep,
        );

        expect(pools).toStrictEqual([
            {
                id: "plan",
                label: "Plan usage",
                meters: [
                    { id: "five_hour", label: "5-hour limit", resetsAt: Date.parse("2026-12-24T15:00:00Z"), status: "ok", usedPercent: 41.5, windowMs: 5 * 60 * 60 * 1000 },
                    { id: "seven_day", label: "Weekly limit", usedPercent: 25 },
                ],
            },
        ]);
    });

    it.each([
        ["P7D", 7 * 24 * 60 * 60 * 1000],
        ["PT5H", 5 * 60 * 60 * 1000],
        ["PT90M", 90 * 60 * 1000],
        ["P1M", undefined],
        ["PT0H", undefined],
        ["5 hours", undefined],
        [300, undefined],
    ])("reads the window length %s", (window, windowMs) => {
        const pools = quotaPoolsOf({ pools: [{ meters: [{ usedPercent: 10, window }] }] }, keep);

        expect(pools?.[0]?.meters[0]?.windowMs).toBe(windowMs);
    });

    it("drops what it cannot use, and masks a configured secret", () => {
        const pools = quotaPoolsOf(
            {
                pools: [
                    "no pool",
                    { label: "Empty", meters: [{ label: "says nothing" }] },
                    { label: "key-123", meters: [{ label: "x".repeat(500), meterId: "five hour", resetsAt: "soon", status: "odd", usedPercent: 400 }], poolId: "key-123" },
                ],
            },
            (text) => text.replace("key-123", "***"),
        );

        expect(pools).toStrictEqual([{ label: "***", meters: [{ usedPercent: 100 }] }]);
        expect(quotaPoolsOf({ pools: "none" }, keep)).toBeUndefined();
        expect(quotaPoolsOf(null, keep)).toBeUndefined();
    });
});

describe("AgentQuotas", () => {
    let folder: string;
    let now = NOW;
    const open = () => new AgentQuotas({ file: path.join(folder, QUOTA_FILE), log: () => {}, now: () => now });

    beforeEach(() => {
        folder = mkdtempSync(path.join(tmpdir(), "neore-quota-"));
        now = NOW;
    });

    afterEach(() => {
        rmSync(folder, { force: true, recursive: true });
    });

    it("keeps the last report across a restart, and drops a window once it has reset", () => {
        open().note(CLAUDE, [
            {
                label: "Plan usage",
                meters: [
                    { label: "5-hour limit", resetsAt: NOW + 1000, usedPercent: 90 },
                    { label: "Weekly limit", resetsAt: NOW + 5000, usedPercent: 30 },
                ],
            },
        ]);

        const reopened = open();

        expect(reopened.list()[0]).toMatchObject({ ...CLAUDE, at: NOW });

        now = NOW + 1000;
        expect(reopened.list()[0]?.pools[0]?.meters.map((meter) => meter.label)).toStrictEqual(["Weekly limit"]);

        now = NOW + 5000;
        expect(reopened.list()).toStrictEqual([]);
    });

    it("tells an agent on a server from the same agent here, and forgets only this computer's account", () => {
        const quotas = open();
        const pools = [{ meters: [{ status: "warning" as const }] }];

        quotas.note(CLAUDE, pools);
        quotas.note({ ...CLAUDE, place: "Build server", placeId: "d1" }, pools);
        const both = new Set(["d1"]);

        expect(quotas.list(both)).toHaveLength(2);
        // The server was removed from this computer.
        expect(quotas.list()).toHaveLength(1);

        quotas.forget("claude");
        expect(open().list(both).map((quota) => quota.place)).toStrictEqual(["Build server"]);
    });

    it("keeps nothing once this computer is unpaired", () => {
        const quotas = open();

        quotas.note(CLAUDE, [{ meters: [{ status: "ok" }] }]);
        quotas.clear();

        expect(open().list()).toStrictEqual([]);
    });

    it("starts empty from a torn or foreign file", () => {
        writeFileSync(path.join(folder, QUOTA_FILE), JSON.stringify([["[null,\"claude\"]", { ...CLAUDE, at: NOW, id: "x", pools: [{ meters: [null] }] }]]));
        expect(open().list()).toStrictEqual([]);

        writeFileSync(path.join(folder, QUOTA_FILE), '[["x", {"agentKey": 1}], 5]');
        expect(open().list()).toStrictEqual([]);

        writeFileSync(path.join(folder, QUOTA_FILE), "{");
        expect(open().list()).toStrictEqual([]);
    });

    // A file the user may not read (root may read anything, and on Windows a mode only makes a file read-only, so there is nothing to refuse).
    it.skipIf(process.getuid?.() === 0 || process.platform === "win32")("leaves a file that cannot be read alone", () => {
        const file = path.join(folder, QUOTA_FILE);
        const first = open();

        first.note({ ...CLAUDE }, [{ label: "Plan", meters: [{ label: "5-hour limit", usedPercent: 10 }] }]);

        const before = readFileSync(file, "utf8");

        chmodSync(file, 0o000);

        const quotas = open();

        quotas.note({ ...CLAUDE }, [{ label: "Plan", meters: [{ label: "5-hour limit", usedPercent: 20 }] }]);
        chmodSync(file, 0o600);

        expect(quotas.list()).toHaveLength(1);
        expect(readFileSync(file, "utf8")).toBe(before);
    });
});

describe("createAgentQuotasHandler", () => {
    it("answers only the site", () => {
        const list = vi.fn(() => []);
        const handler = createAgentQuotasHandler({ isTrusted: (event: { ok: boolean }) => event.ok, list });

        expect(() => handler({ ok: false })).toThrow("untrusted sender");
        expect(list).not.toHaveBeenCalled();
        expect(handler({ ok: true })).toStrictEqual([]);
    });
});
