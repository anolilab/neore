import { describe, expect, it } from "vitest";

import { createDraftEditStore } from "./draft-edits";

const KEY = "commit\u{0}src/a.ts\u{0}c1";

const deferred = <Value>() => {
    let finish: (value: Value) => void = () => {};
    // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
    const promise = new Promise<Value>((resolve) => {
        finish = resolve;
    });

    return { promise, resolve: finish };
};

describe("createDraftEditStore", () => {
    it("holds the edit disabled while it saves, keeps the text and the reason on a refusal, and ends the edit on success", async () => {
        const store = createDraftEditStore();
        const refused = deferred<string | null>();

        store.open(KEY, "old");
        store.change(KEY, "new");

        const saving = store.save(KEY, async () => await refused.promise, "fallback");

        expect(store.get(KEY)).toMatchObject({ pending: true, text: "new" });

        // A second submit and an edit while saving are ignored.
        await store.save(KEY, async () => null, "fallback");
        store.change(KEY, "typed while saving");

        expect(store.get(KEY)?.text).toBe("new");

        refused.resolve("refused");
        await saving;

        expect(store.get(KEY)).toMatchObject({ error: "refused", pending: false, text: "new" });

        await store.save(KEY, async () => null, "fallback");

        expect(store.get(KEY)).toBeUndefined();
    });

    it("reads a save that throws as the fallback reason, with the text kept", async () => {
        const store = createDraftEditStore();

        store.open(KEY, "old");
        await store.save(
            KEY,
            async () => {
                throw new Error("offline");
            },
            "fallback",
        );

        expect(store.get(KEY)).toMatchObject({ error: "fallback", pending: false, text: "old" });
    });

    it("does not touch an edit opened again before an earlier save finished", async () => {
        const store = createDraftEditStore();
        const first = deferred<string | null>();

        store.open(KEY, "one");

        const saving = store.save(KEY, async () => await first.promise, "fallback");

        store.open(KEY, "two");
        first.resolve(null);
        await saving;

        expect(store.get(KEY)).toMatchObject({ pending: false, text: "two" });
    });

    it("cannot be closed while it saves, and tells its listeners about every change", async () => {
        const store = createDraftEditStore();
        const seen: (string | undefined)[] = [];
        const done = deferred<string | null>();

        store.subscribe(KEY, () => {
            seen.push(store.get(KEY)?.text);
        });
        store.open(KEY, "text");

        const saving = store.save(KEY, async () => await done.promise, "fallback");

        store.close(KEY);

        expect(store.get(KEY)?.pending).toBe(true);

        done.resolve(null);
        await saving;

        expect(seen).toEqual(["text", "text", undefined]);
    });

    it("lends focus to one editor at a time: to the one opened, and to the one that replaces an editor that held it", () => {
        const store = createDraftEditStore();

        store.keepFocus(KEY, "textarea");

        expect(store.takeFocus(KEY)).toBeUndefined();

        store.open(KEY, "text");

        expect(store.takeFocus(KEY)).toBe("textarea");
        expect(store.takeFocus(KEY)).toBeUndefined();

        store.keepFocus(KEY, "save");

        expect(store.takeFocus(KEY)).toBe("save");
    });

    it("keeps no listener entry for a key once its last listener is gone", () => {
        const store = createDraftEditStore();
        const stop = store.subscribe(KEY, () => {});

        expect(store.watchedKeys()).toBe(1);

        stop();

        expect(store.watchedKeys()).toBe(0);
    });
});
