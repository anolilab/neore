import { describe, expect, it, vi } from "vitest";

import { createDraftStore } from "./draft-store";
import { createHardwareEnter, ENTER_PAIR_WINDOW_MS, isNewlineInsertion } from "./hardware-enter";

/** A composer as the chat screen wires it: a send reads the draft and clears it, as `send` does. */
const setup = (initial = "", canNewlineComeFirst = false) => {
    const clock = { at: 1000 };
    const draft = createDraftStore(initial);
    const sent: string[] = [];
    const state = { canSend: true };
    const send = vi.fn(() => {
        const prompt = draft.get().trim();

        if (prompt) {
            sent.push(prompt);
            draft.set("");
        }
    });
    const enter = createHardwareEnter({ canNewlineComeFirst, now: () => clock.at });
    const context = () => {
        return { canSend: state.canSend, draft, send };
    };

    return {
        change: (next: string) => enter.change(next, context()),
        clock,
        draft,
        send,
        sent,
        state,
        // The wrapper reports the field's text at the key press; by default that is the draft as it stands.
        submit: (text = draft.get()) => enter.submit(text, context()),
    };
};

describe(isNewlineInsertion, () => {
    it("is true for one newline put in anywhere, and for nothing else", () => {
        expect(isNewlineInsertion("ab\n", "ab")).toBe(true);
        expect(isNewlineInsertion("a\nb", "ab")).toBe(true);
        expect(isNewlineInsertion("\nab", "ab")).toBe(true);
        expect(isNewlineInsertion("a\n\nb", "a\nb")).toBe(true);
        expect(isNewlineInsertion("\n", "")).toBe(true);
        expect(isNewlineInsertion("abc", "ab")).toBe(false);
        expect(isNewlineInsertion("ab\n\n", "ab")).toBe(false);
        expect(isNewlineInsertion("a\n", "ab")).toBe(false);
        expect(isNewlineInsertion("ab", "ab")).toBe(false);
        expect(isNewlineInsertion("a", "ab")).toBe(false);
    });
});

describe.each([
    { canNewlineComeFirst: false, order: "the submit comes first" },
    { canNewlineComeFirst: true, order: "the newline may come first" },
])("createHardwareEnter when $order", ({ canNewlineComeFirst }) => {
    it("sends on Enter when the submit comes first and the newline after it, and keeps no newline", () => {
        const { change, draft, sent, submit } = setup("hello", canNewlineComeFirst);

        submit();
        change("hello\n");

        expect(sent).toStrictEqual(["hello"]);
        expect(draft.get()).toBe("");
    });

    it("sends the text as typed when Enter is pressed in the middle of it", () => {
        const { change, sent, submit } = setup("hello world", canNewlineComeFirst);

        submit();
        change("hello\n world");

        expect(sent).toStrictEqual(["hello world"]);
    });

    it("takes the newline back out of a blocked Enter and keeps the text", () => {
        const { change, draft, send, state, submit } = setup("draft", canNewlineComeFirst);

        state.canSend = false;
        submit();
        change("draft\n");

        expect(send).not.toHaveBeenCalled();
        expect(draft.get()).toBe("draft");
    });

    it("leaves an empty composer empty on Enter", () => {
        const { change, draft, sent, submit } = setup("", canNewlineComeFirst);

        submit();
        change("\n");

        expect(sent).toStrictEqual([]);
        expect(draft.get()).toBe("");
    });

    it("keeps the newline of Shift+Enter, which reports no submit", () => {
        const { change, draft, send } = setup("one", canNewlineComeFirst);

        change("one\n");
        change("one\ntwo");

        expect(send).not.toHaveBeenCalled();
        expect(draft.get()).toBe("one\ntwo");
    });

    it("sends the text once, and never writes it back, for an Enter right after a Shift+Enter", () => {
        const { change, draft, send, sent, submit } = setup("abc", canNewlineComeFirst);

        // Shift+Enter: a newline and no submit.
        change("abc\n");

        // Enter, a moment later: the submit reports the text so far, then the field inserts its newline.
        submit();
        change("abc\n\n");

        expect(sent).toStrictEqual(["abc"]);
        expect(draft.get()).toBe("");
        expect(send).toHaveBeenCalledOnce();

        // The next Enter finds nothing to send.
        submit();
        change("\n");

        expect(sent).toStrictEqual(["abc"]);
        expect(draft.get()).toBe("");
    });

    it("sends nothing for an Enter that only confirms composed text, and keeps a Shift+Enter right after it", () => {
        const { change, draft, send, submit } = setup("にほん", canNewlineComeFirst);

        // The key confirms the composition: a submit, then the text the input method settles on, with no newline.
        submit();
        change("日本");
        // Shift+Enter, a moment later.
        change("日本\n");

        expect(send).not.toHaveBeenCalled();
        expect(draft.get()).toBe("日本\n");
    });

    it("sends nothing for a submit that no newline follows", () => {
        const { change, clock, draft, send, submit } = setup("にほん", canNewlineComeFirst);

        submit();
        clock.at += ENTER_PAIR_WINDOW_MS + 1;
        change("日本");

        expect(send).not.toHaveBeenCalled();
        expect(draft.get()).toBe("日本");
    });

    it("does not let a stale submit turn a later Shift+Enter into a send", () => {
        const { change, clock, draft, send, submit } = setup("a", canNewlineComeFirst);

        submit();
        clock.at += ENTER_PAIR_WINDOW_MS + 1;
        change("a\n");

        expect(send).not.toHaveBeenCalled();
        expect(draft.get()).toBe("a\n");
    });

    it("sends once for one press that reports its submit twice", () => {
        const { change, send, sent, submit } = setup("hello", canNewlineComeFirst);

        submit();
        submit();
        change("hello\n");

        expect(send).toHaveBeenCalledOnce();
        expect(sent).toStrictEqual(["hello"]);
    });

    it("sends once for a held Enter: the later presses find an empty composer", () => {
        const { change, draft, send, sent, submit } = setup("hello", canNewlineComeFirst);

        for (let press = 0; press < 3; press += 1) {
            submit();
            change(`${draft.get()}\n`);
        }

        expect(send).toHaveBeenCalledTimes(3);
        expect(sent).toStrictEqual(["hello"]);
        expect(draft.get()).toBe("");
    });

    it("sends a second message typed after the first", () => {
        const { change, sent, submit } = setup("one", canNewlineComeFirst);

        submit();
        change("one\n");
        change("two");
        submit();
        change("two\n");

        expect(sent).toStrictEqual(["one", "two"]);
    });
});

describe("createHardwareEnter when the field inserts the newline before the submit is reported", () => {
    it("sends on Enter and keeps no newline", () => {
        const { change, draft, sent, submit } = setup("hello", true);

        change("hello\n");

        expect(draft.get()).toBe("hello\n");

        submit();

        expect(sent).toStrictEqual(["hello"]);
        expect(draft.get()).toBe("");
    });

    it("takes the newline back out of a blocked Enter and keeps the text", () => {
        const { change, draft, send, state, submit } = setup("draft", true);

        state.canSend = false;
        change("draft\n");
        submit();

        expect(send).not.toHaveBeenCalled();
        expect(draft.get()).toBe("draft");
    });

    it("does not let a Shift+Enter newline pair with a submit that comes long after it", () => {
        const { change, clock, draft, send, submit } = setup("a", true);

        change("a\n");
        clock.at += ENTER_PAIR_WINDOW_MS + 1;
        submit();

        expect(send).not.toHaveBeenCalled();
        expect(draft.get()).toBe("a\n");
    });

    it("does not undo a newline typed after the one a submit would pair with", () => {
        const { change, draft, send, submit } = setup("a", true);

        change("a\n");
        change("a\nb");
        submit();

        expect(send).not.toHaveBeenCalled();
        expect(draft.get()).toBe("a\nb");
    });

    it("sends once for a submit reported twice after its newline", () => {
        const { change, send, submit } = setup("hello", true);

        change("hello\n");
        submit();
        submit();

        expect(send).toHaveBeenCalledOnce();
    });
});

describe("createHardwareEnter when the submit is always reported first", () => {
    it("never pairs a submit with a newline that arrived before it", () => {
        const { change, draft, send, submit } = setup("hello", false);

        change("hello\n");
        submit();

        expect(send).not.toHaveBeenCalled();
        expect(draft.get()).toBe("hello\n");
    });
});
