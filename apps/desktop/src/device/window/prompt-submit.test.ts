import { describe, expect, it } from "vitest";

import type { TypedBoxStep } from "../../../../../packages/client-runtime/src/typed-box-cases";
import { TYPED_BOX_CASES } from "../../../../../packages/client-runtime/src/typed-box-cases";
import { PromptDrafts } from "./prompt-drafts";
import { PromptSubmit } from "./prompt-submit";
import { REFUSED_PROMPT_MESSAGE, RefusedPrompts } from "./refused-prompts";

// The window's start, and a refusal time on either side of it (the manager stamps `at`).
const WINDOW_STARTED = 1000;
const BEFORE = 500;
const AFTER = 2000;

const setup = () => {
    const box = { value: "" };
    const sent: string[] = [];
    const sentTo: (string | undefined)[][] = [];
    const shown: string[] = [];
    /** What the error line holds: set by a notice, emptied when it is hidden. */
    const onScreen = { value: "" };
    const answers: (() => void)[] = [];
    const failures: ((error: Error) => void)[] = [];
    const textBox = {
        read: () => box.value,
        write: (text: string) => {
            box.value = text;
        },
    };
    const drafts = new PromptDrafts(textBox);
    const refusals = new RefusedPrompts(
        drafts,
        (message) => {
            shown.push(message);
            onScreen.value = message;
        },
        () => {
            onScreen.value = "";
        },
        WINDOW_STARTED,
    );
    // Like the page's send: the refusals are told once the send is answered.
    const prompt = new PromptSubmit(drafts, async (sessionId, text) => {
        sent.push(text);
        sentTo.push([sessionId, text]);
        await new Promise<void>((resolve, reject) => {
            answers.push(resolve);
            failures.push(reject);
        });

        if (sessionId !== undefined) {
            refusals.sent(sessionId);
        }
    });

    /** Opens a session the way the page does: the drafts change first, then the refusals are told. */
    const open = (sessionId: string | undefined): void => {
        drafts.select(sessionId);
        refusals.select(sessionId);
    };

    return { answers, box, drafts, failures, onScreen, open, prompt, refusals, sent, sentTo, shown };
};

describe("whether a draft was typed in this window", () => {
    it.each(TYPED_BOX_CASES)("follows the rule of every message box: $isTyped after $steps", ({ isTyped, steps }) => {
        const { drafts, open } = setup();
        const apply: Record<TypedBoxStep, () => void> = {
            filled: () => drafts.markMixed("s1"),
            "sent all": () => drafts.clear("s1"),
            // What was typed while the send was out stays in the box.
            "sent some": () => drafts.write("s1", "typed meanwhile"),
            undone: () => drafts.undone(),
        };

        open("s1");

        for (const step of steps) {
            apply[step]();
        }

        expect(drafts.isTyped("s1")).toBe(isTyped);
    });

    it("does not count an undo in one session as typed when the app's words went into another: the undo history is the box's", () => {
        const { drafts, open } = setup();

        open("s1");
        drafts.markMixed("s1");
        open("s2");
        expect(drafts.isTyped("s2")).toBe(true);

        drafts.undone();
        expect(drafts.isTyped("s2")).toBe(false);
    });

    it("keeps an undo made with no session open for the session its text goes on into", () => {
        const { box, drafts, open } = setup();

        open("s1");
        drafts.markMixed("s1");
        open(undefined);
        drafts.undone();
        box.value = "brought back";
        open("s2");

        expect(box.value).toBe("brought back");
        expect(drafts.isTyped("s2")).toBe(false);
    });
});

describe("the prompt form's submit", () => {
    it("sends the text and empties the box once the send is answered", async () => {
        const { answers, box, prompt, sent } = setup();

        box.value = "Fix the build.";

        const first = prompt.submit();

        expect(sent).toEqual(["Fix the build."]);
        expect(box.value).toBe("Fix the build.");

        answers[0]?.();
        await first;

        expect(box.value).toBe("");
    });

    it("does not send the same text again while the first send is waiting", async () => {
        const { answers, box, prompt, sent } = setup();

        box.value = "Fix the build.";

        const first = prompt.submit();

        await prompt.submit();
        await prompt.submit();

        expect(sent).toEqual(["Fix the build."]);

        answers[0]?.();
        await first;

        // The first send is over: the same text may be sent again, as a new prompt.
        box.value = "Fix the build.";

        const again = prompt.submit();

        expect(sent).toEqual(["Fix the build.", "Fix the build."]);
        answers[1]?.();
        await again;
    });

    it("keeps text typed while the first send was waiting", async () => {
        const { answers, box, prompt, sent } = setup();

        box.value = "First.";

        const first = prompt.submit();

        box.value = "Second, typed meanwhile.";
        answers[0]?.();
        await first;

        expect(box.value).toBe("Second, typed meanwhile.");
        expect(sent).toEqual(["First."]);
    });

    it("sends different text typed while the first is waiting, and clears each only when it is its own", async () => {
        const { answers, box, prompt, sent } = setup();

        box.value = "First.";

        const first = prompt.submit();

        box.value = "Second.";

        const second = prompt.submit();

        expect(sent).toEqual(["First.", "Second."]);

        answers[0]?.();
        await first;

        expect(box.value).toBe("Second.");

        answers[1]?.();
        await second;

        expect(box.value).toBe("");
    });

    it("keeps the text and passes the error on when the send fails, and allows another try", async () => {
        const { box, failures, prompt, sent } = setup();

        box.value = "Fix the build.";

        const first = prompt.submit();

        failures[0]?.(new Error("the backend said no"));

        await expect(first).rejects.toThrow("the backend said no");
        expect(box.value).toBe("Fix the build.");

        const retry = prompt.submit();

        expect(sent).toHaveLength(2);
        failures[1]?.(new Error("again"));
        await expect(retry).rejects.toThrow("again");
    });

    describe("when another session is opened while a send waits", () => {
        it("keeps the send with the session it started in: the other session's identical draft is its own prompt, and is not cleared by the first", async () => {
            const { answers, box, open, prompt, sentTo } = setup();

            open("a");
            box.value = "Run the tests";

            const fromA = prompt.submit();

            open("b");
            box.value = "Run the tests";

            const fromB = prompt.submit();

            expect(sentTo).toEqual([["a", "Run the tests"], ["b", "Run the tests"]]);

            // A's answer comes while B is open: B's draft stays, A's is cleared.
            answers[0]?.();
            await fromA;

            expect(box.value).toBe("Run the tests");

            open("a");

            expect(box.value).toBe("");

            open("b");
            answers[1]?.();
            await fromB;

            expect(box.value).toBe("");
        });

        it("leaves a different draft typed in the other session alone, and still empties the session that was sent", async () => {
            const { answers, box, open, prompt, sentTo } = setup();

            open("a");
            box.value = "Run the tests";

            const sending = prompt.submit();

            open("b");
            box.value = "Something for b.";
            answers[0]?.();
            await sending;

            expect(box.value).toBe("Something for b.");
            expect(sentTo).toEqual([["a", "Run the tests"]]);

            open("a");

            expect(box.value).toBe("");
        });

        it("keeps the first session's text when its send fails after another session was opened, and never moves it", async () => {
            const { box, failures, open, prompt } = setup();

            open("a");
            box.value = "Run the tests";

            const sending = prompt.submit();

            open("b");
            failures[0]?.(new Error("the backend said no"));

            await expect(sending).rejects.toThrow("the backend said no");
            expect(box.value).toBe("");

            open("a");

            expect(box.value).toBe("Run the tests");
        });

        it("still does not send the same text again from the same session while its first send waits, even after a visit to another", async () => {
            const { answers, box, open, prompt, sent } = setup();

            open("a");
            box.value = "Run the tests";

            const first = prompt.submit();

            open("b");
            open("a");
            await prompt.submit();

            expect(sent).toEqual(["Run the tests"]);

            answers[0]?.();
            await first;
        });
    });

    it("sends nothing for an empty box", async () => {
        const { box, prompt, sent } = setup();

        box.value = "   \n";
        await prompt.submit();

        expect(sent).toEqual([]);
    });
});

describe("a queued prompt that was refused", () => {
    // The window's first look at the session sets the mark; nothing is refused yet.
    const looked = () => {
        const made = setup();

        made.open("s1");
        made.refusals.apply("s1", undefined);

        return made;
    };

    it("shows the refusal and puts the text back in the empty box", () => {
        const { box, refusals, shown } = looked();

        refusals.apply("s1", [{ at: AFTER, id: 1, text: "Fix the build." }]);

        expect(shown).toEqual([REFUSED_PROMPT_MESSAGE]);
        expect(box.value).toBe("Fix the build.");
    });

    it("keeps text typed since it was queued, with the refused text before it", () => {
        const { box, refusals, shown } = looked();

        box.value = "Something else, typed meanwhile.";
        refusals.apply("s1", [{ at: AFTER, id: 1, text: "Fix the build." }]);

        expect(shown).toEqual([REFUSED_PROMPT_MESSAGE]);
        expect(box.value).toBe("Fix the build.\n\nSomething else, typed meanwhile.");
    });

    it("makes the draft count as not typed here when the words came from the web or the phone, until it is sent", async () => {
        const { answers, box, drafts, open, prompt, refusals } = looked();

        refusals.apply("s1", [{ at: AFTER, id: 1, text: "Typed here.", typed: true }]);
        expect(drafts.isTyped("s1")).toBe(true);

        refusals.apply("s1", [{ at: AFTER, id: 1, text: "Typed here.", typed: true }, { at: AFTER, id: 2, text: "From the web." }]);
        box.value += " And more, typed here.";
        expect(drafts.isTyped("s1")).toBe(false);

        // The mark is the session's own, and stays with its draft while another is open.
        open("s2");
        expect(drafts.isTyped("s2")).toBe(true);
        open("s1");
        expect(drafts.isTyped("s1")).toBe(false);

        const sending = prompt.submit();

        answers[0]?.();
        await sending;
        expect(drafts.isTyped("s1")).toBe(true);
    });

    it("does not duplicate text the box already holds", () => {
        const { box, refusals } = looked();

        box.value = "Fix the build.";
        refusals.apply("s1", [{ at: AFTER, id: 1, text: "Fix the build." }]);

        expect(box.value).toBe("Fix the build.");
    });

    it("puts each refusal back once, however often the session is read again", () => {
        const { box, refusals, shown } = looked();
        const refused = [{ at: AFTER, id: 1, text: "Fix the build." }];

        refusals.apply("s1", refused);
        box.value = "";
        refusals.apply("s1", refused);
        refusals.apply("s1", refused);

        expect(box.value).toBe("");
        expect(shown).toHaveLength(1);

        // A later refusal is new; the first is past the mark.
        refusals.apply("s1", [...refused, { at: AFTER, id: 2, text: "Then run the tests." }]);

        expect(box.value).toBe("Then run the tests.");
        expect(shown).toHaveLength(2);
    });

    it("does not bring back a refusal from before the window started, for a session it was never told is open", () => {
        const { box, refusals, shown } = setup();

        refusals.apply("other", [{ at: BEFORE, id: 7, text: "From before the window was reloaded." }]);

        expect(box.value).toBe("");
        expect(shown).toEqual([]);
    });

    it("restores a refusal that came while the session's first snapshot was still being read, on that snapshot", () => {
        const { box, open, refusals, shown } = setup();

        open("s1");
        // The first read of s1 was started before the prompt was refused and answers after it: its snapshot already holds the refusal.
        refusals.apply("s1", [{ at: AFTER, id: 1, text: "Fix the build." }]);

        expect(box.value).toBe("Fix the build.");
        expect(shown).toEqual([REFUSED_PROMPT_MESSAGE]);

        // Once only.
        box.value = "";
        refusals.apply("s1", [{ at: AFTER, id: 1, text: "Fix the build." }]);

        expect(box.value).toBe("");
        expect(shown).toHaveLength(1);
    });

    it("marks only the refusals from before the window started on the first snapshot, and restores a later one in the same snapshot", () => {
        const { box, open, refusals, shown } = setup();

        open("s1");
        refusals.apply("s1", [
            { at: BEFORE, id: 1, text: "From the earlier run." },
            { at: AFTER, id: 2, text: "Fix the build." },
        ]);

        expect(box.value).toBe("Fix the build.");
        expect(shown).toEqual([REFUSED_PROMPT_MESSAGE]);
    });

    it("does not restore a refusal stored before the window started, on the first snapshot or later ones", () => {
        const { box, open, refusals, shown } = setup();
        const old = [{ at: BEFORE, id: 3, text: "From before the window was reloaded." }];

        open("s1");
        refusals.apply("s1", old);
        refusals.apply("s1", old);

        expect(box.value).toBe("");
        expect(shown).toEqual([]);
    });

    it("keeps a refusal received before the first snapshot of a session that is not open until that session is opened", () => {
        const { box, open, refusals, shown } = setup();

        open("s2");
        refusals.apply("s1", [{ at: AFTER, id: 1, text: "Fix the build." }]);

        expect(box.value).toBe("");

        open("s1");

        expect(box.value).toBe("Fix the build.");
        expect(shown).toEqual([REFUSED_PROMPT_MESSAGE]);
    });

    it("never sends the text itself; the person sends it again by hand", async () => {
        const { failures, prompt, refusals, sent } = looked();

        refusals.apply("s1", [{ at: AFTER, id: 1, text: "Fix the build." }]);

        expect(sent).toEqual([]);

        const again = prompt.submit();

        expect(sent).toEqual(["Fix the build."]);
        failures[0]?.(new Error("the send is over"));
        await expect(again).rejects.toThrow("the send is over");
    });

    describe("when another session is opened", () => {
        it("does not carry the restored text into the other session's box, and gives it back when its own session is opened again", () => {
            const { box, open, refusals, shown } = looked();

            refusals.apply("s1", [{ at: AFTER, id: 1, text: "Fix the build." }]);
            expect(box.value).toBe("Fix the build.");

            open("s2");
            refusals.apply("s2", undefined);

            expect(box.value).toBe("");

            open("s1");

            expect(box.value).toBe("Fix the build.");
            expect(shown).toEqual([REFUSED_PROMPT_MESSAGE, REFUSED_PROMPT_MESSAGE]);
        });

        it("takes the notice off the screen in another session, and shows it again when its own session is opened", () => {
            const { box, onScreen, open, refusals } = looked();

            refusals.apply("s1", [{ at: AFTER, id: 1, text: "Fix the build." }]);
            expect(onScreen.value).toBe(REFUSED_PROMPT_MESSAGE);

            open("s2");
            refusals.apply("s2", undefined);

            expect(onScreen.value).toBe("");
            expect(box.value).toBe("");

            open("s1");

            expect(onScreen.value).toBe(REFUSED_PROMPT_MESSAGE);
            expect(box.value).toBe("Fix the build.");
        });

        it("shows only the notice of the session that is opened, when the one it leaves has its own", () => {
            const { onScreen, open, refusals } = looked();

            open("s2");
            refusals.apply("s2", undefined);
            refusals.apply("s2", [{ at: AFTER, id: 1, text: "Run the tests." }]);
            refusals.apply("s1", [{ at: AFTER, id: 1, text: "Fix the build." }]);

            expect(onScreen.value).toBe(REFUSED_PROMPT_MESSAGE);

            open("s1");

            expect(onScreen.value).toBe(REFUSED_PROMPT_MESSAGE);

            open("s3");

            expect(onScreen.value).toBe("");
        });

        it("keeps what was typed after the restored text with it, for its own session", () => {
            const { box, open, refusals } = looked();

            refusals.apply("s1", [{ at: AFTER, id: 1, text: "Fix the build." }]);
            box.value = "Fix the build.\n\nAnd the lint.";
            open("s2");

            expect(box.value).toBe("");

            open("s1");

            expect(box.value).toBe("Fix the build.\n\nAnd the lint.");
        });

        it("holds a refusal that arrives for a session that is not open until it is opened, and never writes it into the open session's box", () => {
            const { box, open, refusals, shown } = looked();

            open("s2");
            refusals.apply("s2", undefined);
            // A late snapshot of s1 (its refusal came after the person left it).
            refusals.apply("s1", [{ at: AFTER, id: 1, text: "Fix the build." }]);

            expect(box.value).toBe("");
            expect(shown).toEqual([]);

            open("s1");

            expect(box.value).toBe("Fix the build.");
            expect(shown).toEqual([REFUSED_PROMPT_MESSAGE]);
        });

        it("does not bring back a text that was sent, or one that was cleared, when its session is opened again", () => {
            const { box, open, refusals, shown } = looked();

            refusals.apply("s1", [{ at: AFTER, id: 1, text: "Fix the build." }]);
            box.value = "";
            open("s2");
            open("s1");

            expect(box.value).toBe("");
            expect(shown).toHaveLength(1);
        });

        // This replaces a test that expected the text typed in s2 to still be in the box once s1 was open: that was the leak.
        it("keeps text typed in another session in that session, and does not show it in this one", () => {
            const { box, open } = looked();

            open("s2");
            box.value = "Typed in s2.";
            open("s1");

            expect(box.value).toBe("");

            open("s2");

            expect(box.value).toBe("Typed in s2.");
        });

        it("keeps an edited recovered draft in its own session, not the older refused copy and not another session", () => {
            const { box, open, refusals, shown } = looked();

            refusals.apply("s1", [{ at: AFTER, id: 1, text: "Fix the build." }]);
            box.value = "Fix the release build";
            open("s2");

            expect(box.value).toBe("");

            open("s1");

            expect(box.value).toBe("Fix the release build");

            // Away and back once more: still s1's, and the notice is not repeated over an unchanged draft more than once per return.
            open("s2");
            open("s1");

            expect(box.value).toBe("Fix the release build");
            expect(shown).toEqual([REFUSED_PROMPT_MESSAGE, REFUSED_PROMPT_MESSAGE]);
        });

        it("restores a parked refusal into its own session only, leaving an independent draft in the open session untouched", () => {
            const { box, open, refusals } = looked();

            refusals.apply("s1", [{ at: AFTER, id: 1, text: "Fix the build." }]);
            open("s2");
            box.value = "Independent draft in s2.";
            refusals.apply("s1", [{ at: AFTER, id: 1, text: "Fix the build." }, { at: AFTER, id: 2, text: "Run the tests." }]);

            expect(box.value).toBe("Independent draft in s2.");

            open("s1");

            expect(box.value).toBe("Run the tests.\n\nFix the build.");

            open("s2");

            expect(box.value).toBe("Independent draft in s2.");
        });

        it("restores into the open session's draft while another session's draft waits for its own", () => {
            const { box, open, refusals } = looked();

            open("s2");
            refusals.apply("s2", undefined);
            box.value = "Typed in s2.";
            refusals.apply("s1", [{ at: AFTER, id: 1, text: "Fix the build." }]);
            refusals.apply("s2", [{ at: AFTER, id: 1, text: "Run the tests." }]);

            expect(box.value).toBe("Run the tests.\n\nTyped in s2.");

            open("s1");

            expect(box.value).toBe("Fix the build.");
        });
    });

    it("hands text typed while no session is open to the first session opened that has no draft", () => {
        const { box, open } = setup();

        box.value = "Typed first.";
        open("s1");

        expect(box.value).toBe("Typed first.");

        open("s2");

        expect(box.value).toBe("");

        open("s1");

        expect(box.value).toBe("Typed first.");
    });

    it("does not announce a refusal again for a restored text that was sent, when its session is opened again with something else typed", async () => {
        const { answers, box, open, prompt, refusals, shown } = looked();

        refusals.apply("s1", [{ at: AFTER, id: 1, text: "Fix the build." }]);

        const sending = prompt.submit();

        answers[0]?.();
        await sending;
        box.value = "Something unrelated.";
        open("s2");
        open("s1");

        expect(box.value).toBe("Something unrelated.");
        expect(shown).toEqual([REFUSED_PROMPT_MESSAGE]);
    });

    it("does not announce a restored text again when its draft was emptied before the session was left", () => {
        const { box, open, refusals, shown } = looked();

        refusals.apply("s1", [{ at: AFTER, id: 1, text: "Fix the build." }]);
        box.value = "";
        open("s2");
        open("s1");
        box.value = "Typed later.";
        open("s2");
        open("s1");

        expect(shown).toEqual([REFUSED_PROMPT_MESSAGE]);
    });

    it("leaves a prompt that was sent alone: the box is cleared and nothing is shown as refused", async () => {
        const { answers, box, prompt, refusals, shown } = looked();

        box.value = "Fix the build.";

        const sending = prompt.submit();

        answers[0]?.();
        await sending;
        refusals.apply("s1", undefined);

        expect(box.value).toBe("");
        expect(shown).toEqual([]);
    });
});
