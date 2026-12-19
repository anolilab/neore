import { describe, expect, it, vi } from "vitest";

import { createReturnedPrompts } from "./returned-prompts";

describe(createReturnedPrompts, () => {
    it("keeps each chat's prompts apart, oldest first", () => {
        const store = createReturnedPrompts();

        store.add("t1", { clientMessageId: "a", prompt: "first", reason: "x" });
        store.add("t1", { clientMessageId: "b", prompt: "second", reason: "x" });
        store.add("t2", { clientMessageId: "c", prompt: "elsewhere", reason: "x" });

        expect(store.list("t1").map((item) => item.prompt)).toStrictEqual(["first", "second"]);
        expect(store.list("t2").map((item) => item.prompt)).toStrictEqual(["elsewhere"]);
        expect(store.list("t3")).toStrictEqual([]);
    });

    it("finds the item holding exactly a prompt, which a send of that text resends", () => {
        const store = createReturnedPrompts();

        store.add("t1", { clientMessageId: "a", prompt: "hello", reason: "x" });

        expect(store.withPrompt("t1", "hello")?.clientMessageId).toBe("a");
        expect(store.withPrompt("t1", "hello again")).toBeUndefined();
        expect(store.withPrompt("t2", "hello")).toBeUndefined();
    });

    it("does not pick an item when two hold the same prompt: only an item's own Resend says which", () => {
        const store = createReturnedPrompts();

        store.add("t1", { clientMessageId: "a", prompt: "hello", reason: "x" });
        store.add("t1", { clientMessageId: "b", prompt: "hello", reason: "x" });

        expect(store.withPrompt("t1", "hello")).toBeUndefined();
    });

    it("moves a chat's items after the target's own, and forgets the chat it left", () => {
        const store = createReturnedPrompts();

        store.add("new", { clientMessageId: "a", prompt: "first", reason: "x" });
        store.add("t1", { clientMessageId: "b", prompt: "second", reason: "x" });
        store.move("new", "t1");

        expect(store.list("t1").map((item) => item.prompt)).toStrictEqual(["second", "first"]);
        expect(store.list("new")).toStrictEqual([]);
    });

    it("marks an item as being resent until it settles, and tells its listeners", () => {
        const store = createReturnedPrompts();
        const listener = vi.fn();
        const id = store.add("t1", { clientMessageId: "a", prompt: "first", reason: "x" });

        store.subscribe(listener);
        store.setResending(id, true);
        expect(store.resending().has(id)).toBe(true);

        const marked = store.resending();

        store.setResending(id, true);
        expect(store.resending()).toBe(marked);
        expect(listener).toHaveBeenCalledTimes(1);

        store.setResending(id, false);
        expect(store.resending().has(id)).toBe(false);

        store.setResending(id, true);
        store.clear();
        expect(store.resending().size).toBe(0);
    });

    it("updates an item in place, keeping its id and place", () => {
        const store = createReturnedPrompts();
        const firstId = store.add("t1", { clientMessageId: "a", prompt: "first", reason: "x" });

        store.add("t1", { clientMessageId: "b", prompt: "second", reason: "x" });
        store.update(firstId, { clientMessageId: null, reason: "y" });

        expect(store.list("t1")).toStrictEqual([
            { clientMessageId: null, id: firstId, prompt: "first", reason: "y" },
            expect.objectContaining({ prompt: "second" }),
        ]);
    });

    it("removes one item, and forgets a chat left empty", () => {
        const store = createReturnedPrompts();
        const firstId = store.add("t1", { clientMessageId: "a", prompt: "first", reason: "x" });
        const secondId = store.add("t1", { clientMessageId: "b", prompt: "second", reason: "x" });

        store.remove(firstId);
        expect(store.list("t1").map((item) => item.id)).toStrictEqual([secondId]);

        store.remove(secondId);
        expect(store.list("t1")).toStrictEqual([]);
    });

    it("settles an item by its id after it moved to another chat, and never puts back one that is gone", () => {
        const store = createReturnedPrompts();
        const id = store.add("new", { clientMessageId: "a", prompt: "first", reason: "x" });

        store.move("new", "t1");
        store.update(id, { reason: "later" });
        expect(store.list("t1")[0]?.reason).toBe("later");

        store.remove(id);
        store.update(id, { reason: "again" });
        store.remove(id);
        expect(store.list("t1")).toStrictEqual([]);
        expect(store.list("new")).toStrictEqual([]);
    });

    it("remembers a refused chat until it is allowed again", () => {
        const store = createReturnedPrompts({ now: () => 1000 });

        store.add("t1", { clientMessageId: "a", prompt: "first", reason: "x" });
        store.forget("t1");
        expect(store.isRefused("t1")).toBe(true);

        store.allow("t1", 1001);
        expect(store.isRefused("t1")).toBe(false);

        store.forget("t1");
        store.clear();
        expect(store.isRefused("t1")).toBe(false);
    });

    it("lets a refused chat hold items again only for a read that began after the refusal", () => {
        const clock = { at: 1000 };
        const store = createReturnedPrompts({ now: () => clock.at });

        store.forget("t1");

        // A read that began before the refusal was recorded does not undo it; one that began after it does.
        store.allow("t1", 999);
        expect(store.isRefused("t1")).toBe(true);

        store.allow("t1", 1001);
        expect(store.isRefused("t1")).toBe(false);
    });

    it("keeps a chat open when a read of it began in the same millisecond as the refusal it is ordered against", () => {
        const store = createReturnedPrompts({ now: () => 1000 });

        store.allow("t1", 1000);
        store.add("t1", { clientMessageId: "a", prompt: "queued", reason: "x" });
        store.forget("t1", 1000);

        expect(store.isRefused("t1")).toBe(false);
        expect(store.list("t1").map((item) => item.prompt)).toStrictEqual(["queued"]);
    });

    it("drops an item the server saved into a refused chat, wherever it is shown, and takes nothing into a refused chat", () => {
        const store = createReturnedPrompts();

        store.add("new", { clientMessageId: "a", prompt: "linked", reason: "x", savedThreadId: "t7" });
        store.add("new", { clientMessageId: "b", prompt: "unlinked", reason: "x" });
        store.forget("t7");

        expect(store.list("new").map((item) => item.prompt)).toStrictEqual(["unlinked"]);

        // A refused destination takes nothing, and nothing is dropped for it.
        store.move("new", "t7");
        expect(store.list("t7")).toStrictEqual([]);
        expect(store.list("new").map((item) => item.prompt)).toStrictEqual(["unlinked"]);
    });

    it("sends an item that never reached the server to the chat it moved into, and keeps a maybe-saved one's own target", () => {
        const store = createReturnedPrompts();

        store.add("new", { clientMessageId: "a", prompt: "never sent", reason: "x" });
        store.add("new", { clientMessageId: "b", mayHaveBeenSent: true, prompt: "maybe saved", reason: "x" });
        store.move("new", "t1");

        expect(store.list("t1").map((item) => [item.prompt, item.threadId])).toStrictEqual([
            ["never sent", "t1"],
            ["maybe saved", undefined],
        ]);
    });

    it("keeps a deleted chat refused whatever a later read answers, and lets a read reopen one that was only locked", () => {
        const store = createReturnedPrompts({ now: () => 1000 });

        store.forget("locked");
        store.forget("deleted", undefined, { isGone: true });

        const later = 2000;

        store.allow("locked", later);
        store.allow("deleted", later);

        expect(store.isRefused("locked")).toBe(false);
        expect(store.isRefused("deleted")).toBe(true);
    });

    it("lists the unsaved chats that hold prompts, each by its own key, and drops one when its last prompt goes", () => {
        const store = createReturnedPrompts();
        const first = store.add("new:1", { clientMessageId: "a", prompt: "first chat's prompt", reason: "x" });

        store.add("new:2", { clientMessageId: "b", prompt: "second chat's prompt", reason: "x" });
        store.add("t1", { clientMessageId: "c", prompt: "a saved chat's prompt", reason: "x" });

        expect(store.unsavedChats().map((chat) => [chat.key, chat.count, chat.preview])).toStrictEqual([
            ["new:1", 1, "first chat's prompt"],
            ["new:2", 1, "second chat's prompt"],
        ]);

        const before = store.unsavedChats();

        expect(store.unsavedChats()).toBe(before);

        store.remove(first);
        expect(store.unsavedChats().map((chat) => chat.key)).toStrictEqual(["new:2"]);

        store.clear();
        expect(store.unsavedChats()).toStrictEqual([]);
    });

    it("says whether an item is still queued, wherever it is", () => {
        const store = createReturnedPrompts();
        const id = store.add("t1", { clientMessageId: "a", prompt: "first", reason: "x" });

        expect(store.has(id)).toBe(true);

        store.remove(id);
        expect(store.has(id)).toBe(false);
    });

    it("counts every refusal of a chat, even one already refused", () => {
        const store = createReturnedPrompts();

        store.forget("t1");
        store.forget("t1");

        expect(store.refusalCount("t1")).toBe(2);
        expect(store.refusalCount("t2")).toBe(0);
    });

    it("forgets one chat's items and leaves the others", () => {
        const store = createReturnedPrompts();

        store.add("t1", { clientMessageId: "a", prompt: "first", reason: "x" });
        store.add("t2", { clientMessageId: "b", prompt: "second", reason: "x" });
        store.forget("t1");

        expect(store.list("t1")).toStrictEqual([]);
        expect(store.list("t2")).toHaveLength(1);
    });

    it("clears every chat at sign-out", () => {
        const store = createReturnedPrompts();

        store.add("t1", { clientMessageId: "a", prompt: "first", reason: "x" });
        store.add("new", { clientMessageId: null, prompt: "second", reason: "x" });
        store.clear();

        expect(store.list("t1")).toStrictEqual([]);
        expect(store.list("new")).toStrictEqual([]);
    });

    it("hands back the same array until a chat's items change, and tells its listeners when they do", () => {
        const store = createReturnedPrompts();
        const listener = vi.fn();
        const unsubscribe = store.subscribe(listener);

        const before = store.list("t1");

        expect(store.list("t1")).toBe(before);

        store.add("t1", { clientMessageId: "a", prompt: "first", reason: "x" });
        expect(listener).toHaveBeenCalledTimes(1);
        expect(store.list("t1")).not.toBe(before);

        unsubscribe();
        store.add("t1", { clientMessageId: "b", prompt: "second", reason: "x" });
        expect(listener).toHaveBeenCalledTimes(1);
    });
});
