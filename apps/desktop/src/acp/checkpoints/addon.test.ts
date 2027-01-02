/**
 * A restore through the BUILT addon (`packages/device-core-node`): the engine here and the real confined writer together, stopped inside a file and
 * then finished or undone. The other tests use a plain-`fs` stand-in for the writer, which cannot show a difference between the two. Skipped where the
 * addon is not built; on Linux in CI it is, so a missing one fails (`move/addon.test.ts` says how it gets there).
 */
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";

import { blockId, diffBlocks } from "@neore/ai/utils/diff-blocks";
import { afterAll, describe, expect, it } from "vitest";

import type { DeviceCore } from "../../device/types";
import { unifiedDiff } from "../unified-diff";
import { Checkpoints, coreWriter } from "./index";
import { CheckpointStore } from "./store";
import type { Journal, Stopped } from "./types";
import type { RootWriter } from "./writer";

interface Addon {
    DeviceCore: new (dataFolder: string, onEvent: (event: string) => void) => DeviceCore;
    isSecretPath: (relativePath: string) => boolean;
}

const load = (): Addon | undefined => {
    try {
        return createRequire(import.meta.url)("@neore/device-core-node") as Addon;
    } catch {
        return undefined;
    }
};

const addon = process.platform === "win32" ? undefined : load();
const mustBeBuilt = process.env.CI !== undefined && process.env.CI !== "" && process.platform === "linux";
const LEFT = /^\.neore-restore-/u;
const FILES = ["a.txt", "sub/m.txt", "z.txt"];
const cleanups: string[] = [];

afterAll(() => {
    for (const folder of cleanups) {
        rmSync(folder, { force: true, recursive: true });
    }
});

/** A folder whose three files a turn has rewritten, and a restore to before it whose writer can be stopped inside a file. */
const makeRestore = async ({ DeviceCore: Core, isSecretPath }: Addon) => {
    const made = mkdtempSync(path.join(tmpdir(), "restore-core-"));
    const base = realpathSync(made);
    const folder = path.join(base, "folder");
    const data = path.join(base, "data");
    const root = { folderId: "folder-1", path: folder };
    const stop: { at?: string } = {};

    cleanups.push(base);
    mkdirSync(path.join(folder, "sub"), { recursive: true });
    mkdirSync(data);
    writeFileSync(
        path.join(data, "device.json"),
        JSON.stringify({
            acpConsents: [{ agentKey: "agent", folderId: root.folderId, folderLabel: "repo", folderPath: folder }],
            folderFeatures: { [root.folderId]: { checkpoints: true, files: false, worktrees: false } },
        }),
    );

    const real = coreWriter(new Core(data, () => undefined), root);
    const writer: RootWriter = {
        ...real,
        writeFile: (relativePath, bytes, executable, expected) => {
            if (stop.at !== relativePath) {
                real.writeFile(relativePath, bytes, executable, expected);

                return;
            }

            // What the real writer has on the disk between its two steps (`install`), which nothing here can hold it at.
            const beside = (name: string): string => path.join(folder, path.dirname(relativePath), name);

            delete stop.at;
            writeFileSync(beside(".neore-restore-7-0-1"), bytes);
            renameSync(path.join(folder, relativePath), beside(".neore-restore-7-1-1"));

            throw new Error("the app stopped here");
        },
    };
    const checkpoints = new Checkpoints({
        dataDirectory: data,
        enabled: () => true,
        isSecret: isSecretPath,
        rootBusy: () => false,
        shared: () => [folder],
        writerFor: () => writer,
    });
    const writeAll = (text: string): void => {
        for (const file of FILES) {
            writeFileSync(path.join(folder, file), `${file} ${text}\n`);
        }
    };

    writeAll("old");

    const { id } = await checkpoints.beforeTurn(root, { sessionId: "s1", turnId: "t1" });

    writeAll("new and longer");
    await checkpoints.afterTurn(root, "t1");

    const planned = await checkpoints.plan(root, id);

    if (planned.status !== "planned") {
        throw new Error(planned.phrase);
    }

    return {
        apply: async () => await checkpoints.apply(root, id, planned.plan.token, [0, 1, 2]),
        checkpoints,
        data,
        folder,
        read: () => FILES.map((file) => readFileSync(path.join(folder, file), "utf8")),
        root,
        stop,
    };
};

const all = (text: string): string[] => FILES.map((file) => `${file} ${text}\n`);

describe("a restore through the built addon", () => {
    it.runIf(mustBeBuilt)("is built where CI runs this test", () => {
        expect(addon, "run `pnpm --filter @neore/device-core-node run build` before the desktop tests").toBeDefined();
    });

    it.skipIf(addon === undefined)("undoes one block and puts it back, keeping CRLF line ends, the missing last one and the executable bit", async () => {
        const made = await makeRestore(addon as Addon);
        const file = path.join(made.folder, "a.txt");
        const before = Array.from({ length: 20 }, (_, index) => `line ${index}`).join("\r\n");
        const after = before.replace("line 1\r\n", "first\r\n").replace("line 18", "last");
        const mode = (): number => statSync(file).mode % 0o1000;

        writeFileSync(file, before);
        chmodSync(file, 0o755);

        const { id } = await made.checkpoints.beforeTurn(made.root, { sessionId: "s1", turnId: "t2" });

        writeFileSync(file, after);
        await made.checkpoints.afterTurn(made.root, "t2");

        const [first] = diffBlocks(unifiedDiff("a.txt", before, after).patch);
        const block = await blockId(first as { path: string; text: string });

        await expect(made.checkpoints.block(made.root, id, block, false)).resolves.toMatchObject({ result: { phrase: "restored", restored: 1 }, status: "done" });
        expect(readFileSync(file, "utf8")).toBe(before.replace("line 18", "last"));
        expect(mode()).toBe(0o755);

        await expect(made.checkpoints.block(made.root, id, block, true)).resolves.toMatchObject({ result: { phrase: "restored", restored: 1 }, status: "done" });
        expect(readFileSync(file, "utf8")).toBe(after);
        expect(mode()).toBe(0o755);
    });

    it.skipIf(addon === undefined).each([
        ["finish", "old"],
        ["undo", "new and longer"],
    ] as const)("can be ended with a %s after a stop inside a file, and after a second one", async (action, text) => {
        const made = await makeRestore(addon as Addon);

        made.stop.at = "sub/m.txt";
        await expect(made.apply()).rejects.toThrow("the app stopped here");
        expect(readdirSync(path.join(made.folder, "sub"))).not.toContain("m.txt");

        const [journal] = await made.checkpoints.interrupted(made.root);

        made.stop.at = "z.txt";
        await expect(made.checkpoints.finish(made.root, journal?.id ?? "")).rejects.toThrow("the app stopped here");
        expect(readdirSync(made.folder)).not.toContain("z.txt");

        expect(await made.checkpoints[action](made.root, journal?.id ?? "")).toMatchObject({ phrase: "restored", skipped: 0 });
        expect(made.read()).toEqual(all(text));
        // What had been made ready for the two stopped files is all that stays.
        expect([...readdirSync(made.folder), ...readdirSync(path.join(made.folder, "sub"))].filter((name) => LEFT.test(name))).toHaveLength(2);
    });

    // The super-user is stopped by no permission.
    const isBuiltForAPerson = addon !== undefined && process.getuid?.() !== 0;

    it.runIf(isBuiltForAPerson).each(
        (["finish", "undo"] as const).flatMap((action) => [
            [action, "a.txt", "the whole folder cannot be listed", ".", 0o311, ["denied"]],
            [action, "sub/m.txt", "its folder cannot be listed", "sub", 0o311, ["denied"]],
            // Linux opens a folder it may not enter, and is refused at the file; macOS does not open it.
            [action, "sub/m.txt", "its folder cannot be entered", "sub", 0o000, ["denied", "in_the_way"]],
            [action, "sub/m.txt", "its folder cannot be written", "sub", 0o555, ["denied"]],
            [action, "sub/m.txt", "a link is in the way", "sub", undefined, ["in_the_way"]],
        ] as const),
    )("%s: stays open with %s aside while %s", async (action, file, _what, where, mode, reasons) => {
        const made = await makeRestore(addon as Addon);
        const at = path.join(made.folder, where);

        made.stop.at = file;
        await expect(made.apply()).rejects.toThrow("the app stopped here");

        const [journal] = await made.checkpoints.interrupted(made.root);
        const id = journal?.id ?? "";

        if (mode === undefined) {
            renameSync(at, `${at}-moved`);
            symlinkSync(`${at}-moved`, at);
        } else {
            chmodSync(at, mode);
        }

        try {
            for (const click of ["finish", "undo"] as const) {
                // eslint-disable-next-line no-await-in-loop -- one after the other
                const result = (await made.checkpoints[click](made.root, id)) as Stopped;

                expect(reasons, click).toContain(result.stopped);
            }
        } finally {
            if (mode === undefined) {
                rmSync(at);
                renameSync(`${at}-moved`, at);
            } else {
                chmodSync(at, 0o755);
            }
        }

        expect(await made.checkpoints[action](made.root, id)).toMatchObject({ phrase: "restored", skipped: 0 });
        expect(made.read()).toEqual(all(action === "finish" ? "old" : "new and longer"));
    });

    it.runIf(isBuiltForAPerson).each(["finish", "undo"] as const)("%s: stays open with a file aside in a read-only folder, though the journal is a row behind", async (action) => {
        const made = await makeRestore(addon as Addon);
        const sub = path.join(made.folder, "sub");

        made.stop.at = "sub/m.txt";
        await expect(made.apply()).rejects.toThrow("the app stopped here");

        const [journal] = await made.checkpoints.interrupted(made.root);
        const id = journal?.id ?? "";
        const store = await CheckpointStore.open({ dataDirectory: made.data, env: process.env, rootId: made.root.folderId, shared: [made.folder] });

        // As before the write that a power cut lost: the first row is not noted as done, and is the one that is named.
        await store.writeJournal(id, {
            ...(journal as Journal),
            ops: (journal as Journal).ops.map((op) => {
                return { ...op, done: false };
            }),
            running: "a.txt",
        });
        chmodSync(sub, 0o555);

        const result = await made.checkpoints[action](made.root, id);

        chmodSync(sub, 0o755);
        expect(result).toEqual({ stopped: "denied" });
        expect(await made.checkpoints.interrupted(made.root)).toHaveLength(1);

        expect(await made.checkpoints[action](made.root, id)).toMatchObject({ phrase: "restored", skipped: 0 });
        expect(made.read()).toEqual(all(action === "finish" ? "old" : "new and longer"));
    });

    it.runIf(addon !== undefined).each(["finish", "undo"] as const)("%s: gives a file that changed while it was aside its name back, and says that one was left", async (action) => {
        const made = await makeRestore(addon as Addon);
        const sub = path.join(made.folder, "sub");

        made.stop.at = "sub/m.txt";
        await expect(made.apply()).rejects.toThrow("the app stopped here");
        appendFileSync(path.join(sub, ".neore-restore-7-1-1"), "more\n");

        const [journal] = await made.checkpoints.interrupted(made.root);

        expect(await made.checkpoints[action](made.root, journal?.id ?? "")).toMatchObject({ phrase: "partly_restored", skipped: 1 });
        expect(readFileSync(path.join(sub, "m.txt"), "utf8")).toBe("sub/m.txt new and longer\nmore\n");
        expect(new Set(readdirSync(sub))).toEqual(new Set([".neore-restore-7-0-1", "m.txt"]));
    });

    it.runIf(isBuiltForAPerson)("is not held up by a link in the way of a file it had not begun", async () => {
        const made = await makeRestore(addon as Addon);
        const sub = path.join(made.folder, "sub");

        made.stop.at = "a.txt";
        await expect(made.apply()).rejects.toThrow("the app stopped here");

        const [journal] = await made.checkpoints.interrupted(made.root);

        renameSync(sub, `${sub}-moved`);
        symlinkSync(`${sub}-moved`, sub);

        expect(await made.checkpoints.finish(made.root, journal?.id ?? "")).toMatchObject({ phrase: "partly_restored", restored: 2, skipped: 1 });
        expect(readFileSync(path.join(`${sub}-moved`, "m.txt"), "utf8")).toBe("sub/m.txt new and longer\n");
    });
});
