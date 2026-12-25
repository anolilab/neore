import { describe, expect, it, vi } from "vitest";

import { buildDraftPrompt, changedPathsOf, COMMIT_PATHS_MAX, commitMessageFits, lastDraftOf, parseDraft } from "./commit-draft";

// The unit-test transform does not compile Lingui macros: a message keeps its text as its id.
vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray, ...values: unknown[]) => {
            return { id: String.raw({ raw: strings }, ...values) };
        },
    };
});

const FENCE = "```";
const reply = (json: string): string => `Here you go.\n${FENCE}json\n${json}\n${FENCE}`;
const GOOD = JSON.stringify({ body: "What and why.", commit: "fix: a thing\n\nWhy.\n", title: " Fix a thing " });
const GOOD_REPLY = reply(GOOD);
const LONG_TITLE = JSON.stringify({ body: "", commit: "a", title: "t".repeat(257) });
const LONG_COMMIT = JSON.stringify({ body: "", commit: "c".repeat(4097), title: "b" });

const assistant = (text: string) => {
    return { parts: [{ text, type: "text" }], role: "assistant" };
};

describe(changedPathsOf, () => {
    it("lists the files of the assistant turns once each, in order, and leaves the person's messages out", () => {
        expect(
            changedPathsOf([
                { hostChanges: { files: [{ path: "a.ts" }, { path: "b.ts" }] }, role: "assistant" },
                { hostChanges: { files: [{ path: "nope.ts" }] }, role: "user" },
                { hostChanges: { files: [{ path: "b.ts" }, { path: "c.ts" }] }, role: "assistant" },
                { role: "assistant" },
            ]),
        ).toStrictEqual(["a.ts", "b.ts", "c.ts"]);
    });

    it("leaves out a path the computer would refuse, so one odd name does not block the commit", () => {
        const bad = ["../x", "/abs", "-flag", "a//b", "./a", "dir/.git/config", "a:b", String.raw`a\b`, "tab\there", "next\u{85}line", "x".repeat(513), ""];

        expect(
            changedPathsOf([
                {
                    hostChanges: {
                        files: [...bad, "ok/file.ts"].map((path) => {
                            return { path };
                        }),
                    },
                    role: "assistant",
                },
            ]),
        ).toStrictEqual(["ok/file.ts"]);
    });

    it("keeps the paths within what the signed call can carry, so a long list is cut rather than refused", () => {
        const files = Array.from({ length: COMMIT_PATHS_MAX }, (_, index) => {
            return { path: `${"d".repeat(300)}/f${String(index)}.ts` };
        });

        const paths = changedPathsOf([{ hostChanges: { files }, role: "assistant" }]);

        // Ten 305-byte names, then 306-byte ones, each with its quotes and comma, into 20,000 bytes of json: 64 names.
        expect(paths).toHaveLength(64);
        expect(JSON.stringify(paths).length).toBeLessThanOrEqual(20_000);
    });

    it("names at most the number of files one commit may carry", () => {
        const files = Array.from({ length: COMMIT_PATHS_MAX + 20 }, (_, index) => {
            return { path: `f${String(index)}.ts` };
        });

        expect(changedPathsOf([{ hostChanges: { files }, role: "assistant" }])).toHaveLength(COMMIT_PATHS_MAX);
    });
});

describe(commitMessageFits, () => {
    it("counts the bytes the computer counts, not UTF-16 units", () => {
        expect(commitMessageFits("a".repeat(4096))).toBe(true);
        expect(commitMessageFits("a".repeat(4097))).toBe(false);
        // 1400 characters of three bytes each are 4200 bytes.
        expect(commitMessageFits("€".repeat(1400))).toBe(false);
        expect(commitMessageFits("€".repeat(1365))).toBe(true);
    });
});

describe(parseDraft, () => {
    it("reads a description that holds a code fence of its own", () => {
        const body = `Steps:\n${FENCE}sh\npnpm test\n${FENCE}\nDone.`;
        const json = JSON.stringify({ body, commit: "fix: a", title: "Fix a" });

        expect(parseDraft(reply(json))).toStrictEqual({ body, commit: "fix: a", title: "Fix a" });
    });

    it("reads a description that holds a json fence of its own", () => {
        const body = `Example:\n${FENCE}json\n{}\n${FENCE}\nDone.`;
        const json = JSON.stringify({ body, commit: "fix: a", title: "Fix a" });

        expect(parseDraft(reply(json))).toStrictEqual({ body, commit: "fix: a", title: "Fix a" });
    });

    it("skips a fenced block that is valid json but no draft, and reads the earlier one", () => {
        const text = `${reply(GOOD)}\n${FENCE}json\nnull\n${FENCE}\n${FENCE}json\n[1]\n${FENCE}`;

        expect(parseDraft(text)).toStrictEqual({ body: "What and why.", commit: "fix: a thing\n\nWhy.", title: "Fix a thing" });
    });

    it("ignores an agent's commit message that holds a control character the computer refuses", () => {
        const json = JSON.stringify({ body: "", commit: "fix: a\u{C}b", title: "t" });

        expect(parseDraft(reply(json))).toBeUndefined();
    });

    it("keeps the line breaks of an agent's text as the fields show them, a carriage return included", () => {
        const json = JSON.stringify({ body: "one\r\ntwo\rthree", commit: "fix: a\r\n\r\nWhy.\r", title: "t" });

        expect(parseDraft(reply(json))).toStrictEqual({ body: "one\ntwo\nthree", commit: "fix: a\n\nWhy.", title: "t" });
    });

    it("makes an agent's multi-line pull request title one line, as the field shows it", () => {
        const json = JSON.stringify({ body: "", commit: "fix: a", title: "Fix a\nthing\r\nnow" });

        expect(parseDraft(reply(json))?.title).toBe("Fix a thing now");
    });

    it("ignores an agent's commit message that holds the characters the backend refuses, such as a next-line control", () => {
        const json = JSON.stringify({ body: "", commit: "fix: a\u{85}b", title: "t" });

        expect(parseDraft(reply(json))).toBeUndefined();
    });

    it("ignores an agent's commit message that is over the size in bytes", () => {
        const json = JSON.stringify({ body: "", commit: "€".repeat(1400), title: "t" });

        expect(parseDraft(reply(json))).toBeUndefined();
    });

    it("reads the commit message, title and description of a fenced json block, trimmed", () => {
        expect(parseDraft(reply(GOOD))).toStrictEqual({ body: "What and why.", commit: "fix: a thing\n\nWhy.", title: "Fix a thing" });
    });

    it("reads the last block that is a draft, and skips one that is not", () => {
        const first = reply(JSON.stringify({ body: "", commit: "first", title: "First" }));
        const text = `${first}\n${reply("not json")}\n${reply(JSON.stringify({ other: 1 }))}`;

        expect(parseDraft(text)).toMatchObject({ commit: "first" });
    });

    it.each([
        ["no block", "just words"],
        ["a block that is not json", reply("{ nope")],
        ["a missing field", reply(JSON.stringify({ commit: "a", title: "b" }))],
        ["a blank commit", reply(JSON.stringify({ body: "", commit: "  ", title: "b" }))],
        ["a blank title", reply(JSON.stringify({ body: "", commit: "a", title: "" }))],
        ["a field that is not text", reply(JSON.stringify({ body: 1, commit: "a", title: "b" }))],
        ["a title over its bound", reply(LONG_TITLE)],
        ["a commit over its bound", reply(LONG_COMMIT)],
    ])("reads %s as nothing", (_name, text) => {
        expect(parseDraft(text)).toBeUndefined();
    });
});

describe(lastDraftOf, () => {
    it("reads the newest assistant reply that holds a draft, and never a person's message", () => {
        const older = reply(JSON.stringify({ body: "", commit: "older", title: "Older" }));
        const thanks = assistant("thanks");

        expect(lastDraftOf([assistant(older), assistant(GOOD_REPLY), thanks])).toMatchObject({ title: "Fix a thing" });
        expect(lastDraftOf([{ parts: [{ text: GOOD_REPLY, type: "text" }], role: "user" }])).toBeUndefined();
        expect(lastDraftOf([])).toBeUndefined();
    });
});

describe(buildDraftPrompt, () => {
    it("asks for text only: the agent is told not to run git, and for one json block of the shape that is read back", () => {
        const prompt = buildDraftPrompt({ _: (value) => (typeof value === "string" ? value : (value as { id: string }).id) }, "pull request");

        expect(prompt).toContain("Do not run git");
        expect(prompt).toContain('{ "commit": "...", "title": "...", "body": "..." }');
        expect(parseDraft(prompt.replace('"commit": "...", "title": "...", "body": "..."', '"commit": "c", "title": "t", "body": "b"'))).toStrictEqual({
            body: "b",
            commit: "c",
            title: "t",
        });
    });
});
