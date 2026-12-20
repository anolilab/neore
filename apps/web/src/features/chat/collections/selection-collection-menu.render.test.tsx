// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => {
    return {
        fileThreads: vi.fn(async () => {
            return { applied: [], refused: [] };
        }),
        open: vi.fn(),
        showError: vi.fn(),
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("./use-collection-actions", () => {
    return {
        useCollectionActions: () => {
            return { fileThreads: harness.fileThreads };
        },
    };
});

vi.mock("./use-thread-collections", () => {
    return {
        useThreadCollections: () => [
            { _id: "c1", color: "blue", createdAt: 1, name: "Release", updatedAt: 1 },
            { _id: "c2", color: "red", createdAt: 2, name: "Launch", updatedAt: 2 },
        ],
    };
});

vi.mock("./collection-dialog-store", () => {
    return { useCollectionDialogStore: (select: (state: { open: typeof harness.open }) => unknown) => select({ open: harness.open }) };
});

// Base UI positions its popup with a ResizeObserver this environment cannot construct: the menu is plain elements here.
vi.mock("@neore/ui/components/responsive-dropdown-menu", () => {
    return {
        DropdownMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
        DropdownMenuContent: ({ children }: { children: ReactNode }) => <div role="menu">{children}</div>,
        DropdownMenuItem: ({ children, onClick }: { children: ReactNode; onClick: () => void }) => (
            <button onClick={onClick} role="menuitem" type="button">
                {children}
            </button>
        ),
        DropdownMenuTrigger: ({ render: trigger }: { render: ReactNode }) => trigger,
    };
});

vi.mock("@/lib/toast", () => {
    return { showError: harness.showError };
});

const { default: SelectionCollectionMenu } = await import("./selection-collection-menu");

const ids = (count: number) => Array.from({ length: count }, (_, index) => `t${index}`);

describe("the selection bar's Add to collection", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it("files the whole selection in one call and then leaves selection mode", async () => {
        const user = userEvent.setup();
        const onFiled = vi.fn();

        render(<SelectionCollectionMenu disabled={false} onFiled={onFiled} selectedThreadIds={ids(3)} />);
        await user.click(screen.getByRole("menuitem", { name: "Launch" }));

        expect(harness.fileThreads).toHaveBeenCalledOnce();
        expect(harness.fileThreads).toHaveBeenCalledWith(["t0", "t1", "t2"], "c2");
        await vi.waitFor(() => expect(onFiled).toHaveBeenCalledOnce());
    });

    it("opens the new-collection dialog with the selection", async () => {
        const user = userEvent.setup();

        render(<SelectionCollectionMenu disabled={false} onFiled={() => {}} selectedThreadIds={ids(2)} />);
        await user.click(screen.getByRole("menuitem", { name: "New collection…" }));

        expect(harness.open).toHaveBeenCalledWith({ addThreadIds: ["t0", "t1"], kind: "create" });
    });

    it("tells a selection past 25 chats so, and sends nothing (the collection would refuse it)", async () => {
        const user = userEvent.setup();

        render(<SelectionCollectionMenu disabled={false} onFiled={() => {}} selectedThreadIds={ids(26)} />);
        await user.click(screen.getByRole("menuitem", { name: "Release" }));

        expect(harness.fileThreads).not.toHaveBeenCalled();
        expect(harness.showError).toHaveBeenCalledWith("A collection holds at most 25 chats.");
    });

    it("is off while nothing is selected", () => {
        render(<SelectionCollectionMenu disabled onFiled={() => {}} selectedThreadIds={[]} />);

        expect((screen.getByRole("button", { name: "Add to collection" }) as HTMLButtonElement).disabled).toBe(true);
    });
});
