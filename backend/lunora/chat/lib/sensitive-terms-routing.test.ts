import type { Id } from "../../_generated/dataModel";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { callOnShard } from "../../lib/cross-shard";
import { servesUser } from "../../lib/shard-context";
import { placeholderFor } from "./sensitive-terms";
import { mediaMaskFor, readSensitiveTermMask } from "./sensitive-terms-read";
import { entriesOf } from "./sensitive-terms-fixtures";

// The unit harness has one database for every shard, so the routing decision is checked here, against the shard helpers.
vi.mock("../../lib/shard-context", () => {
    return { servesUser: vi.fn() };
});

vi.mock("../../lib/cross-shard", () => {
    return { callOnShard: vi.fn() };
});

const THREAD = "thread-1" as Id<"threads">;

// The thread lookup answers with a thread owned by someone other than the caller, so the owner branch is what gets tested.
const contextWith = () => {
    const runQuery = vi.fn(async (reference: unknown) => {
        const name = JSON.stringify(reference);

        if (name.includes("getThreadInternal")) {
            return { userId: "owner-1" };
        }

        return name.includes("getSensitiveTermsInMediaQuery") ? true : entriesOf(["Anna Müller"]);
    });

    return { runQuery };
};

describe("sensitive terms on another user's shard", () => {
    beforeEach(() => {
        vi.mocked(servesUser).mockReset();
        vi.mocked(callOnShard).mockReset();
        vi.mocked(callOnShard).mockResolvedValue(entriesOf(["Anna Müller"]) as never);
    });

    it("reads the terms on this shard when it is the user's", async () => {
        vi.mocked(servesUser).mockReturnValue(true);
        const ctx = contextWith();

        const mask = await readSensitiveTermMask(ctx as never, "user-1");

        expect(ctx.runQuery).toHaveBeenCalledTimes(1);
        expect(callOnShard).not.toHaveBeenCalled();
        expect(mask?.mask("Anna Müller")).toBe(placeholderFor(entriesOf(["Anna Müller"]), "Anna Müller"));
    });

    it("reads the terms on the user's own shard when this run is elsewhere, so a missing local row is not 'no terms'", async () => {
        vi.mocked(servesUser).mockReturnValue(false);
        const ctx = contextWith();

        const mask = await readSensitiveTermMask(ctx as never, "user-1");

        expect(ctx.runQuery).not.toHaveBeenCalled();
        expect(callOnShard).toHaveBeenCalledWith(expect.anything(), { userId: "user-1" }, { shardKey: "user-1" });
        expect(mask?.mask("Anna Müller")).toBe(placeholderFor(entriesOf(["Anna Müller"]), "Anna Müller"));
    });

    it("routes the media setting read to the user's shard too, with the thread owner's policy subject", async () => {
        vi.mocked(servesUser).mockReturnValue(false);
        const ctx = contextWith();

        const mask = await mediaMaskFor(ctx as never, { threadId: THREAD, userId: "user-1" });

        expect(ctx.runQuery).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ userId: "user-1" }));
        expect(callOnShard).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ policyUserId: "owner-1", userId: "user-1" }), {
            shardKey: "user-1",
        });
        expect(mask?.mask("Anna Müller")).toBe(placeholderFor(entriesOf(["Anna Müller"]), "Anna Müller"));
    });
});
