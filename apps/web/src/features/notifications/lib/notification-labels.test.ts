import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { useNotificationSubject } from "./notification-labels";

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

describe("useNotificationSubject", () => {
    it("words the number of archived chats that will go, and leaves every other subject as it is stored", () => {
        const { result } = renderHook(() => useNotificationSubject());

        expect(result.current({ title: "12", type: "archived_chats" })).toBe("12 chats. Open to see them or keep one.");
        expect(result.current({ title: "1", type: "archived_chats" })).toBe("1 chat. Open to see it or keep it.");
        expect(result.current({ title: "12", type: "task" })).toBe("12");
    });
});
