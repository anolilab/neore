import { describe, expect, it, vi } from "vitest";

import type { SiteQuestion } from "./questions";
import { pageText, Questions, readAnswer, REFUSED } from "./questions";

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

const dialog: SiteQuestion = { kind: "dialog", message: "Hi", site: "https://a.example", type: "alert" };
const media: SiteQuestion = { camera: true, kind: "media", microphone: false, site: "https://a.example" };

describe("the questions of a page", () => {
    it("are asked in turn and answered once", async () => {
        const questions = new Questions(vi.fn());
        const first = questions.ask(dialog);
        const second = questions.ask(media);
        const id = questions.current()?.id ?? "";

        questions.answer("another", { allow: true });
        questions.answer(id, { allow: true });
        questions.answer(id, { allow: true });
        await expect(first).resolves.toEqual({ allow: true });
        expect(questions.current()?.kind).toBe("media");

        // The page went away: its question is refused, not left hanging.
        questions.withdraw();
        await expect(second).resolves.toEqual(REFUSED);
        expect(questions.current()).toBeUndefined();
    });

    it("cannot be piled up: one of a kind at a time, and five dialogs a page", async () => {
        const questions = new Questions(vi.fn());
        const answerCurrent = (): void => questions.answer(questions.current()?.id ?? "", { allow: true });
        const open = questions.ask(media);

        await expect(questions.ask(media)).resolves.toEqual(REFUSED);
        answerCurrent();
        await expect(open).resolves.toEqual({ allow: true });

        for (let count = 0; count < 5; count += 1) {
            const asked = questions.ask(dialog);

            answerCurrent();
            // eslint-disable-next-line no-await-in-loop -- one after the other is what is tested
            await expect(asked).resolves.toEqual({ allow: true });
        }

        await expect(questions.ask(dialog)).resolves.toEqual(REFUSED);
        // The next page starts afresh, not the same one.
        questions.withdraw();
        await expect(questions.ask(dialog)).resolves.toEqual(REFUSED);
        questions.reset();

        const fresh = questions.ask(dialog);

        answerCurrent();
        await expect(fresh).resolves.toEqual({ allow: true });
    });
});

describe("a refusal", () => {
    it("holds until another page is there, for the camera and for files", async () => {
        const questions = new Questions(vi.fn());
        const first = questions.ask(media);

        questions.answer(questions.current()?.id ?? "", REFUSED);
        await expect(first).resolves.toEqual(REFUSED);
        await expect(questions.ask(media)).resolves.toEqual(REFUSED);
        expect(questions.current()).toBeUndefined();

        // A page that only tried to go somewhere is still there.
        questions.withdraw();
        await expect(questions.ask(media)).resolves.toEqual(REFUSED);
        questions.reset();

        const again = questions.ask(media);

        expect(questions.current()?.kind).toBe("media");
        // One kind goes, the others stay.
        questions.withdraw("dialog");
        expect(questions.current()?.kind).toBe("media");
        questions.withdraw("media");
        await expect(again).resolves.toEqual(REFUSED);
    });
});

describe("an answer from the controls", () => {
    it.each([undefined, null, "yes", {}, { allow: "true" }, { allow: 1 }])("is a no unless it says exactly yes: %j", (value) => {
        expect(readAnswer(value)).toEqual(REFUSED);
    });

    it("carries only text, cut to size", () => {
        expect(readAnswer({ allow: true, password: 5, remember: "yes", username: "u".repeat(5000) })).toEqual({
            allow: true,
            password: "",
            remember: false,
            username: "u".repeat(1024),
        });
    });
});

describe("a page's own words", () => {
    it("lose what would hide or reorder them", () => {
        expect(pageText("a\u{0}\u{202E}txt.exe\u{2069}\nb")).toBe("atxt.exe\nb");
        expect(pageText("x".repeat(9000))).toHaveLength(2000);
    });
});

describe("the text of a page", () => {
    it("is cut without leaving half an emoji at the limit", () => {
        // 1,999 letters and an emoji: a plain cut at 2,000 units keeps only its first half.
        const text = pageText(`${"a".repeat(1999)}😀 and more`);

        expect(text).not.toMatch(LONE_SURROGATE);
        expect(text.length).toBeLessThanOrEqual(2000);
    });
});
