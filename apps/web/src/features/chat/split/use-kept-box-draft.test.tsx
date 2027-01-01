import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clearComposerDrafts, peekWorkerDraft, saveWorkerDraft } from "./composer-drafts";
import { draftKey, resetStoredDraftsForTests } from "./stored-drafts";
import { useKeptBoxDraft } from "./use-kept-box-draft";

const stored = (owner: string, userId = "user-1"): string | undefined => JSON.parse(localStorage.getItem(draftKey(userId, owner)) ?? "null")?.v.t;

/** A box that holds `box.text`; `restored` is what the hook put into it. */
const openBox = (threadId: string, box: { text: string }, userId: string | undefined = "user-1") => {
    const restored: string[] = [];
    const view = renderHook(
        ({ revision }: { revision: string }) =>
            useKeptBoxDraft(threadId, () => box.text, {
                isOwn: () => true,
                isTyped: () => true,
                onRestore: (text) => {
                    Object.assign(box, { text });
                    restored.push(text);
                },
                revision,
                userId,
            }),
        { initialProps: { revision: box.text } },
    );

    return { ...view, restored };
};

const edit = (view: ReturnType<typeof openBox>, box: { text: string }, text: string) => {
    Object.assign(box, { text });
    view.rerender({ revision: text });
};

describe("useKeptBoxDraft, stored", () => {
    beforeEach(() => {
        localStorage.clear();
        resetStoredDraftsForTests();
        clearComposerDrafts();
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("writes the box after a pause, and the next box of the chat after a reload gets it back", async () => {
        const box = { text: "" };
        const view = openBox("host-1", box);

        await vi.dynamicImportSettled();
        edit(view, box, "fix the build");
        expect(stored("host-1")).toBeUndefined();
        act(() => vi.advanceTimersByTime(500));
        expect(stored("host-1")).toBe("fix the build");

        // A reload: nothing is kept in memory, the new box starts empty.
        view.unmount();
        saveWorkerDraft("host-1", "");

        const reloaded = { text: "" };
        const next = openBox("host-1", reloaded);

        await vi.dynamicImportSettled();
        expect(next.restored).toEqual(["fix the build"]);
    });

    it("never overwrites what was typed before the stored draft loaded", async () => {
        localStorage.setItem(draftKey("user-1", "host-1"), JSON.stringify({ t: Date.now(), v: { t: "old" }, w: "w" }));

        const box = { text: "typed" };
        const view = openBox("host-1", box);

        await vi.dynamicImportSettled();
        expect(view.restored).toEqual([]);
        expect(box.text).toBe("typed");
    });

    it("drops the stored draft when a send takes it, at once, so a reload during the send does not bring it back", async () => {
        const box = { text: "run it" };
        const view = openBox("host-1", box);

        await vi.dynamicImportSettled();
        act(() => view.result.current.flush());
        expect(stored("host-1")).toBe("run it");

        // What a direct send carries is no longer the draft: `read` answers without it.
        box.text = "";
        act(() => view.result.current.flush());
        expect(stored("host-1")).toBeUndefined();
    });

    it("keeps the text when the box goes, and still in memory for the next box", async () => {
        const box = { text: "" };
        const view = openBox("host-2", box);

        await vi.dynamicImportSettled();
        edit(view, box, "half a thought");
        view.unmount();

        expect(stored("host-2")).toBe("half a thought");
        expect(peekWorkerDraft("host-2")).toBe("half a thought");
    });

    it("stores nothing without an account, nothing that looks like a secret, and nothing after the account's drafts were cleared", async () => {
        const anonymous = { text: "hello" };

        openBox("host-3", anonymous, undefined).unmount();
        expect(stored("host-3")).toBeUndefined();

        const box = { text: "" };
        const view = openBox("host-3", box);

        await vi.dynamicImportSettled();
        edit(view, box, "key is sk-ant-api03-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA");
        act(() => vi.advanceTimersByTime(500));
        expect(stored("host-3")).toBeUndefined();

        edit(view, box, "plain text");
        act(() => vi.advanceTimersByTime(500));
        expect(stored("host-3")).toBe("plain text");

        // Sign-out: the account's drafts go, and the box that outlives it writes nothing more.
        clearComposerDrafts("user-1");
        edit(view, box, "after sign-out");
        act(() => vi.advanceTimersByTime(500));
        view.unmount();
        expect(stored("host-3")).toBeUndefined();
    });
});
