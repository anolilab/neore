import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { canGoOnWithout, goOnWithout, isStateUnreadable, lostNote, StateFile } from "./state-file";

/** The files another program holds: a read of one fails, and a write would go through. */
const held = vi.hoisted(() => new Set<string>());

vi.mock("node:fs", async (importOriginal) => {
    const real = await importOriginal<typeof import("node:fs")>();

    return {
        ...real,
        readFileSync: (file: string, options: "utf8") => {
            if (held.has(file)) {
                throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
            }

            return real.readFileSync(file, options);
        },
    };
});

let folder: string;
let file: string;

const inFolder = (name: string, text: string): string => {
    const made = path.join(folder, name);

    writeFileSync(made, text);

    return made;
};
const onDisk = (name = file): string => {
    held.delete(name);

    return readFileSync(name, "utf8");
};

beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), "neore-state-"));
    file = path.join(folder, "state.json");
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(Atomics, "wait").mockReturnValue("timed-out");
    // The pauses between two reads are not what is looked at.
    vi.stubGlobal("setTimeout", (run: () => void) => setImmediate(run));
});

afterEach(() => {
    held.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(folder, { force: true, recursive: true });
});

describe("a state file that is there and cannot be read", () => {
    const hold = (text: string): void => {
        inFolder("state.json", text);
        held.add(file);
    };

    it("is never written over, unlike one that is not there yet", async () => {
        hold('{"a":1}');

        for (const stored of [new StateFile(file), await StateFile.open(file)]) {
            expect(stored).toMatchObject({ isLost: true, isUnreadable: true, text: undefined });
            expect(() => {
                stored.write("{}");
            }).toThrow("could not be read");
            // eslint-disable-next-line no-await-in-loop -- one after the other
            await expect(stored.replace("{}")).rejects.toSatisfy(isStateUnreadable);
        }

        expect(lostNote()).toContain(`${file} (another program holds it)`);
        expect(onDisk()).toBe('{"a":1}');

        const next = path.join(folder, "sub", "new.json");

        new StateFile(next).write("{}");

        expect(new StateFile(next)).toMatchObject({ isLost: false, isUnreadable: false, text: "{}" });
    });

    it("holds the start up once, not file by file", () => {
        const waited = vi.mocked(Atomics.wait);

        for (const name of ["a.json", "b.json", "c.json"]) {
            held.add(inFolder(name, "{}"));
            expect(new StateFile(path.join(folder, name)).isUnreadable).toBe(true);
        }

        // Three pauses for all of them; an earlier file of this run may have used them up.
        expect(waited.mock.calls.length).toBeLessThanOrEqual(3);
    });

    it("signs no browser profile out, and lets an unpair owe the sign-out without it", () => {
        const text = '{"enabled":true,"pairedAs":"desk-1"}';

        hold(text);

        const settings = createSettingsStore(file);

        expect(settings.get()).toMatchObject({ enabled: false, signOut: false });
        expect(() => settings.update({ enabled: true })).toThrow("could not be read");
        expect(settings.get().enabled).toBe(false);

        settings.update({ signOut: true });

        expect(settings.get().signOut).toBe(true);
        expect(onDisk()).toBe(text);
    });

    it("does not switch direct connections on for a person who may have switched them off", () => {
        hold('{"direct":false}');

        expect(createDirectSetting(file).get()).toBe(false);
    });

    it("approves no hook: one whose approval was refused is not approved", () => {
        hold('{"approvals":{},"version":2}');

        const approvals = new HookApprovals(file);

        expect(() => {
            approvals.approve("agent", "/work", "hash");
        }).toThrow("could not be read");
        expect(approvals.get("agent", "/work")).toBeUndefined();
        expect(onDisk()).toBe('{"approvals":{},"version":2}');
    });

    it("lets a session go on, claims to know none, and lists them all once it can be read", () => {
        hold('{"ids":{"here":["session-0"]},"pending":{},"version":1}');

        const ids = new SavedSessionIds(file);

        ids.record("here", "session-1");

        expect(ids.ids("here")).toEqual(["session-1"]);
        expect(ids.listed("here")).toBe(false);
        expect(onDisk()).toContain("session-0");

        ids.record("here", "session-2");

        expect(new SavedSessionIds(file).ids("here")).toEqual(["session-0", "session-1", "session-2"]);
        expect(ids.listed("here")).toBe(true);
    });

    it("keeps the computers that were removed on the web, and says of the others that it does not know", () => {
        hold('{"removed":["dev0"]}');

        const removed = new RemovedDevices(file, () => {});

        removed.add("dev1");

        expect([removed.standing("dev1"), removed.standing("dev0")]).toEqual([true, "unknown"]);
        expect(onDisk()).toBe('{"removed":["dev0"]}');
    });

    it("counts every worktree as kept, and says that one more cannot be written down", async () => {
        hold('{"keeps":["f1/11111111"]}');

        const keeps = new WorktreeKeeps(file);

        await expect(keeps.has("f1", "0a1b2c3d")).resolves.toBe(true);
        await expect(keeps.add("f1", "0a1b2c3d")).rejects.toThrow("could not be read");
        expect(onDisk()).toBe('{"keeps":["f1/11111111"]}');
    });

    it("gives no empty list of checkpoints, which the next one would be saved into", async () => {
        const store = await CheckpointStore.open({ dataDirectory: path.join(folder, "data"), env: process.env, rootId: "root", shared: [] });

        writeFileSync(store.indexPath, "{}");
        held.add(store.indexPath);

        await expect(store.readIndex()).rejects.toThrow("EBUSY");
    });

    it("asks for no gateway token whose revoke could not be written down", async () => {
        const text = '{"sessions":{}}';
        const mint = vi.fn(async () => {
            return { outcome: "token" as const, token: "t" };
        });

        hold(text);

        const tokens = new GatewayTokens({ requests: { mint, revoke: async () => true }, stateFile: file, url: "https://gateway.example" });
        const plan = async () => ({ gatewayRoute: true }) as never;

        await tokens.forStart({ folderId: "f1", sessionId: "s1" })?.plan(plan, "agent", null);

        expect(mint).not.toHaveBeenCalled();
        expect(onDisk()).toBe(text);

        // Read again at the next start's ask.
        await tokens.forStart({ folderId: "f1", sessionId: "s2" })?.plan(plan, "agent", null);

        expect(mint).toHaveBeenCalledTimes(1);
        expect(onDisk()).toContain("s2");
    });
});

describe("going on without a file that cannot be read", () => {
    it("gives nothing of it up when it can be read again by then", () => {
        inFolder("state.json", '{"a":1}');
        held.add(file);
        expect(new StateFile(file).isLost).toBe(true);
        held.delete(file);

        expect(goOnWithout()).toContain(`Quit Neore and start it again: ${file}`);
        expect(onDisk()).toBe('{"a":1}');
    });

    it("moves it out of the way, a folder in its place too, and saves again from then on", () => {
        mkdirSync(path.join(file, "x"), { recursive: true });

        const stored = new StateFile(file);

        expect(lostNote()).toContain(`${file} (a folder is in its place)`);
        goOnWithout();
        expect([stored.isLost, stored.isUnreadable, canGoOnWithout()]).toEqual([false, false, false]);

        stored.write("{}");

        expect(onDisk()).toBe("{}");
        expect(existsSync(path.join(`${file}.damaged.old`, "x"))).toBe(true);
    });

    it("goes on for this run when it cannot be moved away, says so, and saves nothing there", () => {
        inFolder("state.json", "{ torn");
        // Folders with something in them: no system moves a file onto that.
        mkdirSync(path.join(`${file}.damaged`, "x"), { recursive: true });
        mkdirSync(path.join(`${file}.damaged.old`, "x"), { recursive: true });

        const stored = new StateFile(file);

        expect(lostNote()).toContain("it is damaged and could not be moved aside");
        expect(goOnWithout()).toContain(`asks again at its next start: ${file}`);
        expect([stored.isLost, stored.isUnreadable, canGoOnWithout()]).toEqual([false, true, false]);
        expect(() => {
            stored.write("{}");
        }).toThrow("could not be read");
        expect(onDisk()).toBe("{ torn");
    });
});

describe("a damaged state file", () => {
    it.each(["{ torn", "", "null", "7"])("is set aside and not destroyed by the next write (%j)", (text) => {
        inFolder("state.json", text);

        const stored = new StateFile(file);

        expect(stored).toMatchObject({ isLost: true, isUnreadable: false, text: undefined });
        expect(readFileSync(`${file}.damaged`, "utf8")).toBe(text);

        // Written whole, so nothing of it is missing any more; the copy stays.
        stored.write("{}");

        expect(stored.isLost).toBe(false);
        expect(readFileSync(`${file}.damaged.old`, "utf8")).toBe(text);
    });

    it("that cannot be set aside is not written over", () => {
        inFolder("state.json", "{ torn");
        // A folder with something in it: no system moves a file onto that.
        new StateFile(path.join(`${file}.damaged`, "x")).write("{}");

        const stored = new StateFile(file);

        expect(stored.isUnreadable).toBe(true);
        expect(() => {
            stored.write("{}");
        }).toThrow("could not be read");
        expect(onDisk()).toBe("{ torn");
    });

    it("stays lost over restarts until the person goes on without it, and the copy stays", () => {
        inFolder("state.json", "{ torn");

        const later = (): StateFile => new StateFile(file);

        later();

        expect([later().isLost, later().isLost, canGoOnWithout()]).toEqual([true, true, true]);
        expect(lostNote()).toContain(file);

        goOnWithout();

        expect([later().isLost, canGoOnWithout()]).toEqual([false, false]);
        expect(lostNote()).toBeUndefined();
        expect(readFileSync(`${file}.damaged.old`, "utf8")).toBe("{ torn");
        expect(existsSync(file)).toBe(false);
    });

    it("that is a list keeps the rest unknown when something is added, over restarts too, until the person goes on without it", async () => {
        const [removedFile, keepsFile, idsFile] = ["removed.json", "keeps.json", "ids.json"].map((name) => inFolder(name, "{ torn")) as [string, string, string];

        new RemovedDevices(removedFile, () => {}).add("dev-a");
        await new WorktreeKeeps(keepsFile).add("f1", "0a1b2c3d");
        new SavedSessionIds(idsFile).record("here", "session-1");

        const later = async () => {
            const removed = new RemovedDevices(removedFile, () => {});
            const keeps = new WorktreeKeeps(keepsFile);
            const ids = new SavedSessionIds(idsFile);

            return {
                ids: [ids.ids("here"), ids.listed("here")],
                keeps: [await keeps.has("f1", "0a1b2c3d"), await keeps.has("f1", "ffeeddcc")],
                removed: [removed.standing("dev-a"), removed.standing("dev-b")],
            };
        };

        expect(await later()).toEqual({ ids: [["session-1"], false], keeps: [true, true], removed: [true, "unknown"] });

        goOnWithout();

        expect(await later()).toEqual({ ids: [["session-1"], true], keeps: [true, false], removed: [true, false] });
    });

    it("allows nothing it may have forbidden, also after a restart", async () => {
        inFolder("direct.json", "{ torn");
        inFolder("removed.json", "{ torn");
        inFolder("keeps.json", "{ torn");

        for (let start = 0; start < 2; start += 1) {
            expect(createDirectSetting(path.join(folder, "direct.json")).get()).toBe(false);
            expect(new RemovedDevices(path.join(folder, "removed.json"), () => {}).standing("dev0")).toBe("unknown");
            // eslint-disable-next-line no-await-in-loop -- one start after the other
            expect(await new WorktreeKeeps(path.join(folder, "keeps.json")).has("f1", "0a1b2c3d")).toBe(true);
        }
    });
});
