import { linkSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import type { World } from "../testing/checkpoint-world";
import { git, trackedWorlds } from "../testing/checkpoint-world";
import { capture } from "./capture";
import { CAPTURE_MS } from "./exclude";
import { CheckpointStore, STORE_SHARED } from "./store";
import { listTree, readBlobs } from "./tree";

const world = trackedWorlds();

const turn = { sessionId: "s1", turnId: "t1" };

/** What the first checkpoint's `before` tree holds, by path. */
const recorded = async (made: World, which: "after" | "before" = "before"): Promise<Record<string, string>> => {
    const [record] = await made.checkpoints.list(made.root);
    const state = record?.[which];

    if (state?.status !== "recorded") {
        throw new Error(`${which} was not recorded`);
    }

    const store = await CheckpointStore.open({ dataDirectory: made.dataDirectory, env: process.env, rootId: "f1", shared: made.shared });
    const run = store.gitFor(undefined);
    const tree = await listTree(run, state.tree);
    const blobs = await readBlobs(run, Array.from(tree.values(), (entry) => entry.oid));

    return Object.fromEntries(Array.from(tree, ([file, entry]) => [file, entry.mode === "120000" ? `-> ${blobs.get(entry.oid)?.toString("utf8") ?? ""}` : (blobs.get(entry.oid)?.toString("latin1") ?? "")]));
};

describe("what a capture records", () => {
    it("records files and links, and leaves out secrets, big files, hard links, nested repositories, .git and what the rules ignore", async () => {
        const made = world();

        made.write("a.txt", "one\n");
        made.write("src/b.ts", "two\n");
        made.write(".gitignore", "*.log\nbuild/\n");
        made.write("run.log", "ignored\n");
        made.write("build/out.js", "ignored\n");
        made.write(".env", "TOKEN=1\n");
        made.write("keys/server.pem", "key\n");
        made.write("huge.bin", "x".repeat(5 * 1024 * 1024 + 1));
        made.write("shared.txt", "linked twice\n");
        linkSync(path.join(made.folder, "shared.txt"), path.join(made.folder, "second-name.txt"));
        symlinkSync("src/b.ts", path.join(made.folder, "to-b"));
        made.write("vendor/lib/.git/HEAD", "ref: refs/heads/main\n");
        made.write("vendor/lib/code.js", "nested repository\n");
        git(made.folder, "init", "-q");

        const event = await made.checkpoints.beforeTurn(made.root, turn);

        expect(event).toMatchObject({ kind: "checkpoint", state: "before", status: "recorded" });
        expect(await recorded(made)).toEqual({
            ".gitignore": "*.log\nbuild/\n",
            "a.txt": "one\n",
            "src/b.ts": "two\n",
            "to-b": "-> src/b.ts",
        });
    });

    it("leaves out names it cannot record, without failing the capture or inventing a restore row", async () => {
        const made = world();

        made.write("kept.txt", "kept\n");
        // A name that starts like a pathspec, one the writer refuses (`:`), and names git will not hold in a tree.
        made.write(":!kept.txt", "pathspec\n");
        made.write("a:b.txt", "colon\n");
        made.write(".GIT", "git\n");

        const event = await made.checkpoints.beforeTurn(made.root, turn);

        expect(event).toMatchObject({ fileCount: 1, status: "recorded" });
        expect(await recorded(made)).toEqual({ "kept.txt": "kept\n" });

        const [record] = await made.checkpoints.list(made.root);
        const plan = await made.checkpoints.plan(made.root, record?.id ?? "");

        expect(plan).toMatchObject({ plan: { rows: [] }, status: "planned" });
    });

    it("keeps the rules of a .gitignore that ignores itself, so the next state is read under them", async () => {
        const made = world();

        made.write(".gitignore", ".gitignore\nbuild/\n");
        made.write("build/out.js", "generated\n");
        made.write("src/a.ts", "a\n");

        await made.checkpoints.beforeTurn(made.root, turn);
        // The second state is read under the rules the first one recorded.
        await made.checkpoints.afterTurn(made.root, turn.turnId);

        const after = await recorded(made, "after");

        expect(new Set(Object.keys(after))).toEqual(new Set([".gitignore", "src/a.ts"]));
    });

    it("records a root whose own path has a newline in it", async () => {
        const made = world({ folderName: "project\ncopy" });

        made.write("a.txt", "one\n");

        const event = await made.checkpoints.beforeTurn(made.root, turn);

        expect(event).toMatchObject({ fileCount: 1, status: "recorded" });
        expect(await recorded(made)).toEqual({ "a.txt": "one\n" });
    });

    it("leaves out a link whose target is not text, rather than recording another link", async () => {
        const made = world();

        made.write("a.txt", "one\n");
        symlinkSync(Buffer.from([0x74, 0xff, 0x6f]), path.join(made.folder, "odd"));
        symlinkSync("a.txt", path.join(made.folder, "fine"));

        await made.checkpoints.beforeTurn(made.root, turn);
        expect(await recorded(made)).toEqual({ "a.txt": "one\n", fine: "-> a.txt" });
    });

    it("says a state was not recorded when its record cannot be written, and the prompt goes on", async () => {
        const made = world();

        made.write("a.txt", "one\n");
        await made.checkpoints.beforeTurn(made.root, turn);
        // The index can no longer be written (a full disk looks the same): a folder is where its file should be.
        const index = path.join(made.dataDirectory, "checkpoints", "f1", "index.json");

        rmSync(index);
        mkdirSync(index);

        expect(await made.checkpoints.beforeTurn(made.root, { sessionId: "s1", turnId: "t2" })).toMatchObject({ reason: "unreadable", status: "not_recorded" });
    });

    it("keeps every byte: line endings, attributes and filters of the folder change nothing", async () => {
        const made = world();
        const crlf = "line one\r\nline two\r\n$Id$\r\n";
        const binary = Buffer.from([0, 1, 2, 0xff, 0x0d, 0x0a, 0xfe]).toString("latin1");

        made.write(".gitattributes", "* text eol=crlf\n*.txt ident\n*.bin -text filter=hostile\n");
        made.write("crlf.txt", crlf);
        made.write("blob.bin", Buffer.from(binary, "latin1"));

        await made.checkpoints.beforeTurn(made.root, turn);

        const files = await recorded(made);

        expect(files["crlf.txt"]).toBe(crlf);
        expect(files["blob.bin"]).toBe(binary);
    });

    it("takes the ignore rules from the state it follows: a rule the agent adds during a turn does not hide what it changed", async () => {
        const made = world();

        made.write(".gitignore", "*.log\n");
        made.write("src/a.ts", "v1\n");
        await made.checkpoints.beforeTurn(made.root, turn);

        // The agent hides src/ and then edits a file in it.
        made.write(".gitignore", "*.log\nsrc/\n");
        made.write("src/a.ts", "v2 by the agent\n");
        await made.checkpoints.afterTurn(made.root, turn.turnId);

        const after = await recorded(made, "after");

        expect(after["src/a.ts"]).toBe("v2 by the agent\n");
        expect(after[".gitignore"]).toBe("*.log\nsrc/\n");
    });

    it("reads the folder's ignore rules fresh at the start of each turn: a rule edited between two turns changes what the second `before` records", async () => {
        const made = world();

        made.write(".gitignore", "*.log\n");
        made.write("a.ts", "code\n");
        made.write("debug.log", "noise\n");
        await made.checkpoints.beforeTurn(made.root, turn);
        await made.checkpoints.afterTurn(made.root, turn.turnId);

        // The person (between turns) stops ignoring logs and starts ignoring the source file.
        made.write(".gitignore", "a.ts\n");
        await made.checkpoints.beforeTurn(made.root, { sessionId: "s1", turnId: "t2" });

        const [first, second] = await made.checkpoints.list(made.root);
        const store = await CheckpointStore.open({ dataDirectory: made.dataDirectory, env: process.env, rootId: "f1", shared: made.shared });
        const filesOf = async (state: NonNullable<typeof first>["before"]): Promise<string[]> => {
            if (state.status !== "recorded") {
                return [];
            }

            const tree = await listTree(store.gitFor(undefined), state.tree);

            return Object.keys(Object.fromEntries(tree)).toSorted((left, right) => left.localeCompare(right));
        };

        expect(await filesOf(first?.before as never)).toEqual([".gitignore", "a.ts"]);
        // Under the old rules the second `before` would still have left `debug.log` out and kept `a.ts`.
        expect(await filesOf(second?.before as never)).toEqual([".gitignore", "debug.log"]);
    });

    it("creates no objects when nothing changed, and records the same tree", async () => {
        const made = world();

        made.write("a.txt", "one\n");

        const first = await made.checkpoints.beforeTurn(made.root, turn);
        const store = await CheckpointStore.open({ dataDirectory: made.dataDirectory, env: process.env, rootId: "f1", shared: made.shared });
        const count = (): string => git(store.gitDir, "count-objects", "-v").split("\n").find((line) => line.startsWith("count:")) ?? "";
        const objects = count();

        await made.checkpoints.afterTurn(made.root, turn.turnId);

        const [record] = await made.checkpoints.list(made.root);

        expect(first.status).toBe("recorded");
        expect(record?.after).toEqual(record?.before);
        expect(count()).toBe(objects);
    });

    it("says what it could not record and lets the prompt go on: git missing, disabled, a store inside a shared folder, too slow", async () => {
        const missing = world({ env: { PATH: "/nonexistent" } });

        missing.write("a.txt", "x");
        expect(await missing.checkpoints.beforeTurn(missing.root, turn)).toMatchObject({ reason: "git_missing", status: "not_recorded" });

        const off = world();

        off.set.enabled = false;
        expect(await off.checkpoints.beforeTurn(off.root, turn)).toMatchObject({ reason: "disabled", status: "not_recorded" });
        // No store was made for a folder whose switch is off.
        expect(await off.checkpoints.list(off.root)).toEqual([]);

        const inside = world({ shared: (_folder, dataDirectory) => [path.dirname(dataDirectory)] });

        inside.write("a.txt", "x");
        expect(await inside.checkpoints.beforeTurn(inside.root, turn)).toMatchObject({ reason: "unreadable", status: "not_recorded" });
        await expect(CheckpointStore.open({ dataDirectory: inside.dataDirectory, env: process.env, rootId: "f1", shared: inside.shared })).rejects.toThrow(STORE_SHARED);

        // A clock that runs past the deadline between steps: the capture is given up, not waited for.
        let at = 1_000_000;
        const slow = world({
            clock: () => {
                at += 3334;

                return at;
            },
        });

        slow.write("a.txt", "x");
        expect(await slow.checkpoints.beforeTurn(slow.root, turn)).toMatchObject({ reason: "too_slow", status: "not_recorded" });
    });

    it("refuses a store under a shared folder even when the folder it sits in is called `..data`", async () => {
        const made = world();
        const shared = path.join(made.folder, "projects");
        const dataDirectory = path.join(shared, "..data");

        mkdirSync(dataDirectory, { recursive: true });
        await expect(CheckpointStore.open({ dataDirectory, env: process.env, rootId: "f1", shared: [shared] })).rejects.toThrow(STORE_SHARED);
        // A sibling that only starts with two dots is outside, and is fine.
        await expect(CheckpointStore.open({ dataDirectory: path.join(made.folder, "..data2"), env: process.env, rootId: "f1", shared: [shared] })).resolves.toBeDefined();
    });

    it("keeps no path, name or content in what it lists", async () => {
        const made = world();

        made.write("secret-plans/roadmap.txt", "content that must stay here\n");
        await made.checkpoints.beforeTurn(made.root, turn);

        const listing = JSON.stringify(await made.checkpoints.list(made.root));

        expect(listing).not.toContain("roadmap");
        expect(listing).not.toContain("content that");
    });

    it("reads the folder's own ignore files for the very first state of a root", async () => {
        const made = world();

        mkdirSync(path.join(made.folder, "src"), { recursive: true });
        writeFileSync(path.join(made.folder, "src", ".gitignore"), "gen/\n");
        made.write("src/gen/x.ts", "generated\n");
        made.write("src/real.ts", "real\n");

        const store = await CheckpointStore.open({ dataDirectory: made.dataDirectory, env: process.env, rootId: "f1", shared: made.shared });

        await store.init();

        const first = await capture({ deadline: Date.now() + CAPTURE_MS, isSecret: () => false, now: Date.now, root: made.folder, store });

        expect(new Set(first.entries.keys())).toEqual(new Set(["src/.gitignore", "src/real.ts"]));
    });
});
