import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { t: text };
        },
    };
});

const { useReviewMessages } = await import("./use-review-messages");

describe("the words for a viewed mark that did not go through", () => {
    it("asks to try again, and does not send the reviewer to check the host, when the mark was not sent (host_error)", () => {
        const { result } = renderHook(() => useReviewMessages("GitHub"));
        const text = result.current.write({ status: "host_error" });

        expect(text).toContain("Try again");
        expect(text).not.toContain("may have taken");
    });

    it("tells the reviewer to check the host only when the write is unconfirmed", () => {
        const { result } = renderHook(() => useReviewMessages("GitHub"));

        expect(result.current.write({ status: "unconfirmed" })).toContain("Check on GitHub");
    });
});
