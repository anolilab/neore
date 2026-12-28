/** A notice about text that is hidden behind a prompt chip names the chip and opens it; one about typed text says nothing more. */
import { secretSpans } from "@neore/ai/utils";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Editor } from "@tiptap/core";
import { StarterKit } from "@tiptap/starter-kit";
import { afterEach, describe, expect, it, vi } from "vitest";

import PromptChip, { promptChipDraft } from "./composer-tiptap/extensions/prompt-chip";
import FlaggedPromptNote from "./flagged-prompt-note";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const KEY = `ghp_${"aB3".repeat(12)}`;
const editors: Editor[] = [];

const noteFor = (chip: { label: string; text: string }, typed: string) => {
    const made = new Editor({
        element: document.body.appendChild(document.createElement("div")),
        extensions: [StarterKit.configure({ blockquote: false, codeBlock: false }), PromptChip],
    });

    editors.push(made);
    promptChipDraft(made, chip, "");
    made.commands.insertContent(typed);

    return <FlaggedPromptNote draft={made.getText()} getEditor={() => made} isFlagged={(text) => secretSpans(text).length > 0} />;
};

describe("FlaggedPromptNote", () => {
    afterEach(() => {
        for (const editor of editors) {
            editor.destroy();
        }

        editors.length = 0;
    });

    it("names the chip whose prompt holds the text, and shows that prompt", async () => {
        const user = userEvent.setup();

        Element.prototype.scrollIntoView = vi.fn();
        render(noteFor({ label: "1 review asking for changes", text: `Look at the review.\nUse ${KEY}` }, "please"));

        expect(screen.getByRole("status").textContent).toBe("It is in the added prompt “1 review asking for changes”.");

        await user.click(screen.getByRole("button", { name: "Show the prompt" }));

        expect(screen.getByText(new RegExp(KEY, "u"))).toBeTruthy();
    });

    it("says nothing when the text is in what the person typed", () => {
        const { container } = render(noteFor({ label: "Merge conflicts", text: "Resolve the conflicts." }, KEY));

        expect(container.textContent).toBe("");
    });
});
