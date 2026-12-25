import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HERE } from "./saved-place";
import { SavedSessionIds } from "./saved-session-ids";

// The list is written, and so synced, on each record: the cap below needs two thousand of them, and what a sync does is `atomic-file.test.ts`'s to show.
vi.mock("node:fs", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("node:fs")>()), fsyncSync: () => {} };
});

const A = `neore-${"a".repeat(32)}`;
const B = `neore-${"b".repeat(32)}`;
const C = `neore-${"c".repeat(32)}`;

let folder: string;
let file: string;

beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), "saved-ids-"));
    file = path.join(folder, "saved-session-ids.json");
});

afterEach(() => {
    rmSync(folder, { force: true, recursive: true });
});

describe("the list of the saved sessions this app opened", () => {
    it("keeps the ids per place across a restart and nothing but ids", () => {
        const ids = new SavedSessionIds(file);

        ids.record(HERE, A);
        ids.record(HERE, A);
        ids.record("srv-1", B);

        const again = new SavedSessionIds(file);

        expect(again.ids(HERE)).toEqual([A]);
        expect(again.ids("srv-1")).toEqual([B]);
        // Written whole and renamed in: no temporary file is left, and the file holds ids and the version.
        expect(readdirSync(folder)).toEqual(["saved-session-ids.json"]);
        const written = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;

        expect(Object.keys(written).toSorted((a, b) => a.localeCompare(b))).toEqual(["ids", "pending", "version"]);
    });

    it("tells a place with an empty list from one with none", () => {
        const ids = new SavedSessionIds(file);

        expect(ids.listed(HERE)).toBe(false);

        ids.record(HERE, A);
        ids.clear(HERE);

        expect(ids.listed(HERE)).toBe(true);
        expect(ids.ids(HERE)).toEqual([]);

        ids.forget(HERE);

        expect(ids.listed(HERE)).toBe(false);
    });

    it("drops what is not an id, whatever a damaged file holds", () => {
        writeFileSync(file, JSON.stringify({ ids: { bad: "no", [HERE]: [A, "../../etc/passwd", 7, "a b", "x".repeat(100)] }, pending: { [HERE]: [B, null] }, version: 1 }));

        const ids = new SavedSessionIds(file);

        expect(ids.ids(HERE)).toEqual([A]);
        expect(ids.pending(HERE)).toEqual([B]);
        expect(ids.listed("bad")).toBe(false);

        ids.record(HERE, "../x");

        expect(ids.ids(HERE)).toEqual([A]);
        expect(new SavedSessionIds(path.join(folder, "none.json")).ids(HERE)).toEqual([]);

        writeFileSync(file, "not json");

        expect(new SavedSessionIds(file).ids(HERE)).toEqual([]);
    });

    it("marks a place's ids as pending before an unpair, and a quit in between loses none", () => {
        const ids = new SavedSessionIds(file);

        ids.record(HERE, A);
        ids.record(HERE, B);

        expect(ids.retire(HERE)).toEqual([A, B]);
        // A new session after the marker is its own: it is not in the pending list.
        ids.record(HERE, C);

        const restarted = new SavedSessionIds(file);

        expect(restarted.pending(HERE)).toEqual([A, B]);
        expect(restarted.ids(HERE)).toEqual([C]);

        restarted.settle(HERE);

        expect(new SavedSessionIds(file).pending(HERE)).toEqual([]);
    });

    it("puts the ids back when the unpair does not happen", () => {
        const ids = new SavedSessionIds(file);

        ids.record(HERE, A);
        ids.retire(HERE);
        ids.restore(HERE);

        expect(ids.ids(HERE)).toEqual([A]);
        expect(ids.pending(HERE)).toEqual([]);
    });

    it("releases some ids, prunes the places that are gone and caps what it keeps", () => {
        const ids = new SavedSessionIds(file);

        ids.record(HERE, A);
        ids.record(HERE, B);
        ids.release(HERE, [A]);
        ids.record("gone", C);
        ids.prune([HERE]);

        expect(ids.ids(HERE)).toEqual([B]);
        expect(ids.listed("gone")).toBe(false);

        for (let n = 0; n < 2100; n += 1) {
            ids.record("busy", `neore-${n.toString(16).padStart(32, "0")}`);
        }

        expect(ids.ids("busy")).toHaveLength(2000);
        expect(ids.ids("busy").at(-1)).toBe(`neore-${(2099).toString(16).padStart(32, "0")}`);
    });
});
