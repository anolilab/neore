/**
 * The BUILT addon (`packages/device-core-node`) with the switch off, which is how it comes: no log is read, nothing is signed. What it does while it is on is
 * tested in the core (`engine/agent_usage_tests.rs`), where a pairing writes to no keychain. Skipped where the addon is not built.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, expect, it } from "vitest";

import type { DeviceCore } from "../device/types";
import { USAGE_SOURCES } from "./sources";

interface Addon {
    DeviceCore: new (dataFolder: string, onEvent: (event: string) => void) => DeviceCore;
}

const load = (): Addon | undefined => {
    try {
        return createRequire(import.meta.url)("@neore/device-core-node") as Addon;
    } catch {
        return undefined;
    }
};

const addon = load();
const folder = mkdtempSync(path.join(tmpdir(), "agent-usage-addon-"));

afterEach(() => {
    rmSync(folder, { force: true, maxRetries: 5, recursive: true });
});

it.skipIf(addon === undefined)("reads nothing and signs nothing while it is off", async () => {
    const core = new (addon as Addon).DeviceCore(folder, () => {});
    const requestOf = (source: string): string => JSON.stringify({ days: [{ from: 0, key: "2026-03-02", to: 1 }], neoreSessions: [], prices: '{"data":[]}', source });
    const post = { deviceId: "dev1", issuedAt: 1, kind: "agent_usage", v: 1 };

    expect(JSON.parse(core.agentUsageStatus())).toEqual({ deviceId: null, owed: [], since: null, sources: {} });

    for (const source of USAGE_SOURCES) {
        // eslint-disable-next-line no-await-in-loop -- the core reads one at a time
        await expect(core.agentUsageRead(requestOf(source))).rejects.toThrow("off");
    }

    await expect(core.agentUsageWindows(JSON.stringify({ claude: {}, codex: {}, prices: '{"data":[]}' }))).rejects.toThrow("off");
    expect(() => core.signAgentUsage(JSON.stringify({ ...post, op: "clear" }))).toThrow("does not allow");
    expect(() => core.signAgentUsage(JSON.stringify({ ...post, days: [{ date: "2026-03-02", rows: [] }], op: "days", timeZone: "UTC" }))).toThrow("does not allow");
    expect(() => core.settingsUpdate(JSON.stringify({ agentUsage: true, expectPairingEpoch: core.pairingEpoch() }))).toThrow("not paired");
    expect(() => core.settingsUpdate(JSON.stringify({ agentUsageSources: { opencode: true }, expectPairingEpoch: core.pairingEpoch() }))).toThrow("is off");

    core.agentUsageCancel();
    core.stop();
});
