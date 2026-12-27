import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CheckpointStore } from "./acp/checkpoints/store";
import { GatewayTokens } from "./acp/gateway-token";
import { HookApprovals } from "./acp/hooks/approvals";
import { createDirectSetting } from "./acp/preview/direct/setting";
import { RemovedDevices } from "./acp/removed-devices";
import { WorktreeKeeps } from "./acp/worktree-keeps";
import { createSettingsStore } from "./browser/settings";
import { SavedSessionIds } from "./device/saved-session-ids";
import { StateFile } from "./state-file";

let folder: string;
/** There, and not readable on any system: a folder in the file's place. */
let file: string;

beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), "neore-state-"));
    file = path.join(folder, "state.json");
    mkdirSync(file);
    vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
    expect(statSync(file).isDirectory()).toBe(true);
    vi.restoreAllMocks();
    rmSync(folder, { force: true, recursive: true });
});

describe("a state file that is there and cannot be read", () => {
    it("is never written over, unlike one that is not there yet", () => {
        const stored = new StateFile(file);

        expect(stored).toMatchObject({ isUnreadable: true, text: undefined });
        expect(() => {
            stored.write("{}");
        }).toThrow("could not be read");

        const next = path.join(folder, "sub", "new.json");

        new StateFile(next).write("{}");

        expect(new StateFile(next)).toMatchObject({ isUnreadable: false, text: "{}" });
    });

    it("signs no browser profile out", () => {
        const settings = createSettingsStore(file);

        expect(settings.get()).toMatchObject({ enabled: false, signOut: false });
        expect(() => settings.update({ enabled: true })).toThrow("could not be read");
    });

    it("does not switch direct connections on for a person who may have switched them off", () => {
        expect(createDirectSetting(file).get()).toBe(false);
    });

    it("approves no hook, and says why one cannot be approved", () => {
        const approvals = new HookApprovals(file);

        expect(approvals.get("agent", "/work")).toBeUndefined();
        expect(() => {
            approvals.approve("agent", "/work", "hash");
        }).toThrow("could not be read");
    });

    it("lets a session go on, and does not claim to know the saved ones", () => {
        const ids = new SavedSessionIds(file);

        ids.record("here", "session-1");

        expect(ids.ids("here")).toEqual(["session-1"]);
        expect(ids.listed("here")).toBe(false);
    });

    it("keeps the computers that were removed on the web, and knows the ones it is told of now", () => {
        const removed = new RemovedDevices(file, () => {});

        removed.add("dev1");

        expect(removed.has("dev1")).toBe(true);
    });

    it("counts every worktree as kept", async () => {
        const keeps = new WorktreeKeeps(file);

        await keeps.prune(new Set());

        await expect(keeps.has("f1", "0a1b2c3d")).resolves.toBe(true);
    });

    it("gives no empty list of checkpoints, which the next one would be saved into", async () => {
        const store = await CheckpointStore.open({ dataDirectory: path.join(folder, "data"), env: process.env, rootId: "root", shared: [] });

        mkdirSync(path.join(store.directory, "index.json"));

        await expect(store.readIndex()).rejects.toThrow("EISDIR");
    });

    it("keeps the gateway tokens the run before still had to revoke", async () => {
        const log = vi.fn();
        const tokens = new GatewayTokens({ log, requests: { post: vi.fn() } as never, stateFile: file, url: "https://gateway.example" });

        await tokens.settleAll();

        expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("could not be read"));
    });
});
