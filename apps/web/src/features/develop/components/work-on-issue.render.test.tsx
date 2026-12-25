/** The chat already on an issue comes first; a new one gets the request in its message box, and a refusal says why. */

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import WorkOnIssue from "./work-on-issue";

const { chats, devices, info, navigate, prefill, start } = vi.hoisted(() => {
    return {
        chats: { current: {} as { data?: unknown[]; isError?: boolean; isPending?: boolean; isSuccess?: boolean } },
        devices: { current: [] as unknown[] },
        info: vi.fn(),
        navigate: vi.fn(),
        prefill: vi.fn(),
        start: vi.fn(),
    };
});

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
const { session } = vi.hoisted(() => {
    return { session: { current: true } };
});

vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { i18n: { _: (descriptor: { id: string }) => descriptor.id }, t: text };
        },
    };
});

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray, ...values: unknown[]) => {
            return { id: String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@tanstack/react-router", () => {
    return {
        Link: ({ children, params }: { children: unknown; params: { threadId: string } }) => <a href={`/chat/${params.threadId}`}>{children as never}</a>,
        useNavigate: () => navigate,
    };
});

vi.mock("sonner", () => {
    return { toast: { info } };
});

vi.mock("@/features/chat/thread/composer-prefill", () => {
    return { prefillComposer: prefill };
});

vi.mock("../lib/session-live", () => {
    return { isSessionUnder: () => session.current };
});

vi.mock("../lib/use-develop", () => {
    return { useDevelopGrant: () => 3, useDevelopUser: () => "user-a" };
});

vi.mock("../lib/use-guide", () => {
    return {
        useGuideDevices: () => {
            return { data: devices.current };
        },
        useNow: () => 1000,
    };
});

vi.mock("../lib/use-issue-work", () => {
    return {
        useIssueChats: () => chats.current,
        useStartWorkOnIssue: () => {
            return { isPending: false, mutateAsync: start };
        },
    };
});

const NO_WORKTREE = /cannot give the agent a copy/u;
const NONE = "No chat has worked on this issue yet.";
const CHAT = { archived: false, createdAt: 2, createdBy: "agent", current: true, threadId: "t2", title: "Fix the button" };

const listed = (data: unknown[]) => {
    chats.current = { data, isError: false, isPending: false, isSuccess: true };
};

const section = (canStart = true) => (
    <WorkOnIssue
        address={{ number: 12, repository: "octo/hello" }}
        canStart={canStart}
        hostLabel="Host"
        requestNoun="merge request"
        url="https://host.example/octo/hello/issues/12"
    />
);

const renderSection = (canStart = true) => render(section(canStart));

describe("WorkOnIssue", () => {
    beforeEach(() => {
        session.current = true;
        listed([]);
        devices.current = [];
        info.mockReset();
        navigate.mockReset();
        prefill.mockReset();
        start.mockReset();
    });

    it("opens a new chat with the request in its message box, unsent", async () => {
        start.mockResolvedValue({ created: true, status: "ok", threadId: "t1" });
        renderSection();

        expect(screen.getByText(NONE)).toBeTruthy();

        fireEvent.click(screen.getByRole("button", { name: "Work on this issue" }));

        await waitFor(() => expect(navigate).toHaveBeenCalledWith({ params: { threadId: "t1" }, to: "/chat/$threadId" }));
        expect(start).toHaveBeenCalledWith(expect.objectContaining({ another: false, confirmedBy: "user-a" }));
        expect(prefill).toHaveBeenCalledWith("t1", expect.stringContaining("Work on issue octo/hello#12"));
        expect(prefill.mock.calls[0]?.[1]).toContain("open a merge request");
    });

    it("opens nothing for an account that signed in while the start ran", async () => {
        start.mockImplementation(async () => {
            session.current = false;

            return { created: true, status: "ok", threadId: "t1" };
        });
        renderSection();
        fireEvent.click(screen.getByRole("button", { name: "Work on this issue" }));

        await waitFor(() => expect(session.current).toBe(false));
        await start.mock.results[0]?.value;
        expect(prefill).not.toHaveBeenCalled();
        expect(navigate).not.toHaveBeenCalled();
    });

    it("offers the chat already on the issue first, and another one as the second choice", async () => {
        listed([CHAT, { ...CHAT, archived: true, createdBy: "owner", current: false, threadId: "t1", title: undefined }]);
        start.mockResolvedValue({ created: true, status: "ok", threadId: "t3" });
        renderSection();

        expect(screen.getByRole("link", { name: "Open the chat" }).getAttribute("href")).toBe("/chat/t2");
        expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual(["Fix the buttonLinked by the agent", "Untitled chatArchived"]);

        fireEvent.click(screen.getByRole("button", { name: "Start another chat" }));

        await waitFor(() => expect(start).toHaveBeenCalledWith(expect.objectContaining({ another: true })));
    });

    it("offers a start, not another one, when a chat only names the issue", async () => {
        listed([{ ...CHAT, current: false }]);
        start.mockResolvedValue({ created: true, status: "ok", threadId: "t3" });
        renderSection();

        expect(screen.queryByRole("link", { name: "Open the chat" })).toBeNull();

        fireEvent.click(screen.getByRole("button", { name: "Work on this issue" }));

        await waitFor(() => expect(start).toHaveBeenCalledWith(expect.objectContaining({ another: false })));
    });

    describe("with an agent on a computer that offers the repository", () => {
        const offer = { agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "~/code/hello" };

        /** Chooses the computer and opens the dialog that asks before anything starts. */
        const askToStart = async () => {
            fireEvent.click(screen.getByRole("radio", { name: "Claude Code on Laptop, in ~/code/hello" }));
            fireEvent.click(screen.getByRole("button", { name: "Work on this issue" }));

            return await screen.findByRole("alertdialog", { name: "Start Claude Code on Laptop?" });
        };

        beforeEach(() => {
            devices.current = [
                { _id: "d1", acpOffers: [offer, { ...offer, folderId: "f2", folderLabel: "~/code/other" }], lastSeenAt: 1000, name: "Laptop" },
                { _id: "d2", acpOffers: [offer], lastSeenAt: undefined, name: "Office" },
            ];
        });

        it("says what will happen before it starts, and starts it in a worktree of its own", async () => {
            start.mockResolvedValue({ created: true, status: "ok", threadId: "t1" });
            renderSection();

            // The other folder is another repository's, and the other computer is not online.
            expect(screen.getAllByRole("radio")).toHaveLength(2);

            const dialog = await askToStart();

            expect(start).not.toHaveBeenCalled();
            expect(dialog.textContent).toContain("It starts now, from the folder ~/code/hello.");
            expect(dialog.textContent).toContain("push a branch and open a merge request");
            expect(dialog.textContent).toContain("Other people wrote them");
            expect(dialog.textContent).toContain("waits on Laptop");
            expect(dialog.textContent).toContain("checkout of octo/hello");

            fireEvent.click(within(dialog).getByRole("button", { name: "Start the agent" }));

            await waitFor(() => expect(navigate).toHaveBeenCalled());
            expect(start).toHaveBeenCalledWith(expect.objectContaining({ runner: { agentKey: "claude", deviceId: "d1", folderId: "f1", worktree: true } }));
            // It was sent the request with the issue: nothing waits in the message box.
            expect(prefill).not.toHaveBeenCalled();
        });

        it("works in the folder itself only when the person says so, and says why a computer did not start", async () => {
            start.mockResolvedValue({ reason: "no_worktree", status: "unavailable" });
            renderSection();

            const dialog = await askToStart();

            fireEvent.click(within(dialog).getByRole("checkbox"));
            fireEvent.click(within(dialog).getByRole("button", { name: "Start the agent" }));

            await waitFor(() => expect(start).toHaveBeenCalledWith(expect.objectContaining({ runner: expect.objectContaining({ worktree: false }) })));
            expect(await screen.findByText(NO_WORKTREE)).toBeTruthy();
        });

        it("starts nothing when the dialog is closed", async () => {
            renderSection();

            fireEvent.click(within(await askToStart()).getByRole("button", { name: "Cancel" }));

            await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
            expect(start).not.toHaveBeenCalled();
        });

        it("does not ask for a second agent when a chat for the issue appeared under the open dialog", async () => {
            start.mockResolvedValue({ created: false, status: "ok", threadId: "t2" });

            const { rerender } = renderSection();
            const dialog = await askToStart();

            listed([CHAT]);
            rerender(section());
            fireEvent.click(within(dialog).getByRole("button", { name: "Start the agent" }));

            await waitFor(() => expect(start).toHaveBeenCalledWith(expect.objectContaining({ another: false })));
        });

        it("tells that a chat was open already, and that no agent was started", async () => {
            start.mockResolvedValue({ created: false, status: "ok", threadId: "t2" });
            renderSection();

            fireEvent.click(within(await askToStart()).getByRole("button", { name: "Start the agent" }));

            await waitFor(() => expect(info).toHaveBeenCalledWith(expect.stringContaining("no agent was started")));
        });
    });

    it("says when a chat that was there already was opened, and leaves its message box alone", async () => {
        start.mockResolvedValue({ created: false, status: "ok", threadId: "t2" });
        renderSection();

        fireEvent.click(screen.getByRole("button", { name: "Work on this issue" }));

        await waitFor(() => expect(navigate).toHaveBeenCalled());
        expect(prefill).not.toHaveBeenCalled();
        expect(info).toHaveBeenCalledWith("A chat for this issue was open already, so that one was opened.");
    });

    it.each([
        ["the host's refusal", "not_connected", "Host is not connected."],
        ["an issue closed meanwhile", "closed", "This issue was closed meanwhile"],
        ["a call that failed", undefined, "Could not open a chat for this issue. Try again."],
    ])("says why no chat was opened: %s", async (_name, status, text) => {
        if (status === undefined) {
            start.mockRejectedValue(new Error("offline"));
        } else {
            start.mockResolvedValue({ status });
        }

        renderSection();

        fireEvent.click(screen.getByRole("button", { name: "Work on this issue" }));

        await waitFor(() => expect(screen.getByRole("status").textContent).toContain(text));
        expect(navigate).not.toHaveBeenCalled();
    });

    it("does not call a list that is loading or failed empty, and keeps a closed issue's chats without a start", () => {
        chats.current = { isPending: true };

        const view = renderSection();

        expect(screen.getByRole("button", { name: "Work on this issue" }).getAttribute("aria-disabled")).toBe("true");
        expect(screen.queryByText(NONE)).toBeNull();
        view.unmount();

        chats.current = { isError: true };
        renderSection().unmount();
        expect(screen.queryByText(NONE)).toBeNull();

        listed([CHAT]);
        renderSection(false);

        expect(screen.getByRole("link", { name: "Fix the button" })).toBeTruthy();
        expect(screen.queryByRole("button")).toBeNull();
    });
});
