import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
    clearPendingUpdate,
    compareVersions,
    countFailedStart,
    createUpdateStart,
    decideUpdateOutcome,
    parsePendingUpdate,
    parseUpdateFailures,
    PENDING_UPDATE_FILE,
    readPendingUpdate,
    UPDATE_FAILURES_FILE,
    writePendingUpdate,
} from "./update-notice.js";

describe("compareVersions", () => {
    it("orders by major, minor and patch", () => {
        expect(compareVersions("1.2.3", "1.2.4")).toBe(-1);
        expect(compareVersions("1.10.0", "1.9.9")).toBe(1);
        expect(compareVersions("v2.0.0", "2.0.0")).toBe(0);
        expect(compareVersions("1.2.3-beta.1", "1.2.3")).toBe(0);
    });

    it("says nothing for a string that is not a version", () => {
        expect(compareVersions("nightly", "1.0.0")).toBeUndefined();
    });
});

describe("decideUpdateOutcome", () => {
    it("has nothing to say without a downloaded update", () => {
        expect(decideUpdateOutcome(undefined, "1.0.0")).toStrictEqual({ kind: "none" });
    });

    it("forgets an update that is now the running version", () => {
        expect(decideUpdateOutcome({ version: "1.1.0" }, "1.1.0")).toStrictEqual({ kind: "applied" });
        expect(decideUpdateOutcome({ version: "1.1.0" }, "1.2.0")).toStrictEqual({ kind: "applied" });
    });

    it("tells the person once when the restarted app is still on the old version", () => {
        expect(decideUpdateOutcome({ version: "1.1.0" }, "1.0.0")).toStrictEqual({ current: "1.0.0", kind: "not-applied", version: "1.1.0" });
        expect(decideUpdateOutcome({ noticed: true, version: "1.1.0" }, "1.0.0")).toStrictEqual({ kind: "still-pending" });
    });
});

describe("the pending update file", () => {
    let temporaryDirectory: string;

    beforeEach(() => {
        temporaryDirectory = mkdtempSync(path.join(os.tmpdir(), "neore-update-"));
    });

    afterEach(() => {
        rmSync(temporaryDirectory, { force: true, recursive: true });
    });

    it("round-trips and clears", () => {
        const file = path.join(temporaryDirectory, PENDING_UPDATE_FILE);

        expect(readPendingUpdate(file)).toBeUndefined();
        writePendingUpdate(file, { version: "1.1.0" });
        expect(readPendingUpdate(file)).toStrictEqual({ version: "1.1.0" });
        writePendingUpdate(file, { noticed: true, version: "1.1.0" });
        expect(readPendingUpdate(file)).toStrictEqual({ noticed: true, version: "1.1.0" });
        clearPendingUpdate(file);
        expect(readPendingUpdate(file)).toBeUndefined();
    });

    it("ignores a file that is not a version record", () => {
        expect(parsePendingUpdate("not json")).toBeUndefined();
        expect(parsePendingUpdate("{\"version\":\"latest\"}")).toBeUndefined();
        expect(parsePendingUpdate("{\"version\":1}")).toBeUndefined();
    });
});

describe("countFailedStart", () => {
    it("tells the person on the third failed start and not again in the same streak", () => {
        const first = countFailedStart(undefined);
        const second = countFailedStart(first.next);
        const third = countFailedStart(second.next);
        const fourth = countFailedStart(third.next);

        expect([first.notify, second.notify, third.notify, fourth.notify]).toStrictEqual([false, false, true, false]);
        expect(fourth.next).toStrictEqual({ failures: 4, noticed: true });
    });

    it("starts over from a record it cannot read", () => {
        expect(parseUpdateFailures("not json")).toBeUndefined();
        expect(parseUpdateFailures("{\"failures\":\"2\"}")).toBeUndefined();
        expect(parseUpdateFailures("{\"failures\":-1}")).toBeUndefined();
    });
});

describe("createUpdateStart", () => {
    let temporaryDirectory: string;
    let file: string;

    beforeEach(() => {
        temporaryDirectory = mkdtempSync(path.join(os.tmpdir(), "neore-update-"));
        file = path.join(temporaryDirectory, UPDATE_FAILURES_FILE);
    });

    afterEach(() => {
        rmSync(temporaryDirectory, { force: true, recursive: true });
    });

    it("counts a start once when its failure is reported twice", () => {
        const notified = [1, 2, 3].map(() => {
            const start = createUpdateStart(file);

            return [start.failed(), start.failed()];
        });

        expect(notified).toStrictEqual([
            [false, false],
            [false, false],
            [true, false],
        ]);
    });

    it("ends the streak on a success, so the next one is told again", () => {
        const fail = (): boolean => createUpdateStart(file).failed();

        expect([fail(), fail(), fail()]).toStrictEqual([false, false, true]);
        createUpdateStart(file).succeeded();
        expect([fail(), fail(), fail()]).toStrictEqual([false, false, true]);
    });

    it("ends the streak when a later look of the same start works", () => {
        const start = createUpdateStart(file);

        start.failed();
        expect(existsSync(file)).toBe(true);
        start.succeeded();
        expect(existsSync(file)).toBe(false);
    });

    it("does not count a start on which a look worked", () => {
        const start = createUpdateStart(file);

        start.succeeded();
        start.failed();

        expect(existsSync(file)).toBe(false);
    });
});
