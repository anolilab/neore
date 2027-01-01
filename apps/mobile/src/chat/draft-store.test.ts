import { describe, expect, it } from "vitest";

import { createDraftStore } from "./draft-store";

describe("whether the person typed all of the message box", () => {
    it("is so for their own words, and for nothing the app put in", () => {
        const typed = createDraftStore();
        const filled = createDraftStore();
        const putBack = createDraftStore();

        typed.set("my own words");
        filled.fill("Plan a trip", "suggestion");
        putBack.put("saved before the app was closed");

        expect([typed, filled, putBack, createDraftStore("shared", "shellLink")].map((draft) => draft.isTyped())).toStrictEqual([true, false, false, false]);
    });

    it("ends when an undo brings a stretch of text back into a box that held the app's words, also after a send", () => {
        const draft = createDraftStore("Plan a trip", "suggestion");
        const own = createDraftStore();

        draft.restart("");
        draft.edit("m");
        draft.edit("my");
        expect(draft.isTyped()).toBe(true);
        draft.edit("Plan a trip my");
        expect(draft.isTyped()).toBe(false);

        // A box the app never wrote into: an undo or a paste there is the person's own.
        own.edit("Plan a trip");
        expect(own.isTyped()).toBe(true);
    });

    it.each([
        ["a name that was shared", "@agent-writer", ["@agent-writer"]],
        ["the first word of several", "@agent-writer go on", ["@agent-writer"]],
        ["a name beside what was typed since", "$deploy", ["o", "ok", "ok $deploy"]],
        ["a name right behind what was typed since", "@agent-writer", ["@", "@agent-writer@"]],
        ["a part of a name behind a typed bracket", "@src/secret/keys", ["(", "(@src/secret"]],
        ["a name behind a sign the person typed", "@agent-writer", ["@", "@agent-writer"]],
        ["a name beside another one that begins like it", "@src/secret/keys", ["@", "@s", "@sr", "@src", "@src @src/secret/keys"]],
        ["a name the person had begun to delete", "@agent-writer", ["@agent-wri"]],
    ])("ends when an undo brings a single word of the app's back after a send: %s", (_name, shared, edits) => {
        const draft = createDraftStore(shared, "shellLink");

        draft.restart("");

        for (const text of edits) {
            expect(draft.isTyped()).toBe(true);
            draft.edit(text);
        }

        expect(draft.isTyped()).toBe(false);
    });

    it("ends for a single word that was put back into the box once, and so for one that only letters make up", () => {
        const draft = createDraftStore();

        draft.put("ultrathink");
        draft.restart("");
        draft.edit("ultrathink");

        expect(draft.isTyped()).toBe(false);
    });

    it.each([
        ["Please check the build and deploy it", "Please"],
        ["- one\n- two", "self-hosted"],
        ["3 ideas for lunch", "2023"],
        ["https://github.com/acme/website/issues/12", "website"],
        ["It's about time", "It's"],
        ["Yes", "Yes"],
        ["Update the documentation", "Write the ", "Write the documentation"],
        ["テストをお願いします。", "はい、", "はい、お願い"],
        ["请修复这个问题。", "好，", "好，修复"],
        ["Great 👍 thanks", "👍"],
        ["Is this done", "well-", "well-is"],
        ["look at src/app.ts", "@", "@src"],
        ["Please review the changes", "/", "/review"],
        ["/review auth", "/rev", "/review "],
        ["Fix the tests in utils", "@src/", "@src/utils"],
    ])("stays for what the keyboard puts in at once after %j was sent: %s", (putBack, ...edits) => {
        const draft = createDraftStore();

        draft.put(putBack);
        draft.restart("");

        // A character at a time.
        const typedFirst = edits.slice(0, -1);

        for (const typed of typedFirst) {
            for (let end = 1; end <= typed.length; end += 1) {
                draft.edit(typed.slice(0, end));
            }
        }

        draft.edit(edits.at(-1) ?? "");

        expect(draft.isTyped()).toBe(true);
    });

    it.each(["(ultracode)", "ultracode-", "@agent-Writer", "ultra"])("ends when an undo brings back what the person made of the app's word: %s", (changed) => {
        const draft = createDraftStore("ultracode", "shellLink");

        draft.edit(changed);
        draft.restart("");
        draft.edit(changed);
        draft.edit("ultracode");

        expect(draft.isTyped()).toBe(false);
    });

    it("ends when an undo brings back the sign alone that the person had taken off a name", () => {
        const draft = createDraftStore("/deploy", "shellLink");

        draft.edit("deploy");
        draft.restart("");
        draft.edit("deploy");
        expect(draft.isTyped()).toBe(true);
        draft.edit("/deploy");

        expect(draft.isTyped()).toBe(false);
    });

    it("stays for words put in one by one, and for one typed letter by letter", () => {
        const draft = createDraftStore("Plan the trip", "suggestion");

        draft.restart("");

        for (const text of ["Tomorrow", "Tomorrow the ", "Tomorrow the t", "Tomorrow the tr", "Tomorrow the tri", "Tomorrow the trip"]) {
            draft.edit(text);
        }

        expect(draft.isTyped()).toBe(true);
    });

    it("does not come back when the box is emptied by hand and undone, though the mark goes, and does with a send", () => {
        const draft = createDraftStore("shared", "shellLink");

        draft.set("");
        draft.set("shared");
        expect(draft.draftFrom()).toBeUndefined();
        expect(draft.isTyped()).toBe(false);

        // What was typed after a sent message may still stand beside words that were not.
        draft.restart("and more");
        expect(draft.isTyped()).toBe(false);

        draft.restart("");
        draft.set("my own words");
        expect(draft.isTyped()).toBe(true);
    });
});
