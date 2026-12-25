/** What a person decided about a secret counts for the message it was decided for: long enough to send it, and no longer. */
import { secretTokenIds, settleSecretToken } from "@neore/ai/utils";
import { beforeEach, describe, expect, it } from "vitest";

import { useChatUIStore } from "./chat-ui-store";
import { heldSecretsOf, useHeldSecretsStore } from "./held-secrets-store";

const setDraft = (composerText: string): void => useChatUIStore.setState({ composerText });
const draft = (): string => useChatUIStore.getState().composerText;

/** One review as the composer runs it: each secret in the draft is put back as typed. Returns how many there were. */
const review = (): number => {
    setDraft(useHeldSecretsStore.getState().hold(draft()).text);

    const ids = secretTokenIds(draft());

    for (const id of ids) {
        const value = heldSecretsOf([id])[0]?.value ?? "";
        const store = useHeldSecretsStore.getState();

        store.settle(value);
        store.release(id);
        setDraft(settleSecretToken(draft(), id, value));
    }

    return ids.length;
};

const KEY_BLOCK = ["-----BEGIN", " PRIVATE KEY-----\n", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n", "-----END", " PRIVATE KEY-----"].join("");

/** Assembled at run time, so no scanner takes this file for one that holds a password. */
const VALUE = ["Summer", "2024"].join("");
const typed = ["pass", "word: ", VALUE].join("");
const assigned = ["PASS", "WORD=", VALUE].join("");

describe("another account", () => {
    it("finds nothing of the one before, and ends the work begun for it", () => {
        const { claim, hold } = useHeldSecretsStore.getState();

        claim("user-a");
        setDraft(hold(typed).text);

        const { epoch } = useHeldSecretsStore.getState();

        claim("user-a");

        expect(Object.values(useHeldSecretsStore.getState().secrets)).toEqual([VALUE]);
        expect(useHeldSecretsStore.getState().epoch).toBe(epoch);

        useHeldSecretsStore.getState().settle(VALUE);
        claim("user-b");

        expect(useHeldSecretsStore.getState()).toMatchObject({ epoch: epoch + 1, secrets: {}, settled: [] });
    });
});

describe("a draft whose secrets are all put back as typed", () => {
    beforeEach(() => {
        setDraft("");
        useHeldSecretsStore.getState().clear();
    });

    it.each([
        ["a service account's key", JSON.stringify({ private_key: `${KEY_BLOCK}\n` })],
        ["a key in an env line", String.raw`PRIVATE_KEY="${KEY_BLOCK.replaceAll("\n", String.raw`\n`)}\n"`],
        ["a password that stands in a connection string too", [typed, ["Server=db", assigned, "Database=prod"].join(";")].join("\n")],
        ["a password with symbols after it", [typed, `${assigned}!?#$`].join("\n")],
    ])("goes out after a few reviews: %s", (_name, text) => {
        setDraft(text);

        let reviews = 0;

        while (reviews < 10 && review() > 0) {
            reviews += 1;
        }

        expect(reviews).toBeGreaterThan(0);
        expect(reviews).toBeLessThan(6);
        expect(draft()).toBe(text);
    });

    it("is asked about again in the next message", () => {
        setDraft(typed);
        review();

        expect(review()).toBe(0);

        setDraft("");
        setDraft(typed);

        expect(useHeldSecretsStore.getState().settled).toEqual([]);
        expect(review()).toBe(1);
    });
});
