import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import DraftCommentCard from "./draft-comment-card";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { t: text };
        },
    };
});

describe("DraftCommentCard", () => {
    it("gives focus to the comment's Edit button when the editor is cancelled, instead of dropping it to the document", () => {
        render(<DraftCommentCard body="Looks odd" editKey="k" locked={false} onDelete={async () => null} onEdit={async () => null} />);

        fireEvent.click(screen.getByRole("button", { name: "Edit" }));
        screen.getByRole("button", { name: "Cancel" }).focus();
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

        // eslint-disable-next-line testing-library/no-node-access -- where focus is, is what is asserted
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Edit" }));
    });

    it("keeps focus on the comment's card when the editor is cancelled and the review is locked, so no Edit button is there to take it", () => {
        const { rerender } = render(<DraftCommentCard body="Looks odd" editKey="k3" locked={false} onDelete={async () => null} onEdit={async () => null} />);

        fireEvent.click(screen.getByRole("button", { name: "Edit" }));
        screen.getByRole("button", { name: "Cancel" }).focus();
        // Submitting locks the review while the editor is open.
        rerender(<DraftCommentCard body="Looks odd" editKey="k3" locked onDelete={async () => null} onEdit={async () => null} />);
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

        expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
        // eslint-disable-next-line testing-library/no-node-access -- where focus is, is what is asserted
        expect(document.activeElement).toBe(screen.getByText("Looks odd").parentElement);
    });

    it("gives focus to the comment's Edit button when a save succeeds while Save holds focus", async () => {
        let finish: (failure: string | null) => void = () => {};
        const onEdit = () =>
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
            new Promise<string | null>((resolve) => {
                finish = resolve;
            });

        render(<DraftCommentCard body="Looks odd" editKey="k2" locked={false} onDelete={async () => null} onEdit={onEdit} />);

        fireEvent.click(screen.getByRole("button", { name: "Edit" }));
        fireEvent.change(screen.getByRole("textbox"), { target: { value: "Looks odd, fix it" } });
        screen.getByRole("button", { name: "Save" }).focus();
        fireEvent.submit(screen.getByRole("button", { name: "Save" }));

        await act(async () => {
            finish(null);
        });

        // eslint-disable-next-line testing-library/no-node-access -- where focus is, is what is asserted
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Edit" }));
    });
});
