import { describe, expect, it } from "vitest";

import { commitDraftOf, commitPromptOf, titleOf } from "./background-text";

describe(titleOf, () => {
    it.each([
        ["Baking Bread", "Baking Bread"],
        ['"Baking Bread."', "Baking Bread"],
        ["**Title: Baking Bread**", "Baking Bread"],
        ["\n\n# Baking Bread\n\nThis title is short.", "Baking Bread"],
        ["Titel: „Brot backen“", "Brot backen"],
        ["<title>Baking Bread</title>", "Baking Bread"],
        ["What Is 3.5?", "What Is 3.5?"],
    ])("reads %j", (answer, title) => {
        expect(titleOf(answer)).toBe(title);
    });

    it.each([
        ["a sentence that answers the message", "Baking a loaf of sourdough bread at home requires some basic knowledge of baking techniques."],
        ["code", "```python\nimport os\n```"],
        ["marks without words", "---\n**\n"],
    ])("takes %s for no title", (_label, answer) => {
        expect(titleOf(answer)).toBeUndefined();
    });
});

const reply = (path: string, patch: string | { tooLarge: true }) => {
    return { hostChanges: { files: [{ added: 2, path, removed: 1 }], patch }, role: "assistant" };
};

describe(commitPromptOf, () => {
    it("holds the requests, each file once with its counts, and the diffs in order", () => {
        const prompt = commitPromptOf([
            { parts: [{ text: "Fix the login", type: "text" }], role: "user" },
            reply("a.ts", "first diff"),
            reply("a.ts", "second diff"),
        ]);

        expect(prompt).toContain("Fix the login");
        expect(prompt).toContain("a.ts (+4 -2)");
        expect(prompt.indexOf("first diff")).toBeLessThan(prompt.indexOf("second diff"));
        expect(prompt).not.toContain("left out");
    });

    it("keeps the newest diffs when not all fits, and says that some are missing", () => {
        const prompt = commitPromptOf([reply("a.ts", "OLD".repeat(10_000)), reply("b.ts", "NEWEST")]);

        expect(prompt).toContain("NEWEST");
        expect(prompt).toContain("left out or cut");
        expect(prompt.length).toBeLessThan(21_000);
        expect(commitPromptOf([reply("a.ts", { tooLarge: true })])).toContain("left out or cut");
    });
});

describe(commitDraftOf, () => {
    const json = JSON.stringify({ body: "What.", commit: "fix: login", title: "Fix the login" });
    const draft = { body: "What.", commit: "fix: login", title: "Fix the login" };

    it("reads the object with a fence, without one, and with talk around it", () => {
        expect(commitDraftOf(`\`\`\`json\n${json}\n\`\`\``)).toStrictEqual(draft);
        expect(commitDraftOf(json)).toStrictEqual(draft);
        expect(commitDraftOf(`Here it is:\n${json}\nHope this helps.`)).toStrictEqual(draft);
    });

    it("reads nothing from another shape", () => {
        expect(commitDraftOf("fix: login")).toBeUndefined();
        expect(commitDraftOf('{ "commit": "fix: login" }')).toBeUndefined();
    });
});
