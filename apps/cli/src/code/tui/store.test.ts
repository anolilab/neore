import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { hasSecret, secretValues, withoutPartialSecret } from "../secrets";
import { gitBranch } from "./git-branch";
import { CodeStore, HIDDEN_TITLE, RETENTION_MS } from "./store";

/** Joined here, so no scanner takes a made-up key for one. */
const LOOKS_LIKE_A_KEY = `sk-${"abcd1234".repeat(2)}`;
const KEPT_OUT = /planted value|sk-abcd|private/u;
const state = { folder: "", now: 0 };

beforeEach(() => {
    state.folder = mkdtempSync(join(tmpdir(), "neore-store-"));
    state.now = 1_000_000;
});

afterEach(() => {
    rmSync(state.folder, { force: true, recursive: true });
});

const storeOf = (cwd = "/work", secrets: string[] = []): CodeStore => new CodeStore(join(state.folder, "config"), cwd, secrets, () => state.now);
const onDisk = (): string =>
    readdirSync(join(state.folder, "config"))
        .map((name) => readFileSync(join(state.folder, "config", name), "utf8"))
        .join("");

describe("what looks like a secret", () => {
    it.each([
        "use sk-ant-REDACTED",
        `ghp_${"abcd1234".repeat(3)}`,
        "my password is hunter22",
        ["API_KEY", "abcd1234"].join("="),
        ["Authorization: Bearer", "abcdefgh1234"].join(" "),
        ["postgres:/", "name:word@host", "db"].join("/"),
        ["-----BEGIN RSA", "PRIVATE KEY-----"].join(" "),
        "a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7",
        "eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0",
        ["AKIA", "IOSFODNN7EXAMPLE"].join(""),
    ])("is kept out: %s", (text) => {
        expect(hasSecret(text, [])).toBe(true);
    });

    it.each(["fix the failing test in apps/cli/src/code/run.ts", "why does tokenizing fail?", "rename the class ToolCallUpdateNotificationHandlerFactory"])(
        "is not everything: %s",
        (text) => {
            expect(hasSecret(text, [])).toBe(false);
        },
    );

    it("includes the values of the variables that are named like one", () => {
        expect(secretValues({ DB_PASSWORD: "correct horse", HOME: "/home/x", X_TOKEN: "ab" })).toEqual(["correct horse"]);
        expect(hasSecret("log in with correct horse", ["correct horse"])).toBe(true);
    });

    it("is judged quickly, however long the text", () => {
        const start = performance.now();

        for (const text of ["token ".repeat(30_000), "://".repeat(60_000), "a".repeat(200_000), "sk-".repeat(60_000)]) {
            hasSecret(text, []);
        }

        expect(performance.now() - start).toBeLessThan(10_000);
    });

    it("does not flash by while it arrives", () => {
        expect(withoutPartialSecret("a sk-12", ["sk-1234"])).toBe("a ");
        expect(withoutPartialSecret("a sk", ["sk-1234"])).toBe("a sk");
    });
});

describe("the history and the list of sessions", () => {
    it("keeps messages per state.folder, in files only the person can read", async () => {
        await storeOf("/work").remember("one");
        await storeOf("/other").remember("elsewhere");
        await storeOf("/work").remember("two\nlines");
        expect(await storeOf("/work").history()).toEqual(["one", "two\nlines"]);

        if (process.platform !== "win32") {
            expect(statSync(join(state.folder, "config", "code-history.jsonl")).mode & 0o777).toBe(0o600);
            expect(statSync(join(state.folder, "config")).mode & 0o777).toBe(0o700);
        }
    });

    it("writes no secret, no message that starts with a space, and nothing too long", async () => {
        const store = storeOf("/work", ["planted value"]);

        for (const text of ["use the planted value", LOOKS_LIKE_A_KEY, " private", "x ".repeat(6000), "kept"]) {
            await store.remember(text);
            await store.touch("s1", store.titleOf(text));
        }

        expect(await store.history()).toEqual(["kept"]);
        expect(onDisk()).not.toMatch(KEPT_OUT);
        expect(store.titleOf("use the planted value")).toBe(HIDDEN_TITLE);
        // The whole message is judged: its first 80 characters give nothing away here.
        expect(store.titleOf(`${"a ".repeat(60)}${LOOKS_LIKE_A_KEY}`)).toBe(HIDDEN_TITLE);
    });

    it("lists each session once, newest first, and lets go of those the agent no longer has", async () => {
        const store = storeOf();

        await store.touch("old", "too old");
        state.now += RETENTION_MS;
        await store.touch("a", "first");
        await store.touch("b", "second");
        await store.touch("gone", "gone");
        await store.touch("../../etc", "no id");
        state.now += 5;
        await store.touch("a", "first");
        await store.forget("gone");
        await storeOf("/other").touch("c", "elsewhere");
        expect(await store.sessions()).toEqual([
            { at: state.now, id: "a", title: "first" },
            { at: state.now - 5, id: "b", title: "second" },
        ]);
    });

    it("reads past lines that are not its own, tightens a loose file, and never follows a link", async () => {
        const file = join(state.folder, "config", "code-history.jsonl");

        mkdirSync(join(state.folder, "config"));
        writeFileSync(file, 'garbage\n[1]\n{"cwd":"/work","text":5}\n{"cwd":"/work","text":"kept"}\n', { mode: 0o644 });
        await storeOf().remember("new");
        expect(await storeOf().history()).toEqual(["kept", "new"]);

        if (process.platform !== "win32") {
            expect(statSync(file).mode & 0o777).toBe(0o600);
            rmSync(file);
            symlinkSync(join(state.folder, "target"), file);
            await expect(storeOf().remember("through a link")).rejects.toMatchObject({ code: "ELOOP" });
            expect(readdirSync(state.folder)).not.toContain("target");
        }
    });

    it("stops growing", async () => {
        const line = `${JSON.stringify({ cwd: "/work", text: "again" })}\n`;

        mkdirSync(join(state.folder, "config"));
        writeFileSync(join(state.folder, "config", "code-history.jsonl"), line.repeat(1500));
        expect(await storeOf().history()).toHaveLength(500);
        expect(onDisk().split("\n")).toHaveLength(501);
    });
});

describe("the branch", () => {
    it("is read from the repository above, from a linked worktree, and is nothing where there is none", async () => {
        const repo = join(state.folder, "repo");

        mkdirSync(join(repo, ".git", "worktrees", "w"), { recursive: true });
        mkdirSync(join(repo, "a", "b"), { recursive: true });
        mkdirSync(join(state.folder, "linked"));
        writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/feat/x\n");
        writeFileSync(join(repo, ".git", "worktrees", "w", "HEAD"), `${"a1".repeat(20)}\n`);
        writeFileSync(join(state.folder, "linked", ".git"), `gitdir: ${join(repo, ".git", "worktrees", "w")}\n`);
        expect(await gitBranch(join(repo, "a", "b"))).toBe("feat/x");
        expect(await gitBranch(join(state.folder, "linked"))).toBe("a1a1a1a1");
        writeFileSync(join(repo, ".git", "HEAD"), "something else\n");
        expect(await gitBranch(repo)).toBeUndefined();
    });
});
