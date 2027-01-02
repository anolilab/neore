/** Changing one's own comment: what is offered, what is sent, and what a comment that changed meanwhile leaves on screen. */
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { KeptTexts } from "../lib/kept-text";
import CommentItem from "./comment-item";

const { edit } = vi.hoisted(() => {
    return { edit: vi.fn() };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { locale: "en" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("../lib/use-conversation", () => {
    return {
        useCommentActions: () => {
            return { edit: { mutateAsync: edit } };
        },
    };
});

const CAPABILITIES = { groups: { review: { editComments: { degradation: "none" as const, supported: true as const } } } };
const EDIT = /Edit your comment/u;
const OWN = { authorLogin: "ada", body: "First words", canEdit: true, createdAt: 1, id: "issue-1" };

const show = (comment: object = {}, capabilities: object = CAPABILITIES) =>
    render(<CommentItem address={{ number: 7, repository: "octo/hello" }} capabilities={capabilities} comment={{ ...OWN, ...comment }} hostLabel="Host" />);

afterEach(() => {
    edit.mockReset();
});

describe("CommentItem", () => {
    it.each([
        ["someone else's comment", { canEdit: undefined }, CAPABILITIES],
        ["a comment that was cut short", { bodyTruncated: true }, CAPABILITIES],
        ["a host that cannot change one", {}, {}],
    ])("offers no edit for %s", (_what, comment, capabilities) => {
        show(comment, capabilities);

        expect(screen.queryByRole("button", { name: EDIT })).toBeNull();
    });

    it("sends the new text with the one it started from, even when a refresh changed the comment under the open box", async () => {
        const user = userEvent.setup();

        edit.mockResolvedValue({ status: "ok" });

        const { rerender } = show();

        await user.click(screen.getByRole("button", { name: EDIT }));
        rerender(
            <CommentItem
                address={{ number: 7, repository: "octo/hello" }}
                capabilities={CAPABILITIES}
                comment={{ ...OWN, body: "Changed elsewhere" }}
                hostLabel="Host"
            />,
        );
        await user.clear(screen.getByRole("textbox"));
        await user.type(screen.getByRole("textbox"), "Better words");
        await user.click(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => expect(screen.queryByRole("textbox")).toBeNull());
        expect(edit).toHaveBeenCalledWith({ body: "Better words", commentId: "issue-1", original: "First words" });
        // eslint-disable-next-line testing-library/no-node-access -- no Testing Library query exposes the focused element, so the focus is read from the document
        expect(document.activeElement).toBe(screen.getByRole("button", { name: EDIT }));
    });

    it("keeps the typed text when the comment changed on the host", async () => {
        const user = userEvent.setup();

        edit.mockResolvedValue({ status: "changed" });
        show();
        await user.click(screen.getByRole("button", { name: EDIT }));
        await user.clear(screen.getByRole("textbox"));
        await user.type(screen.getByRole("textbox"), "Better words");
        await user.click(screen.getByRole("button", { name: "Save" }));

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain("changed on Host since you opened it");
        expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("Better words");
    });

    it("still holds the typed text after the tab it was in was left and opened again", async () => {
        const user = userEvent.setup();

        const texts = new Map();
        const box = (
            <KeptTexts value={texts}>
                <CommentItem address={{ number: 7, repository: "octo/hello" }} capabilities={CAPABILITIES} comment={OWN} hostLabel="Host" />
            </KeptTexts>
        );
        const { unmount } = render(box);

        await user.click(screen.getByRole("button", { name: EDIT }));
        await user.clear(screen.getByRole("textbox"));
        await user.type(screen.getByRole("textbox"), "Half a thought");
        unmount();
        render(box);

        expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("Half a thought");
        await user.click(screen.getByRole("button", { name: "Cancel" }));
        expect(texts.size).toBe(0);
    });
});
