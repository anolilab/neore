// @vitest-environment jsdom

import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ThreadGroup } from "@/features/chat/thread-list/types";

const actions = vi.hoisted(() => {
    return {
        archiveAll: vi.fn(async () => {}),
        createCollection: vi.fn(async () => "new-id"),
        deleteCollection: vi.fn(async () => {}),
        fileThreads: vi.fn(async () => {
            return { applied: [], refused: [] };
        }),
        snoozeAll: vi.fn(async () => {}),
        updateCollection: vi.fn(async () => {}),
    };
});

vi.mock("@lingui/core/macro", () => {
    return { plural: (count: number, forms: { one: string; other: string }) => (count === 1 ? forms.one : forms.other).split("#").join(String(count)) };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const toast = vi.hoisted(() => {
    return { showError: vi.fn() };
});

vi.mock("@/lib/toast", () => toast);

vi.mock("./use-collection-actions", () => {
    return { useCollectionActions: () => actions };
});

vi.mock("@/features/chat/thread-list/snooze-time-dialog", () => {
    return {
        default: ({ onChoose }: { onChoose: (until: number) => void }) => (
            <button onClick={() => onChoose(4242)} type="button">
                pick a time
            </button>
        ),
    };
});

vi.mock("@/features/chat/tags/thread-tag-color-picker", () => {
    return { default: () => null };
});

const { useCollectionDialogStore } = await import("./collection-dialog-store");

type CollectionDialog = NonNullable<ReturnType<typeof useCollectionDialogStore.getState>["dialog"]>;
const { default: CollectionDialogs } = await import("./collection-dialogs");

// The form is loaded on first use: loaded here, so no test waits for it.
await import("./collection-form-dialog");

const ARCHIVE_QUESTION = /Archive 2 chats of Release\? Chats that are running, waiting for you, locked or shared by guest link are skipped\./u;

const node = (threadId: string, title: string) => {
    return { branchPoint: 0, branchType: "branch", children: [], createdAt: 1, depth: 0, status: "active", threadId, title };
};

const groups = [
    {
        collection: { archivedCount: 0, color: "blue", icon: "rocket", id: "c1" },
        groupType: "threadCollection",
        threads: [node("a", "Alpha"), node("b", "Beta")],
        title: "Release",
    },
] as unknown as ThreadGroup[];

const openDialog = (dialog: CollectionDialog) => {
    act(() => useCollectionDialogStore.getState().open(dialog));
};

describe("collection dialogs", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        useCollectionDialogStore.getState().close();
    });

    afterEach(() => {
        useCollectionDialogStore.getState().close();
    });

    it("shows nothing until one is asked for", () => {
        render(<CollectionDialogs groups={groups} />);

        expect(screen.queryByRole("alertdialog")).toBeNull();
        expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("always asks before archiving all, saying how many and which are skipped, and archives only on confirm", async () => {
        const user = userEvent.setup();

        render(<CollectionDialogs groups={groups} />);
        openDialog({ collectionId: "c1", kind: "archive" });

        expect(await screen.findByText(ARCHIVE_QUESTION)).toBeTruthy();
        expect(actions.archiveAll).not.toHaveBeenCalled();

        await user.click(screen.getByRole("button", { name: "Archive all" }));

        expect(actions.archiveAll).toHaveBeenCalledOnce();
        expect(actions.archiveAll).toHaveBeenCalledWith(
            "c1",
            new Map([
                ["a", "Alpha"],
                ["b", "Beta"],
            ]),
        );
    });

    it("keeps the archive dialog open and says why when the call fails, so it can be asked again", async () => {
        const user = userEvent.setup();

        actions.archiveAll.mockRejectedValueOnce(new Error("write conflict"));
        vi.spyOn(console, "error").mockImplementation(() => {});
        render(<CollectionDialogs groups={groups} />);
        openDialog({ collectionId: "c1", kind: "archive" });
        await user.click(await screen.findByRole("button", { name: "Archive all" }));

        await vi.waitFor(() => expect(toast.showError).toHaveBeenCalledOnce());

        expect(useCollectionDialogStore.getState().dialog).not.toBeNull();
    });

    it("does not archive on cancel", async () => {
        const user = userEvent.setup();

        render(<CollectionDialogs groups={groups} />);
        openDialog({ collectionId: "c1", kind: "archive" });
        await user.click(await screen.findByRole("button", { name: "Cancel" }));

        expect(actions.archiveAll).not.toHaveBeenCalled();
    });

    it("snoozes the whole collection once with the chosen time", async () => {
        const user = userEvent.setup();

        render(<CollectionDialogs groups={groups} />);
        openDialog({ collectionId: "c1", kind: "snooze" });
        await user.click(await screen.findByRole("button", { name: "pick a time" }));

        expect(actions.snoozeAll).toHaveBeenCalledOnce();
        expect(actions.snoozeAll).toHaveBeenCalledWith("c1", 4242);
    });

    it("creates a collection and files the chats it was opened for, in that order", async () => {
        const user = userEvent.setup();

        render(<CollectionDialogs groups={groups} />);
        openDialog({ addThreadIds: ["x", "y"], kind: "create" });
        await user.type(await screen.findByLabelText("Name"), "  Launch  ");
        await user.click(screen.getByRole("button", { name: "Save" }));

        expect(actions.createCollection).toHaveBeenCalledWith("Launch", "blue", undefined);
        expect(actions.fileThreads).toHaveBeenCalledWith(["x", "y"], "new-id");
        expect(actions.createCollection.mock.invocationCallOrder[0]).toBeLessThan(actions.fileThreads.mock.invocationCallOrder[0]!);
    });

    it("files into the collection it already made when filing failed the first time, instead of making a second", async () => {
        const user = userEvent.setup();

        actions.fileThreads.mockRejectedValueOnce(new Error("offline"));
        vi.spyOn(console, "error").mockImplementation(() => {});
        render(<CollectionDialogs groups={groups} />);
        openDialog({ addThreadIds: ["x"], kind: "create" });
        await user.type(await screen.findByLabelText("Name"), "Launch");
        await user.click(screen.getByRole("button", { name: "Save" }));
        await vi.waitFor(() => expect(toast.showError).toHaveBeenCalledOnce());
        await user.click(screen.getByRole("button", { name: "Save" }));

        await vi.waitFor(() => expect(actions.fileThreads).toHaveBeenCalledTimes(2));

        expect(actions.createCollection).toHaveBeenCalledOnce();
        expect(actions.fileThreads).toHaveBeenLastCalledWith(["x"], "new-id");
    });

    it("renames and keeps the icon, and says the chats stay when it deletes", async () => {
        const user = userEvent.setup();

        render(<CollectionDialogs groups={groups} />);
        openDialog({ collectionId: "c1", kind: "edit" });
        const input = await screen.findByLabelText("Name");

        await user.clear(input);
        await user.type(input, "Ship");
        await user.click(screen.getByRole("button", { name: "Save" }));

        expect(actions.updateCollection).toHaveBeenCalledWith("c1", { icon: "rocket", name: "Ship" });

        openDialog({ collectionId: "c1", kind: "delete" });

        expect(await screen.findByText('The collection "Release" will be removed. Its chats are not deleted.')).toBeTruthy();
    });

    it("takes the icon off", async () => {
        const user = userEvent.setup();

        render(<CollectionDialogs groups={groups} />);
        openDialog({ collectionId: "c1", kind: "edit" });
        await user.click(await screen.findByRole("button", { name: "Remove icon" }));
        await user.click(screen.getByRole("button", { name: "Save" }));

        expect(actions.updateCollection).toHaveBeenCalledWith("c1", { icon: null, name: "Release" });
    });

    it("closes with a collection that is gone", async () => {
        const { rerender } = render(<CollectionDialogs groups={groups} />);

        openDialog({ collectionId: "c1", kind: "archive" });
        await screen.findByRole("alertdialog");
        rerender(<CollectionDialogs groups={[]} />);

        expect(useCollectionDialogStore.getState().dialog).toBeNull();
    });
});
