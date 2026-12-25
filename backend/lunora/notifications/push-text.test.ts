import { describe, expect, it } from "vitest";

import { pushHeadline } from "./push-text";

describe("pushHeadline", () => {
    it("words the bare number an archived-chats notice stores", () => {
        expect(pushHeadline({ title: "12", type: "archived_chats" })).toStrictEqual({
            body: "Chats: 12. Open to see them or keep one.",
            title: "Archived chats will be deleted in a week",
        });
    });

    it("leaves every other subject as it is stored", () => {
        expect(pushHeadline({ body: "Done", title: "Weekly report", type: "task" })).toStrictEqual({ body: "Weekly report\nDone", title: "Task finished" });
    });
});
