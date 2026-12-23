import { describe, expect, it, vi } from "vitest";

import { createDraftStore } from "./draft-store";
import { createHardwareEnter, ENTER_PAIR_WINDOW_MS, isNewlineInsertion } from "./hardware-enter";

/** A composer as the chat screen wires it: a send reads the draft and clears it, as `send` does. */
const setup = (initial = "") => {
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
    const enter = createHardwareEnter(() => clock.at);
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
        submit: () => enter.submit(context()),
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

describe(createHardwareEnter, () => {
    it("sends on Enter when the submit comes first and the newline after it, and keeps no newline", () => {
        const { change, draft, sent, submit } = setup("hello");

        submit();
        change("hello\n");

        expect(sent).toStrictEqual(["hello"]);
        expect(draft.get()).toBe("");
    });

    it("sends on Enter when the newline comes first and the submit after it, and keeps no newline", () => {
        const { change, draft, sent, submit } = setup("hello");

        change("hello\n");

        expect(draft.get()).toBe("hello\n");

        submit();

        expect(sent).toStrictEqual(["hello"]);
        expect(draft.get()).toBe("");
    });

    it("sends the text as typed when Enter is pressed in the middle of it", () => {
        const { change, sent, submit } = setup("hello world");

        submit();
        change("hello\n world");

        expect(sent).toStrictEqual(["hello world"]);
    });

    it("takes the newline back out of a blocked Enter and keeps the text", () => {
        const first = setup("draft");

        first.state.canSend = false;
        first.submit();
        first.change("draft\n");

        expect(first.send).not.toHaveBeenCalled();
        expect(first.draft.get()).toBe("draft");

        const second = setup("draft");

        second.state.canSend = false;
        second.change("draft\n");
        second.submit();

        expect(second.send).not.toHaveBeenCalled();
        expect(second.draft.get()).toBe("draft");
    });

    it("leaves an empty composer empty on Enter", () => {
        const { change, draft, sent, submit } = setup();

        submit();
        change("\n");

        expect(sent).toStrictEqual([]);
        expect(draft.get()).toBe("");
    });

    it("keeps the newline of Shift+Enter, which reports no submit", () => {
        const { change, draft, send } = setup("one");

        change("one\n");
        change("one\ntwo");

        expect(send).not.toHaveBeenCalled();
        expect(draft.get()).toBe("one\ntwo");
    });

    it("sends nothing for a submit that no newline follows, such as an Enter the input method took to confirm composed text", () => {
        const { change, clock, draft, send, submit } = setup("にほん");

        submit();
        clock.at += ENTER_PAIR_WINDOW_MS + 1;
        change("日本");

        expect(send).not.toHaveBeenCalled();
        expect(draft.get()).toBe("日本");
    });

    it("does not let a stale submit turn a later Shift+Enter into a send", () => {
        const { change, clock, draft, send, submit } = setup("a");

        submit();
        clock.at += ENTER_PAIR_WINDOW_MS + 1;
        change("a\n");

        expect(send).not.toHaveBeenCalled();
        expect(draft.get()).toBe("a\n");
    });

    it("does not let a Shift+Enter newline pair with a submit that comes long after it", () => {
        const { change, clock, draft, send, submit } = setup("a");

        change("a\n");
        clock.at += ENTER_PAIR_WINDOW_MS + 1;
        submit();

        expect(send).not.toHaveBeenCalled();
        expect(draft.get()).toBe("a\n");
    });

    it("does not undo a newline typed after the one a submit would pair with", () => {
        const { change, draft, send, submit } = setup("a");

        change("a\n");
        change("a\nb");
        submit();

        expect(send).not.toHaveBeenCalled();
        expect(draft.get()).toBe("a\nb");
    });

    it("sends once for one press that reports its submit twice", () => {
        const { change, send, sent, submit } = setup("hello");

        submit();
        submit();
        change("hello\n");

        expect(send).toHaveBeenCalledOnce();
        expect(sent).toStrictEqual(["hello"]);
    });

    it("sends once for a submit twice reported after its newline", () => {
        const { change, send, submit } = setup("hello");

        change("hello\n");
        submit();
        submit();

        expect(send).toHaveBeenCalledOnce();
    });

    it("sends once for a held Enter: the later presses find an empty composer", () => {
        const { change, draft, send, sent, submit } = setup("hello");

        for (let press = 0; press < 3; press += 1) {
            submit();
            change(`${draft.get()}\n`);
        }

        expect(send).toHaveBeenCalledTimes(3);
        expect(sent).toStrictEqual(["hello"]);
        expect(draft.get()).toBe("");
    });

    it("sends a second message typed after the first", () => {
        const { change, sent, submit } = setup("one");

        submit();
        change("one\n");
        change("two");
        submit();
        change("two\n");

        expect(sent).toStrictEqual(["one", "two"]);
    });
});
