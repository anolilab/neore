/**
 * "Clone a repository" on a coding agent's thread: one address in, the folder it was cloned into or the reason it was not out. The
 * hook is mocked, so each state of a clone is shown as the hook reports it.
 */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import HostClone from "./host-clone";
import type { HostCloneState } from "./use-host-clone";

const hook = vi.hoisted(() => {
    return {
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
        render(<HostClone ended={false} folderLabel="neore" threadId="thread-1" />);

        const user = await open();

        await user.type(screen.getByLabelText("Repository address"), "https://github.com/anolilab/neore.git");
        await user.click(screen.getByRole("button", { name: "Clone" }));

        expect(hook.start).toHaveBeenCalledWith("https://github.com/anolilab/neore.git");

        hook.start.mockClear();
        await user.type(screen.getByLabelText("Repository address"), "{Enter}");

        expect(hook.start).toHaveBeenCalledTimes(1);
    });

    it("keeps Clone off for an unsupported address and says which hosts work", async () => {
        render(<HostClone ended={false} folderLabel="neore" threadId="thread-1" />);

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
        render(<HostClone ended={false} folderLabel="neore" threadId="thread-1" />);

        const user = await open();

        await user.type(screen.getByLabelText("Repository address"), "https://github.com/a/b");

        expect((screen.getByRole("button", { name: "Clone" }) as HTMLButtonElement).disabled).toBe(true);
        expect(screen.getByRole("status").textContent).toContain("Cloning on your computer");
    });

    it("says the folder that was created", async () => {
        hook.state = { directory: "neore", kind: "done" };
        render(<HostClone ended={false} folderLabel="~/Projects" threadId="thread-1" />);

        await open();

        expect(screen.getByRole("status").textContent).toContain("Cloned into ~/Projects/neore.");
    });

    it.each([
        ["busy", "One clone at a time"],
        ["ended", "This session has ended"],
        ["invalid", "not a supported repository address"],
        ["offline", "Your computer is offline"],
        ["outdated", "out of date"],
        ["unpaired", "cannot clone repositories"],
    ] as const)("says what a %s refusal means", async (reason, sentence) => {
        hook.state = { kind: "refused", reason };
        render(<HostClone ended={false} folderLabel="neore" threadId="thread-1" />);

        await open();

        expect(screen.getByRole("status").textContent).toContain(sentence);
    });

    it("gives the computer's own reason for a clone that failed", async () => {
        hook.state = { kind: "failed", reason: "a folder named neore already exists in the shared folder" };
        render(<HostClone ended={false} folderLabel="neore" threadId="thread-1" />);

        await open();

        expect(screen.getByRole("status").textContent).toContain("The clone did not finish: a folder named neore already exists in the shared folder");
    });

    it("says so when no answer came", async () => {
        hook.state = { kind: "unknown" };
        render(<HostClone ended={false} folderLabel="neore" threadId="thread-1" />);

        await open();

        expect(screen.getByRole("status").textContent).toContain("No answer came");
    });

    it("closes on Escape and gives focus back to the button", async () => {
        render(<HostClone ended={false} folderLabel="neore" threadId="thread-1" />);

        const user = await open();

        expect(screen.getByLabelText("Repository address")).toBeTruthy();

        await user.keyboard("{Escape}");

        expect(screen.queryByLabelText("Repository address")).toBeNull();
        // eslint-disable-next-line testing-library/no-node-access -- focus is a property of the document, which no query reads
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Clone a repository" }));
    });

    it("says a locked chat cannot clone", async () => {
        hook.state = { kind: "refused", reason: "locked" };
        render(<HostClone ended={false} folderLabel="neore" threadId="thread-1" />);

        await open();

        expect(screen.getByRole("status").textContent).toContain("A locked chat cannot clone a repository.");
    });

    it("keeps a result that came in while it was shut, and clears it only once it was closed after being seen", async () => {
        hook.state = { callId: "call-1", kind: "running" };

        const { rerender } = render(<HostClone ended={false} folderLabel="neore" threadId="thread-1" />);
        const user = await open();

        await user.keyboard("{Escape}");

        // Closed while running: the row is kept, not cleared.
        expect(hook.reset).not.toHaveBeenCalled();

        hook.state = { directory: "neore", kind: "done" };
        rerender(<HostClone ended={false} folderLabel="neore" threadId="thread-1" />);
        await open();

        expect(hook.reset).not.toHaveBeenCalled();
        expect(screen.getByRole("status").textContent).toContain("Cloned into neore/neore.");

        await user.keyboard("{Escape}");

        expect(hook.reset).toHaveBeenCalledTimes(1);
    });

    it("is not offered once the session has ended", () => {
        render(<HostClone ended folderLabel="neore" threadId="thread-1" />);

        expect(screen.queryByRole("button", { name: "Clone a repository" })).toBeNull();
    });
});
