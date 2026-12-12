import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ComposerForm } from "./comment-composer";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { t: text };
        },
    };
});

const form = (overrides: Partial<Parameters<typeof ComposerForm>[0]> = {}) => (
    <ComposerForm
        body="text"
        error={null}
        label="Comment"
        onBodyChange={vi.fn()}
        onCancel={vi.fn()}
        onSubmit={vi.fn()}
        pending={false}
        submitLabel="Save"
        takeFocus={() => undefined}
        {...overrides}
    />
);

describe("ComposerForm", () => {
    it("keeps focus in the editor when the control it would give focus to is disabled by a save under way", () => {
        render(form({ pending: true, takeFocus: () => "save" }));

        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).not.toBe(document.body);

        expect(document.activeElement?.tagName).toBe("FORM");
    });

    it("hands focus to the replacement when the form itself held it as the form goes", () => {
        const onRelease = vi.fn();
        const { unmount } = render(form({ onRelease, pending: true, takeFocus: () => "save" }));

        unmount();

        expect(onRelease).toHaveBeenCalledWith("textarea");
    });

    it("links a save error to the field, so it is read with the field", () => {
        render(form({ error: "Could not save" }));

        const field = screen.getByRole("textbox");
        const alert = screen.getByRole("alert");

        expect(field.getAttribute("aria-describedby")).toBe(alert.id);
        expect(field.getAttribute("aria-invalid")).toBe("true");
    });

    it("describes the field by no error while there is none", () => {
        render(form());

        const field = screen.getByRole("textbox");

        expect(field.hasAttribute("aria-describedby")).toBe(false);
    });
});
