import { describe, expect, it } from "vitest";

import { pushHeadline } from "./push-text";

describe("pushHeadline", () => {
    it("words a pull request watch notice's reason keys in English, and drops one it does not know", () => {
        expect(pushHeadline({ body: "checks,review,nonsense", title: "octo/hello#7", type: "pull_request_watch" })).toStrictEqual({
            body: "octo/hello#7\nchecks are failing on its latest commit; someone else reviewed it",
            title: "A pull request you watch changed",
        });
    });

    it("cuts the body before an emoji rather than through it", () => {
        // The 300th unit is the first half of the pair.
        const { body } = pushHeadline({ title: `${"y".repeat(299)}😀`, type: "task" });

        expect(body).toBe("y".repeat(299));
    });

    it("words the bare number an archived-chats notice stores", () => {
        expect(pushHeadline({ title: "12", type: "archived_chats" })).toStrictEqual({
            body: "Chats: 12. Open to see them or keep one.",
            title: "Archived chats will be deleted in a week",
        });
    });

    it.each([
        ["failure", "Task failed"],
        ["skipped", "Task skipped"],
        ["stopped", "Task stopped"],
        ["success", "Task finished"],
        ["waiting", "A task waits for you"],
    ] as const)("says of a task whose outcome is %s: %s", (outcome, title) => {
        expect(pushHeadline({ outcome, title: "Weekly report", type: "task" }).title).toBe(title);
    });

    it("says of a trigger's run that it was skipped or stopped, and not that it failed", () => {
        expect(pushHeadline({ outcome: "skipped", title: "Issues", type: "trigger" }).title).toBe("Trigger run skipped");
        expect(pushHeadline({ outcome: "stopped", title: "Issues", type: "trigger" }).title).toBe("Trigger run stopped");
    });

    it("leaves every other subject as it is stored", () => {
        expect(pushHeadline({ body: "Done", title: "Weekly report", type: "task" })).toStrictEqual({ body: "Weekly report\nDone", title: "Task finished" });
    });
});
