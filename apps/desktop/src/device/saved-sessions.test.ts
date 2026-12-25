import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HERE } from "./saved-place";
import { SavedSessionIds } from "./saved-session-ids";
import type { SavedSessionsOptions } from "./saved-sessions";
import { deletedNote, NO_SAVED_RECORD, removalNote, SavedSessions, succeeded, unpairNote, whyKept } from "./saved-sessions";

const A = `neore-${"a".repeat(32)}`;
const B = `neore-${"b".repeat(32)}`;
const C = `neore-${"c".repeat(32)}`;
const SERVER = { deviceId: "srv-1", name: "build-box" };
const OLDER_HOST = /build-box.*older than this app/u;
const BOTH_KEPT = /build-box: .*could not be reached.*old-box: .*older than this app/u;

let folder: string;

beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), "saved-sessions-"));
});

afterEach(() => {
    rmSync(folder, { force: true, recursive: true });
});

const failing = (word: string) => async (): Promise<number> => {
    throw new Error(word);
};

const make = (over: Partial<SavedSessionsOptions> = {}) => {
    const ids = new SavedSessionIds(path.join(folder, "ids.json"));
    const options = {
        endFirstParty: vi.fn(async () => {}),
        firstParty: vi.fn((_deviceId?: string) => true),
        forgetAllHere: vi.fn(async () => 5),
        forgetAllOn: vi.fn(async (_deviceId: string) => 7),
        forgetHere: vi.fn(async (list: string[]) => list.length),
        forgetOn: vi.fn(async (_deviceId: string, list: string[]) => list.length),
        log: vi.fn(),
    };

    return { ids, options, saved: new SavedSessions({ ...options, ids, ...over }) };
};

describe("deleting the sessions this app opened on a server", () => {
    it("sends exactly the ids opened there, never all", async () => {
        const { ids, options, saved } = make();

        ids.record("srv-1", A);
        ids.record("srv-1", B);
        ids.record("srv-2", C);

        await expect(saved.removeServer(SERVER)).resolves.toBe("deleted");
        expect(options.forgetOn).toHaveBeenCalledTimes(1);
        expect(options.forgetOn).toHaveBeenCalledWith("srv-1", [A, B]);
        expect(options.forgetAllOn).not.toHaveBeenCalled();
        // Its list goes with it; another server's stays.
        expect(ids.listed("srv-1")).toBe(false);
        expect(ids.ids("srv-2")).toEqual([C]);
    });

    it("sends a long list in requests the host takes", async () => {
        const { ids, options, saved } = make();
        const many = Array.from({ length: 450 }, (_, n) => `neore-${n.toString(16).padStart(32, "0")}`);

        for (const id of many) {
            ids.record("srv-1", id);
        }

        await saved.removeServer(SERVER);

        expect(options.forgetOn.mock.calls.map(([, chunk]) => chunk.length)).toEqual([200, 200, 50]);
        expect(options.forgetOn.mock.calls.flatMap(([, chunk]) => chunk)).toEqual(many);
    });

    it("deletes nothing and says so when there is no list for the server, and says nothing when there can be none", async () => {
        const { ids, options, saved } = make();

        await expect(saved.removeServer(SERVER)).resolves.toBe("unlisted");
        // The agent is not registered there: nothing to say.
        options.firstParty.mockReturnValue(false);

        await expect(saved.removeServer(SERVER)).resolves.toBe("deleted");
        // A list that was emptied by the person's own delete says none are left.
        options.firstParty.mockReturnValue(true);
        ids.record("srv-1", A);
        ids.clear("srv-1");

        await expect(saved.removeServer(SERVER)).resolves.toBe("deleted");
        expect(options.forgetOn).not.toHaveBeenCalled();
        expect(options.forgetAllOn).not.toHaveBeenCalled();
    });

    it("reports why a server was not cleaned and does not throw, keeping its list", async () => {
        const outcomes = await Promise.all(
            (
                [
                    ["unreachable", "unreachable"],
                    ["outdated", "outdated"],
                    ["failed", "failed"],
                    ["some text of ssh nobody expected", "unreachable"],
                ] as const
            ).map(async ([word, why]) => {
                const { ids, saved } = make({ forgetOn: failing(word) });

                ids.record("srv-1", A);

                return { kept: ids.ids("srv-1"), outcome: await saved.removeServer(SERVER), why };
            }),
        );

        for (const { kept, outcome, why } of outcomes) {
            expect(outcome).toBe(why);
            expect(kept).toEqual([A]);
        }
    });

    it("tries every server and names those whose saved sessions stay on them", async () => {
        const { ids, saved } = make({
            forgetOn: async (deviceId, list) => {
                if (deviceId === "srv-1") {
                    throw new Error("outdated");
                }

                return list.length;
            },
        });

        ids.record("srv-1", A);
        ids.record("srv-2", B);

        await expect(saved.removeServers([SERVER, { deviceId: "srv-2", name: "staging" }])).resolves.toEqual([{ name: "build-box", why: "outdated" }]);
    });

    it("words each reason", () => {
        expect(whyKept(new Error("outdated"))).toBe("outdated");
        expect(whyKept(new Error("failed"))).toBe("failed");
        expect(whyKept(new Error("unreachable"))).toBe("unreachable");
        expect(whyKept("x")).toBe("unreachable");
        expect(removalNote({ savedSessions: "deleted" })).toBe("Removed.");
        expect(removalNote({ savedSessions: "unreachable" })).toContain("could not be reached; they stay on it until you reach it again");
        expect(removalNote({ savedSessions: "outdated" })).toContain("older than this app");
        expect(removalNote({ savedSessions: "failed" })).toContain("could not delete them");
        expect(removalNote({ savedSessions: "unlisted" })).toContain("no record of which ones");
    });
});

describe("what the window's own buttons delete", () => {
    it("deletes one session by the id it is given and takes it off the list", async () => {
        const { ids, options, saved } = make();

        ids.record(HERE, A);
        ids.record(HERE, B);

        await expect(saved.forgetSession(A)).resolves.toBe(1);
        expect(options.forgetHere).toHaveBeenCalledWith([A]);
        expect(ids.ids(HERE)).toEqual([B]);
    });

    it("says there is no record when the core says the id is not one, and keeps any other failure as it is", async () => {
        const { saved } = make({ forgetHere: failing("not a saved session id") });

        await expect(saved.forgetSession("neore-1-42")).rejects.toThrow(NO_SAVED_RECORD);

        const other = make({ forgetHere: failing("saved sessions could not be deleted") });

        await expect(other.saved.forgetSession(A)).rejects.toThrow("saved sessions could not be deleted");
    });

    it("deletes all of them only when asked to, here and on a server", async () => {
        const { ids, options, saved } = make();

        ids.record(HERE, A);
        ids.record("srv-1", B);

        await expect(saved.forgetAllHere()).resolves.toBe(5);
        await expect(saved.forgetAllOn(SERVER)).resolves.toBe(7);
        expect(ids.ids(HERE)).toEqual([]);
        expect(ids.ids("srv-1")).toEqual([]);
        expect(options.forgetAllOn).toHaveBeenCalledWith("srv-1");

        const down = make({ forgetAllOn: failing("outdated") });

        await expect(down.saved.forgetAllOn(SERVER)).rejects.toThrow(OLDER_HOST);
    });

    it("words a count", () => {
        expect(deletedNote(0, false)).toBe("There was no saved record to delete.");
        expect(deletedNote(1, false)).toBe("Deleted.");
        expect(deletedNote(0, true)).toBe("There were no saved sessions to delete.");
        expect(deletedNote(1, true)).toBe("Deleted 1 saved session.");
        expect(deletedNote(4, true)).toBe("Deleted 4 saved sessions.");
    });

    it("tells a delete that finished from one that failed, without keeping the failure's text", async () => {
        const broken = async (): Promise<void> => {
            throw new Error("/Users/me/.neore/agent/sessions/x");
        };

        await expect(succeeded(async () => 1)).resolves.toBe(true);
        await expect(succeeded(broken)).resolves.toBe(false);
    });
});

describe("an unpair", () => {
    it("deletes this app's own ids here after ending the agent's sessions, and the ids opened since are not part of it", async () => {
        const { ids, options, saved } = make();

        ids.record(HERE, A);
        ids.record(HERE, B);
        saved.beginUnpair();
        // A session opened after the marker is another's.
        ids.record(HERE, C);

        await expect(saved.finishUnpair([])).resolves.toEqual([]);
        expect(options.endFirstParty.mock.invocationCallOrder[0]).toBeLessThan(options.forgetHere.mock.invocationCallOrder[0] ?? 0);
        expect(options.forgetHere).toHaveBeenCalledWith([A, B]);
        expect(options.forgetAllHere).not.toHaveBeenCalled();
        expect(ids.pending(HERE)).toEqual([]);
    });

    it("keeps the marker when the delete fails, says so, and deletes at the next start", async () => {
        const first = make({ forgetHere: failing("saved sessions could not be deleted") });

        first.ids.record(HERE, A);
        first.saved.beginUnpair();

        const notes = await first.saved.finishUnpair([]);

        expect(notes).toHaveLength(1);
        expect(notes[0]).toContain("on this computer could not all be deleted");
        expect(first.ids.pending(HERE)).toEqual([A]);

        // The app quit and starts again: a new object over the same file.
        const second = make();

        await second.saved.retryPending();

        expect(second.options.forgetHere).toHaveBeenCalledWith([A]);
        expect(second.ids.pending(HERE)).toEqual([]);
    });

    it("lists the ids again when the unpair does not happen", async () => {
        const { ids, options, saved } = make();

        ids.record(HERE, A);
        saved.beginUnpair();
        saved.cancelUnpair();

        expect(ids.ids(HERE)).toEqual([A]);
        await expect(saved.finishUnpair([])).resolves.toEqual([]);
        expect(options.forgetHere).not.toHaveBeenCalled();
    });

    it("says it deleted none here when it has no list for this computer", async () => {
        const { saved } = make();

        saved.beginUnpair();

        const [note] = await saved.finishUnpair([]);

        expect(note).toContain("no record of which saved agent sessions it opened on this computer");
    });

    it("names the servers that kept theirs and why", () => {
        expect(unpairNote(undefined, [])).toBeUndefined();
        expect(unpairNote("failed", [])).toContain("on this computer could not all be deleted");
        expect(unpairNote(undefined, [{ name: "build-box", why: "unreachable" }, { name: "old-box", why: "outdated" }])).toMatch(BOTH_KEPT);
    });

    it("deletes this computer's ids when a pairing replaces another device's, and drops the lists of the servers it forgot", async () => {
        const { ids, options, saved } = make();

        ids.record(HERE, A);
        ids.record("srv-1", B);

        await expect(saved.retireForNewPairing()).resolves.toEqual([]);
        expect(options.forgetHere).toHaveBeenCalledWith([A]);

        await saved.retryPending();

        expect(ids.listed("srv-1")).toBe(false);
        // Nothing of the server was asked: the core forgot it with the pairing.
        expect(options.forgetOn).not.toHaveBeenCalled();
    });

    it("still deletes when ending the sessions failed, and says nothing of it to the person", async () => {
        const { ids, options, saved } = make({
            endFirstParty: async () => {
                throw new Error("x");
            },
        });

        ids.record(HERE, A);
        saved.beginUnpair();

        await expect(saved.finishUnpair([])).resolves.toEqual([]);
        expect(options.forgetHere).toHaveBeenCalledWith([A]);
        expect(options.log).toHaveBeenCalled();
    });
});
