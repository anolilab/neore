import { describe, expect, it, vi } from "vitest";

import { buildDraftPrompt, lastDraftOf, parseDraft } from "./commit-draft";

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
