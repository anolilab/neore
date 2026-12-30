import type { NotificationOutcome } from "@neore/backend/notifications/validators";
import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import useNotificationHeadline, { useNotificationBody, useNotificationSubject } from "./notification-labels";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/core/macro", () => {
    return {
        plural: (count: number, forms: { one: string; other: string }) => (count === 1 ? forms.one : forms.other).replace("#", () => String(count)),
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

describe("useNotificationHeadline", () => {
    it("names each end of a task by its own words", () => {
        const { result } = renderHook(() => useNotificationHeadline());
        const labelOf = (outcome: NotificationOutcome | undefined) => result.current({ outcome, type: "task" });

        expect((["failure", "skipped", "stopped", "success", "waiting", undefined] as const).map((outcome) => labelOf(outcome))).toStrictEqual([
            "Task failed",
            "Task skipped",
            "Task stopped",
            "Task finished",
            "A task waits for you",
            "Task finished",
        ]);
    });
});

describe("useNotificationSubject", () => {
    it("words the number of archived chats that will go, and leaves every other subject as it is stored", () => {
        const { result } = renderHook(() => useNotificationSubject());

        expect(result.current({ title: "12", type: "archived_chats" })).toBe("12 chats. Open to see them or keep one.");
        expect(result.current({ title: "1", type: "archived_chats" })).toBe("1 chat. Open to see it or keep it.");
        expect(result.current({ title: "12", type: "task" })).toBe("12");
    });
});

describe("useNotificationBody", () => {
    it("words a watch notice's reason keys, in order, and leaves out one it does not know", () => {
        const { result } = renderHook(() => useNotificationBody());

        expect(result.current({ body: "checks,review,nonsense", type: "pull_request_watch" })).toBe(
            "Checks are failing on its latest commit. Someone else reviewed it.",
        );
        expect(result.current({ type: "pull_request_watch" })).toBe("");
    });

    it("shows the stored text of every other type as it is", () => {
        const { result } = renderHook(() => useNotificationBody());

        expect(result.current({ body: "repo#7 · someone", type: "review_request" })).toBe("repo#7 · someone");
        expect(result.current({ type: "task" })).toBeUndefined();
    });
});
