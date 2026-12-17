import type { Id } from "../../_generated/dataModel";
import { describe, expect, it, vi } from "vitest";

import { mediaMaskFor } from "./sensitive-terms-read";
import { placeholderFor } from "./sensitive-terms";
import { entriesOf } from "./sensitive-terms-fixtures";

const THREAD = "thread-1" as Id<"threads">;

/** A context whose media setting answers `enabled` and whose saved terms are `terms`; `reads` records each reference. */
const contextWith = (enabled: boolean, terms: string[]) => {
    const reads: string[] = [];
    const runQuery = vi.fn(async (reference: unknown) => {
        const name = JSON.stringify(reference);

        reads.push(name);

        return name.includes("getSensitiveTermsInMediaQuery") ? enabled : entriesOf(terms);
    });

    return { reads, runQuery };
};

describe(mediaMaskFor, () => {
    it("masks a media prompt with the person's terms while the media setting is on", async () => {
        const { runQuery } = contextWith(true, ["Anna Müller"]);

        const mask = await mediaMaskFor({ runQuery } as never, { threadId: THREAD, userId: "user-1" });

        expect(mask?.mask("A portrait of Anna Müller")).toBe(`A portrait of ${placeholderFor(entriesOf(["Anna Müller"]), "Anna Müller")}`);
    });

    it("leaves a media prompt unmasked, and reads no terms, while the media setting is off", async () => {
        const { reads, runQuery } = contextWith(false, ["Anna Müller"]);

        const mask = await mediaMaskFor({ runQuery } as never, { threadId: THREAD, userId: "user-1" });

        expect(mask).toBeUndefined();
        expect(reads.some((name) => name.includes("getSensitiveTermsQuery"))).toBe(false);
    });

    it("leaves a media prompt unmasked when the person has no terms, even while the setting is on", async () => {
        const { runQuery } = contextWith(true, []);

        const mask = await mediaMaskFor({ runQuery } as never, { threadId: THREAD, userId: "user-1" });

        expect(mask).toBeUndefined();
    });
});
