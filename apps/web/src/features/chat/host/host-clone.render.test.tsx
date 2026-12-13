/**
 * "Clone a repository" on a coding agent's thread: one address in, the folder it was cloned into or the reason it was not out. The
 * hook is mocked, so each state of a clone is shown as the hook reports it.
 */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import HostClone from "./host-clone";
import type { HostCloneState } from "./use-host-clone";

const prefill = vi.hoisted(() => vi.fn());

const hook = vi.hoisted(() => {
    return {
        cancel: vi.fn(),
        cancelFailed: false,
        cancelling: false,
        reset: vi.fn(),
        start: vi.fn(),
        state: { kind: "idle" } as HostCloneState,
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@/features/chat/thread/composer-prefill", () => {
    return { prefillComposer: prefill };
});

vi.mock("./use-host-clone", () => {
    return { default: () => hook };
});

const USE_HTTPS = /Use an https address/;
const SUPPORTED_HOSTS = /bitbucket\.org, codeberg\.org, github\.com, gitlab\.com/;

const open = async () => {
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Clone a repository" }));

    return user;
};

beforeEach(() => {
    hook.reset.mockClear();
    hook.start.mockClear();
    hook.cancel.mockClear();
    hook.cancelFailed = false;
    hook.cancelling = false;
    prefill.mockClear();
    hook.state = { kind: "idle" };
    // The popover is a drawer below the mobile breakpoint; these tests use the desktop one.
    vi.stubGlobal("matchMedia", (query: string) => {
        return { addEventListener: vi.fn(), addListener: vi.fn(), matches: false, media: query, removeEventListener: vi.fn(), removeListener: vi.fn() };
    });
    // The popover positions itself with floating-ui, which observes its anchor; jsdom has no ResizeObserver.
    vi.stubGlobal(
        "ResizeObserver",
        class {
            disconnect = vi.fn();

            observe = vi.fn();

            unobserve = vi.fn();
        },
    );
});

describe("clone a repository", () => {
    it("sends the thread and the typed address on Clone, and on Enter", async () => {
        render(<HostClone ended={false} folderLabel="neore" sessionId="session-1" threadId="thread-1" />);

        const user = await open();

        await user.type(screen.getByLabelText("Repository address"), "https://github.com/anolilab/neore.git");
        await user.click(screen.getByRole("button", { name: "Clone" }));

        expect(hook.start).toHaveBeenCalledWith("https://github.com/anolilab/neore.git");

        hook.start.mockClear();
        await user.type(screen.getByLabelText("Repository address"), "{Enter}");

        expect(hook.start).toHaveBeenCalledTimes(1);
    });

    it("keeps Clone off for an unsupported address and says which hosts work", async () => {
        render(<HostClone ended={false} folderLabel="neore" sessionId="session-1" threadId="thread-1" />);

        const user = await open();
        const input = screen.getByLabelText("Repository address");

        expect((screen.getByRole("button", { name: "Clone" }) as HTMLButtonElement).disabled).toBe(true);
        expect(screen.queryByText(USE_HTTPS)).toBeNull();

        // eslint-disable-next-line unicorn/prefer-https -- a clear-text address is what must be refused
        await user.type(input, "http://example.com/a/b");

        expect((screen.getByRole("button", { name: "Clone" }) as HTMLButtonElement).disabled).toBe(true);
        expect(screen.getByText(SUPPORTED_HOSTS)).toBeTruthy();
        expect(input.getAttribute("aria-invalid")).toBe("true");

        await user.type(input, "{Enter}");

        expect(hook.start).not.toHaveBeenCalled();
    });

    it("keeps Clone off while a clone is on its way", async () => {
        hook.state = { callId: "c1", kind: "running" };
        render(<HostClone ended={false} folderLabel="neore" sessionId="session-1" threadId="thread-1" />);

        const user = await open();

        await user.type(screen.getByLabelText("Repository address"), "https://github.com/a/b");

        expect((screen.getByRole("button", { name: "Clone" }) as HTMLButtonElement).disabled).toBe(true);
        expect(screen.getByRole("status").textContent).toContain("Cloning on your computer");
    });

    it("says the folder that was created", async () => {
        hook.state = { directory: "neore", kind: "done" };
        render(<HostClone ended={false} folderLabel="~/Projects" sessionId="session-1" threadId="thread-1" />);

        await open();

        expect(screen.getByRole("status").textContent).toContain("Cloned into ~/Projects/neore.");
    });

    it("offers to point the agent at the new folder: it fills the box for the thread, sends nothing, and closes", async () => {
        hook.state = { directory: "neore", kind: "done" };
        render(<HostClone ended={false} folderLabel="~/Projects" sessionId="session-1" threadId="thread-1" />);

        const user = await open();

        await user.click(screen.getByRole("button", { name: "Ask the agent to work in it" }));

        expect(prefill).toHaveBeenCalledWith("thread-1", "Work in the neore folder I just cloned.");
        expect(hook.reset).toHaveBeenCalledTimes(1);
        expect(screen.queryByLabelText("Repository address")).toBeNull();
    });

    it("offers nothing to point the agent at when the clone is not done or names no folder", async () => {
        hook.state = { kind: "done" };
        render(<HostClone ended={false} folderLabel="~/Projects" sessionId="session-1" threadId="thread-1" />);

        await open();

        expect(screen.queryByRole("button", { name: "Ask the agent to work in it" })).toBeNull();
    });

    it.each([
        ["busy", "One clone at a time"],
        ["ended", "This session has ended"],
        ["invalid", "not a supported repository address"],
        ["locked", "A locked chat cannot clone a repository"],
        ["offline", "Your computer is offline"],
        ["outdated", "out of date"],
        ["rate_limited", "sending too fast"],
        ["unpaired", "cannot clone repositories"],
    ] as const)("says what a %s refusal means", async (reason, sentence) => {
        hook.state = { kind: "refused", reason };
        render(<HostClone ended={false} folderLabel="neore" sessionId="session-1" threadId="thread-1" />);

        await open();

        expect(screen.getByRole("status").textContent).toContain(sentence);
    });

    it("gives the computer's own reason for a clone that failed", async () => {
        hook.state = { kind: "failed", reason: "a folder named neore already exists in the shared folder" };
        render(<HostClone ended={false} folderLabel="neore" sessionId="session-1" threadId="thread-1" />);

        await open();

        expect(screen.getByRole("status").textContent).toContain("The clone did not finish: a folder named neore already exists in the shared folder");
    });

    it("says so when no answer came", async () => {
        hook.state = { kind: "unknown" };
        render(<HostClone ended={false} folderLabel="neore" sessionId="session-1" threadId="thread-1" />);

        await open();

        expect(screen.getByRole("status").textContent).toContain("No answer came");
    });

    it("closes on Escape and gives focus back to the button", async () => {
        render(<HostClone ended={false} folderLabel="neore" sessionId="session-1" threadId="thread-1" />);

        const user = await open();

        expect(screen.getByLabelText("Repository address")).toBeTruthy();

        await user.keyboard("{Escape}");

        expect(screen.queryByLabelText("Repository address")).toBeNull();
        // eslint-disable-next-line testing-library/no-node-access -- focus is a property of the document, which no query reads
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Clone a repository" }));
    });

    it("keeps a result that came in while it was shut, and clears it only once it was closed after being seen", async () => {
        hook.state = { callId: "call-1", kind: "running" };

        const { rerender } = render(<HostClone ended={false} folderLabel="neore" sessionId="session-1" threadId="thread-1" />);
        const user = await open();

        await user.keyboard("{Escape}");

        // Closed while running: the row is kept, not cleared.
        expect(hook.reset).not.toHaveBeenCalled();

        hook.state = { directory: "neore", kind: "done" };
        rerender(<HostClone ended={false} folderLabel="neore" sessionId="session-1" threadId="thread-1" />);
        await open();

        expect(hook.reset).not.toHaveBeenCalled();
        expect(screen.getByRole("status").textContent).toContain("Cloned into neore/neore.");

        await user.keyboard("{Escape}");

        expect(hook.reset).toHaveBeenCalledTimes(1);
    });

    it("is not offered once the session has ended", () => {
        render(<HostClone ended folderLabel="neore" sessionId="session-1" threadId="thread-1" />);

        expect(screen.queryByRole("button", { name: "Clone a repository" })).toBeNull();
    });
});

describe("cancel a running clone", () => {
    it("offers Cancel the clone while the clone runs, and asks to stop it when pressed", async () => {
        hook.state = { callId: "call-1", kind: "running" };
        render(<HostClone ended={false} folderLabel="neore" sessionId="session-1" threadId="thread-1" />);

        const user = await open();

        await user.click(screen.getByRole("button", { name: "Cancel the clone" }));

        expect(hook.cancel).toHaveBeenCalledTimes(1);
    });

    it("offers no cancel before the backend has the call, or when the clone is not running", async () => {
        const states: HostCloneState[] = [{ kind: "idle" }, { kind: "sending" }, { kind: "done" }, { kind: "failed" }, { kind: "unknown" }];

        for (const state of states) {
            hook.state = state;

            const { unmount } = render(<HostClone ended={false} folderLabel="neore" sessionId="session-1" threadId="thread-1" />);

            await open();

            expect(screen.queryByRole("button", { name: "Cancel the clone" })).toBeNull();
            unmount();
        }
    });

    it("turns the button off and says the computer is being asked once a cancel is on its way", async () => {
        hook.state = { callId: "call-1", kind: "running" };
        hook.cancelling = true;
        render(<HostClone ended={false} folderLabel="neore" sessionId="session-1" threadId="thread-1" />);

        await open();

        const button = screen.getByRole("button", { name: "Cancel the clone" }) as HTMLButtonElement;

        // Not natively disabled: focus stays on it for a keyboard user, and a press while it is on its way does nothing (the hook ignores it).
        expect(button.getAttribute("aria-disabled")).toBe("true");
        expect(button.disabled).toBe(false);
        expect(screen.getByRole("status").textContent).toContain("Asking your computer to stop the clone");
    });

    it("says the cancel could not be sent, and keeps the button for another try", async () => {
        hook.state = { callId: "call-1", kind: "running" };
        hook.cancelFailed = true;
        render(<HostClone ended={false} folderLabel="neore" sessionId="session-1" threadId="thread-1" />);

        await open();

        expect(screen.getByRole("status").textContent).toContain("The cancel could not be sent. The clone is still running.");
        expect(screen.getByRole("button", { name: "Cancel the clone" }).hasAttribute("aria-disabled")).toBe(false);
    });
});
