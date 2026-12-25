// @vitest-environment jsdom

import { render, renderHook, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => {
    return {
        archive: vi.fn(),
        restore: vi.fn(),
        setThreads: vi.fn(),
        snooze: vi.fn(),
        unsnooze: vi.fn(),
    };
});

const toast = vi.hoisted(() => {
    return { showError: vi.fn(), showInfo: vi.fn(), showSuccess: vi.fn(), showWarning: vi.fn() };
});

vi.mock("@lingui/core/macro", () => {
    return {
        plural: (count: number, forms: { one: string; other: string }) => (count === 1 ? forms.one : forms.other).replace("#", () => String(count)),
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@tanstack/react-query", () => {
    return {
        useMutation: (options: { run: (arguments_: unknown) => Promise<unknown> }) => {
            return { mutateAsync: options.run };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    const procedure = (run: (arguments_: unknown) => Promise<unknown>) => {
        return {
            mutationOptions: () => {
                return { run };
            },
        };
    };

    return {
        useCRPC: () => {
            return {
                chat: {
                    collections: {
                        functions: {
                            archiveCollectionThreads: procedure((arguments_) => calls.archive(arguments_)),
                            createThreadCollection: procedure(async () => {
                                return { collectionId: "new" };
                            }),
                            deleteThreadCollection: procedure(async () => {
                                return { released: 0 };
                            }),
                            restoreCollectionThreads: procedure((arguments_) => calls.restore(arguments_)),
                            setThreadsCollection: procedure((arguments_) => calls.setThreads(arguments_)),
                            snoozeCollectionThreads: procedure((arguments_) => calls.snooze(arguments_)),
                            unsnoozeCollectionThreads: procedure((arguments_) => calls.unsnooze(arguments_)),
                            updateThreadCollection: procedure(async () => null),
                        },
                    },
                },
            };
        },
    };
});

vi.mock("@/features/chat/tags/use-thread-tags", () => {
    return { useRefreshThreadList: () => async () => {} };
});

vi.mock("@/lib/toast", () => toast);

const { RESTORE_ALL_WINDOW_MS, useCollectionActions } = await import("./use-collection-actions");

const actions = () => renderHook(() => useCollectionActions()).result.current;

const titles = new Map([
    ["a", "Alpha"],
    ["b", "Beta"],
]);

describe("archive all", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it("is one call, and offers Restore all for ten seconds, restoring exactly the batch it archived", async () => {
        calls.archive.mockResolvedValue({ archived: ["a", "c"], batchAt: 1234, skipped: [{ code: "running", threadId: "b" }] });
        calls.restore.mockResolvedValue({ restored: ["a", "c"] });

        await actions().archiveAll("c1", titles);

        expect(calls.archive).toHaveBeenCalledOnce();
        expect(calls.archive).toHaveBeenCalledWith({ collectionId: "c1" });
        expect(toast.showSuccess).toHaveBeenCalledOnce();

        const [message, options] = toast.showSuccess.mock.calls[0] as [ReactNode, { action: { label: string; onClick: () => void }; duration: number }];

        expect(options.duration).toBe(RESTORE_ALL_WINDOW_MS);
        expect(RESTORE_ALL_WINDOW_MS).toBe(10_000);
        expect(options.action.label).toBe("Restore all");

        render(<>{message}</>);

        expect(screen.getByText("Archived 2, skipped 1")).toBeTruthy();
        expect(screen.getByText("Beta: still running")).toBeTruthy();

        options.action.onClick();
        await vi.waitFor(() => expect(calls.restore).toHaveBeenCalledOnce());

        expect(calls.restore).toHaveBeenCalledWith({ batchAt: 1234, collectionId: "c1" });
    });

    it("offers no Restore all when it archived nothing, and says why each chat stayed", async () => {
        calls.archive.mockResolvedValue({
            archived: [],
            batchAt: 9,
            skipped: [
                { code: "waiting", threadId: "a" },
                { code: "guest_link", threadId: "b" },
            ],
        });

        await actions().archiveAll("c1", titles);

        expect(toast.showSuccess).not.toHaveBeenCalled();
        expect(toast.showWarning).toHaveBeenCalledOnce();

        render(<>{toast.showWarning.mock.calls[0]?.[0] as ReactNode}</>);

        expect(screen.getByText("Alpha: waiting for you")).toBeTruthy();
        expect(screen.getByText("Beta: shared by guest link")).toBeTruthy();
    });

    it("does not count a chat that was already archived or trashed as one it skipped", async () => {
        calls.archive.mockResolvedValue({
            archived: ["a"],
            batchAt: 7,
            skipped: [
                { code: "already_archived", threadId: "b" },
                { code: "gone", threadId: "c" },
                { code: "locked", threadId: "d" },
            ],
        });

        await actions().archiveAll("c1", new Map([["d", "Delta"]]));

        render(<>{toast.showSuccess.mock.calls[0]?.[0] as ReactNode}</>);

        expect(screen.getByText("Archived 1, skipped 1")).toBeTruthy();
        expect(screen.getByText("Delta: locked")).toBeTruthy();
    });

    it("lets a failed call reach the caller, which says nothing was archived and keeps its dialog", async () => {
        calls.archive.mockRejectedValue(new Error("write conflict"));

        await expect(actions().archiveAll("c1", titles)).rejects.toThrow("write conflict");

        expect(toast.showSuccess).not.toHaveBeenCalled();
    });
});

describe("snooze all", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it("is one call for the whole collection, with one choice stamp", async () => {
        calls.snooze.mockResolvedValue({ snoozed: ["a", "b"], withoutPullRequest: 0 });

        await actions().snoozeAll("c1", 5_000_000);

        expect(calls.snooze).toHaveBeenCalledOnce();
        expect(calls.snooze).toHaveBeenCalledWith({ chosenAt: expect.any(Number), collectionId: "c1", until: 5_000_000 });
        expect(toast.showSuccess).toHaveBeenCalledOnce();
    });

    it("says so when nothing could be snoozed", async () => {
        calls.snooze.mockResolvedValue({ snoozed: [], withoutPullRequest: 0 });

        await actions().snoozeAll("c1", 5_000_000);

        expect(toast.showInfo).toHaveBeenCalledOnce();
        expect(toast.showSuccess).not.toHaveBeenCalled();
    });

    it("tells how many chats had no open pull request to wait for", async () => {
        calls.snooze.mockResolvedValue({ snoozed: ["a"], withoutPullRequest: 2 });

        await actions().snoozeAll("c1", "pullRequestChange");

        expect(calls.snooze).toHaveBeenCalledWith({ chosenAt: expect.any(Number), collectionId: "c1", until: "pullRequestChange" });
        expect(toast.showSuccess).toHaveBeenCalledWith(
            "Snoozed until their pull requests change. 2 chats have no open pull request and were left as they are.",
        );
    });
});

describe("unsnooze all", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it("is one call for the whole collection, and says when nothing was snoozed", async () => {
        calls.unsnooze.mockResolvedValueOnce({ unsnoozed: ["a"] }).mockResolvedValueOnce({ unsnoozed: [] });

        await actions().unsnoozeAll("c1");

        expect(calls.unsnooze).toHaveBeenCalledExactlyOnceWith({ chosenAt: expect.any(Number), collectionId: "c1" });
        expect(toast.showSuccess).toHaveBeenCalledOnce();

        await actions().unsnoozeAll("c1");

        expect(toast.showInfo).toHaveBeenCalledOnce();
    });
});

describe("filing chats", () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it("files a whole selection in one call and stays quiet when every chat went", async () => {
        calls.setThreads.mockResolvedValue({ applied: ["a", "b"], refused: [] });

        await actions().fileThreads(["a", "b"], "c1");

        expect(calls.setThreads).toHaveBeenCalledOnce();
        expect(calls.setThreads).toHaveBeenCalledWith({ collectionId: "c1", threadIds: ["a", "b"] });
        expect(toast.showError).not.toHaveBeenCalled();
        expect(toast.showWarning).not.toHaveBeenCalled();
    });

    it("words a refusal: an error when none went, a warning when some did", async () => {
        calls.setThreads.mockResolvedValueOnce({ applied: [], refused: [{ code: "not_root", threadId: "a" }] });
        calls.setThreads.mockResolvedValueOnce({ applied: ["a"], refused: [{ code: "cap", threadId: "b" }] });

        await actions().fileThreads(["a"], "c1");
        await actions().fileThreads(["a", "b"], "c1");

        expect(toast.showError).toHaveBeenCalledWith("Only a chat of its own can be filed, not a branch or a side chat.");
        expect(toast.showWarning).toHaveBeenCalledWith("1 filed, 1 not: A collection holds at most 25 chats.");
    });

    it("lets a failed call reach the caller, which reports it", async () => {
        calls.setThreads.mockRejectedValue(new Error("offline"));

        await expect(actions().fileThreads(["a"], null)).rejects.toThrow("offline");
    });
});
