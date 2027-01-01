import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";

import GoalFormDialog from "./goal-form-dialog";

// Unit tests do not compile the Lingui macros.
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { locale: "en-US" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});
vi.mock("@neore/ui/components/responsive-dialog", () => {
    const Box = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;

    return {
        Dialog: Box,
        DialogContent: Box,
        DialogDescription: Box,
        DialogFooter: Box,
        DialogHeader: Box,
        DialogPanel: Box,
        DialogTitle: Box,
    };
});
vi.mock("sonner", () => {
    return { toast: { error: vi.fn() } };
});

const opened = { _id: "goal-1", description: null, revision: "r1", status: "active", successCriteria: "It is live", title: "Launch" };
const newer = { ...opened, revision: "r2", status: "completed", title: "Their title" };

const openWith = (goals: unknown[] | undefined, onSubmit: () => Promise<void> = async () => {}) => {
    const onClose = vi.fn();
    const form = (board: unknown[] | undefined) => (
        <GoalFormDialog editingGoal={opened as never} goals={board as never} onClose={onClose} onSubmit={onSubmit} open />
    );
    const { rerender } = render(form(goals));

    return { change: (board: unknown[] | undefined) => rerender(form(board)), onClose };
};
const field = (label: string) => screen.getByLabelText<HTMLInputElement>(label).value;

beforeEach(() => {
    vi.mocked(toast.error).mockClear();
});

describe("a goal changed elsewhere while its form is open", () => {
    it("shows the newer version and saves the person's changes on top of it", async () => {
        const user = userEvent.setup();
        const onSubmit = vi.fn(async () => {});
        const { change, onClose } = openWith([opened], onSubmit);

        await user.type(screen.getByLabelText("Description"), "Mine");
        expect(screen.getByRole("status").textContent).toBe("");

        change([newer]);
        expect(screen.getByRole("status").textContent).toContain("This goal was changed since you opened it");
        expect(screen.getByRole("status").textContent).toContain("Changed: Status and Title.");

        await user.click(screen.getByRole("button", { name: "Show the newer version" }));
        expect([field("Title"), field("Description")]).toStrictEqual(["Their title", ""]);

        await user.click(screen.getByRole("button", { name: "Put my changes back" }));
        await user.click(screen.getByRole("button", { name: "Save changes" }));

        await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
        expect(onSubmit).toHaveBeenCalledWith({ description: "Mine", status: "completed", successCriteria: "It is live", title: "Their title" }, "r2");
    });

    it.each([
        { error: { data: { code: "GOAL_CHANGED" } }, says: "Not saved: this goal was changed since you opened it." },
        { error: { code: "NOT_FOUND" }, says: "This goal was deleted since you opened it" },
    ])("keeps what was typed when the save is refused: $says", async ({ error, says }) => {
        const user = userEvent.setup();
        const onSubmit = vi.fn(async () => {
            throw Object.assign(new Error("English words"), error);
        });
        const { onClose } = openWith([opened], onSubmit);

        await user.type(screen.getByLabelText("Title"), " (mine)");
        await user.click(screen.getByRole("button", { name: "Save changes" }));

        await waitFor(() => expect(toast.error).toHaveBeenCalledExactlyOnceWith(says));
        expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ title: "Launch (mine)" }), "r1");
        expect(onClose).not.toHaveBeenCalled();
        expect(field("Title")).toBe("Launch (mine)");
    });

    it("says that the goal was deleted and keeps what was typed, but not while the goals are not known", async () => {
        const user = userEvent.setup();
        const { change } = openWith([opened]);

        await user.type(screen.getByLabelText("Title"), " (mine)");

        change(undefined);
        expect(screen.getByRole("status").textContent).toBe("");

        change([]);
        expect(screen.getByRole("status").textContent).toContain("This goal was deleted since you opened it");
        expect(field("Title")).toBe("Launch (mine)");
    });
});
