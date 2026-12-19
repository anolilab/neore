import { fireEvent, render, screen } from "@testing-library/react";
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
    it("keeps focus on Save, which stays focusable, when a save disables the control it would give focus to", () => {
        render(form({ pending: true, takeFocus: () => "save" }));

        const save = screen.getByRole("button", { name: "Save" });

        expect(save.getAttribute("aria-disabled")).toBe("true");
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(save);
    });

    it("moves focus from the text area to Save when a save starts", () => {
        const { rerender } = render(form());

        screen.getByRole("textbox").focus();
        rerender(form({ pending: true }));

        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Save" }));
    });

    it("moves focus from the text area to Save before the save starts, so the browser has no disabled text area to blur", () => {
        let heldWhenSaveStarts: Element | null = null;
        const onSubmit = vi.fn(() => {
            // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
            heldWhenSaveStarts = document.activeElement;
        });

        render(form({ onSubmit }));

        const field = screen.getByRole("textbox");

        field.focus();
        // eslint-disable-next-line testing-library/no-node-access -- the form has no role or label to find it by
        fireEvent.submit(field.closest("form") as HTMLFormElement);

        expect(onSubmit).toHaveBeenCalledTimes(1);
        // Read inside the owner's handler: the text area is still enabled there, and focus has already left it.
        expect(heldWhenSaveStarts).toBe(screen.getByRole("button", { name: "Save" }));
    });

    it("announces a save under way in a polite status that Save is described by, and keeps the Save label", () => {
        const { rerender } = render(form());

        const status = screen.getByRole("status");

        expect(status.getAttribute("aria-live")).toBe("polite");
        expect(status.textContent).toBe("");
        // Empty, it is still in the accessibility tree (found by role above, which skips hidden elements), and no class hides it.
        expect(status.className).not.toContain("hidden");

        rerender(form({ pending: true }));

        // The same live region gets the text, which is what makes it announced.
        expect(screen.getByRole("status")).toBe(status);
        expect(status.textContent).toBe("Saving…");

        const save = screen.getByRole("button", { name: "Save" });

        expect(save.getAttribute("aria-describedby")).toBe(status.id);

        rerender(form());

        expect(status.textContent).toBe("");
    });

    it("links a save error to the field, so it is read with the field", () => {
        render(form({ error: "Could not save" }));

        const field = screen.getByRole("textbox");
        const alert = screen.getByRole("alert");

        expect(field.getAttribute("aria-describedby")).toBe(alert.id);
    });

    it("does not call the text invalid when the save failed for another reason, such as the network or a stale diff", () => {
        render(form({ error: "The change has new commits since you started this review." }));

        const field = screen.getByRole("textbox");

        expect(field.hasAttribute("aria-invalid")).toBe(false);
        expect(field.getAttribute("aria-describedby")).toBe(screen.getByRole("alert").id);
    });

    it("describes the field by no error while there is none", () => {
        render(form());

        const field = screen.getByRole("textbox");

        expect(field.hasAttribute("aria-describedby")).toBe(false);
    });

    it("says why Save is off while the comment is empty, and not once there is text", () => {
        const { rerender } = render(form({ body: "" }));
        const save = screen.getByRole("button", { name: "Save" });

        expect(screen.getByText("Write some text first: the button stays off while the box is empty.")).toBeTruthy();
        expect(save.getAttribute("aria-disabled")).toBe("true");
        expect(save.getAttribute("aria-describedby")).toBe(screen.getByText("Write some text first: the button stays off while the box is empty.").id);

        rerender(form({ body: "text" }));

        expect(screen.queryByText("Write some text first: the button stays off while the box is empty.")).toBeNull();
    });

    it("describes the empty field by the hint, so it is read when the field takes focus, and by the error too when there is one", () => {
        const hint = "Write some text first: the button stays off while the box is empty.";
        const { rerender } = render(form({ body: "" }));

        expect(screen.getByRole("textbox").getAttribute("aria-describedby")).toBe(screen.getByText(hint).id);

        rerender(form({ body: "", error: "Could not save" }));

        expect(screen.getByRole("textbox").getAttribute("aria-describedby")).toBe(`${screen.getByText(hint).id} ${screen.getByRole("alert").id}`);

        // Once text is typed, or while a save is under way, the hint is gone and the field no longer points at it.
        rerender(form({ body: "text" }));

        expect(screen.getByRole("textbox").hasAttribute("aria-describedby")).toBe(false);

        rerender(form({ body: "", pending: true }));

        expect(screen.getByRole("textbox").hasAttribute("aria-describedby")).toBe(false);
    });
});
