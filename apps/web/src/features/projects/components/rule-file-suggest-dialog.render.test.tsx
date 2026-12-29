/** A member's suggestion dialog: what a change, a new file and a removal send. */
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import RuleFileSuggestDialog from "./rule-file-suggest-dialog";

const calls = vi.hoisted(() => {
    return { create: vi.fn() };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("sonner", () => {
    return { toast: { error: vi.fn(), success: vi.fn() } };
});

vi.mock("@/features/auth/lib/utilities", () => {
    return { getLocalizedError: () => "failed" };
});

vi.mock("../hooks/use-rule-file-proposals", () => {
    return {
        useCreateRuleFileProposal: () => {
            return { isPending: false, mutateAsync: calls.create };
        },
    };
});

class ResizeObserverStub {
    disconnect() {
        return this;
    }

    observe() {
        return this;
    }

    unobserve() {
        return this;
    }
}

vi.stubGlobal("ResizeObserver", ResizeObserverStub);

const file = { content: "Use tabs.", id: "style", mode: "always" as const, title: "Style" };

describe("suggesting a rule-file change", () => {
    beforeEach(() => {
        calls.create.mockReset().mockResolvedValue("proposal-1");
    });

    it("sends the whole changed file and why", async () => {
        const user = userEvent.setup();

        render(<RuleFileSuggestDialog onClose={vi.fn()} projectId="p1" target={{ file, op: "replace" }} />);
        await user.clear(screen.getByLabelText("Instructions"));
        await user.type(screen.getByLabelText("Instructions"), "Use spaces.");
        await user.clear(screen.getByLabelText("Why this change?"));
        await user.type(screen.getByLabelText("Why this change?"), " readability ");
        await user.click(screen.getByRole("button", { name: "Send suggestion" }));

        expect(calls.create).toHaveBeenCalledWith({
            base: file,
            file: { ...file, content: "Use spaces." },
            fileId: "style",
            note: "readability",
            op: "replace",
            projectId: "p1",
        });
    });

    it("sends no file for a removal", async () => {
        const user = userEvent.setup();

        render(<RuleFileSuggestDialog onClose={vi.fn()} projectId="p1" target={{ file, op: "remove" }} />);

        expect(screen.queryByLabelText("Instructions")).toBeNull();

        await user.click(screen.getByRole("button", { name: "Send suggestion" }));

        expect(calls.create).toHaveBeenCalledWith({ base: file, fileId: "style", op: "remove", projectId: "p1" });
    });

    it("gives a new file an id of its own", async () => {
        const user = userEvent.setup();

        render(<RuleFileSuggestDialog onClose={vi.fn()} projectId="p1" target={{ op: "add" }} />);
        await user.clear(screen.getByLabelText("Name"));
        await user.type(screen.getByLabelText("Name"), "Tests");
        await user.click(screen.getByRole("button", { name: "Send suggestion" }));

        const [sent] = calls.create.mock.calls[0] as [{ file: { id: string }; fileId: string; op: string }];

        expect(sent.op).toBe("add");
        expect(sent.fileId).toBe(sent.file.id);
        expect(sent.fileId).not.toBe("");
    });

    it("closes nothing when its suggestion arrives after it was closed", async () => {
        const user = userEvent.setup();

        const sent: { resolve?: (id: string) => void } = {};
        const onClose = vi.fn();

        calls.create.mockReturnValue(
            new Promise<string>((resolve) => {
                sent.resolve = resolve;
            }),
        );
        const { unmount } = render(<RuleFileSuggestDialog onClose={onClose} projectId="p1" target={{ file, op: "remove" }} />);

        await user.click(screen.getByRole("button", { name: "Send suggestion" }));
        unmount();
        await act(async () => {
            sent.resolve?.("proposal-1");
        });

        expect(onClose).not.toHaveBeenCalled();
    });
});
