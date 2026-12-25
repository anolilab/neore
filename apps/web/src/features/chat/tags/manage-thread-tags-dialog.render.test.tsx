// @vitest-environment jsdom

/** Enter and Escape that belong to an input method neither save a tag's name nor drop what was typed. */
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray | string, ...values: unknown[]) =>
        typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { t };
        },
    };
});

const hooks = vi.hoisted(() => {
    return { updateTag: vi.fn(async () => {}) };
});

vi.mock("./use-thread-tags", () => {
    const idle = { isPending: false, mutateAsync: async () => {} };

    return {
        useThreadTagMutations: () => {
            return { createTag: idle, deleteTag: idle, reorderTags: idle, updateTag: { isPending: false, mutateAsync: hooks.updateTag } };
        },
        useThreadTags: () => [{ _id: "tag-1", color: "blue", name: "Work", order: 0 }],
    };
});

vi.mock("@/lib/toast", () => {
    return { showError: vi.fn() };
});

const { default: ManageThreadTagsDialog } = await import("./manage-thread-tags-dialog");

describe("the tag name field in the tag manager", () => {
    beforeEach(() => {
        hooks.updateTag.mockClear();
    });

    const open = async () => {
        const user = userEvent.setup();

        render(<ManageThreadTagsDialog onOpenChange={() => {}} open />);

        const input = screen.getByLabelText("Name of tag Work") as HTMLInputElement;

        await user.type(input, " 2");

        return { input, user };
    };

    /** A key an input method takes while it composes. */
    const composingKey = (input: HTMLInputElement, init: { isComposing?: true; key: string; keyCode?: number }) => {
        // repo-rule-disable-next-line fire-event-for-user-input -- user-event cannot send a key of a composition
        fireEvent.keyDown(input, init);
    };

    it("does not save the name on the Enter that picks an input method's word, in either browser's spelling", async () => {
        const { input, user } = await open();

        composingKey(input, { isComposing: true, key: "Enter" });
        composingKey(input, { key: "Enter", keyCode: 229 });
        expect(hooks.updateTag).not.toHaveBeenCalled();

        await user.type(input, "{Enter}");
        expect(hooks.updateTag).toHaveBeenCalledWith({ name: "Work 2", tagId: "tag-1" });
    });

    it("keeps what was typed when Escape ends a composition, and reverts it on a plain Escape", async () => {
        const { input, user } = await open();

        composingKey(input, { isComposing: true, key: "Escape" });
        expect(input.value).toBe("Work 2");

        await user.type(input, "{Escape}");
        expect(input.value).toBe("Work");
    });
});
