import { describe, expect, it } from "vitest";

import { backfillApprovalReplyKey } from "./migrations";

type Row = Record<string, unknown>;

const up = backfillApprovalReplyKey.up as unknown as (document: Row) => Row | undefined;

const approval = (extra: Row = {}, config: Row = {}): Row => {
    return { _id: "a1", approvalId: "appr-1", config: { model: "m", ...config }, status: "pending", threadId: "t1", userId: "u1", ...extra };
};

describe("backfillApprovalReplyKey", () => {
    it("fills the key the snapshot carries, like replyKeyOfStream", () => {
        expect.assertions(2);

        const row = approval({ streamId: "s-continuation" }, { replyKey: "s-first" });

        expect(up(row)).toStrictEqual({ ...row, replyKey: "s-first" });
        // A continuation's own stream id is not the reply's key while the snapshot names another.
        expect(up(row)?.replyKey).not.toBe("s-continuation");
    });

    it("falls back to the stream that answered the request when the snapshot names no key", () => {
        expect.assertions(1);

        expect(up(approval({ streamId: "s-1" }))?.replyKey).toBe("s-1");
    });

    it("leaves a row that has the key, and a row with neither a key nor a stream, alone", () => {
        expect.assertions(2);

        expect(up(approval({ replyKey: "s-first" }, { replyKey: "s-first" }))).toBeUndefined();
        expect(up(approval())).toBeUndefined();
    });

    it("is idempotent: a second run over the first's output changes nothing", () => {
        expect.assertions(2);

        const once = up(approval({}, { replyKey: "s-first" }));

        expect(once).toBeDefined();
        expect(up(once as Row)).toBeUndefined();
    });
});
