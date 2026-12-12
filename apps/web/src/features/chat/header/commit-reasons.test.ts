import type { I18n } from "@lingui/core";
import { describe, expect, it, vi } from "vitest";

import { commitReasonText } from "./commit-reasons";

// The unit-test transform does not compile Lingui macros: a message keeps its text as its id.
vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray, ...values: unknown[]) => {
            return { id: String.raw({ raw: strings }, ...values) };
        },
    };
});

const i18n = { _: (descriptor: { id?: string }) => `translated: ${descriptor.id ?? ""}` } as unknown as Pick<I18n, "_">;

describe(commitReasonText, () => {
    it("translates a phrase the backend can send", () => {
        expect(commitReasonText(i18n, "This is the default branch; start a branch for this work first.")).toBe(
            "translated: This is the default branch; start a branch for this work first.",
        );
        expect(commitReasonText(i18n, "The computer did not answer.")).toBe("translated: The computer did not answer.");
    });

    it("shows a phrase it does not know as it came", () => {
        expect(commitReasonText(i18n, "Something new.")).toBe("Something new.");
    });
});
