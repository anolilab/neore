/**
 * The chip that says where a host thread's own git worktree stands: its branch while it is live, why it has none when it failed, that it
 * was kept for unsaved work, and what to do where the computer's own switch for the folder is off. The session read is mocked, so each
 * state is shown as the backend reports it.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import HostWorktree, { HostWorktreeView } from "./host-worktree";

const NOT_COMMITTED = /Changes in the folder that are not committed, and files the repository ignores, are not in it/u;
const WORKTREE_CHIP = /^Worktree: /u;
const TURN_ON = /Turn on Worktrees for this folder under Folder features/u;
const SECRET = /secret/u;

const harness = vi.hoisted(() => {
    return { capabilities: [] as string[], session: undefined as unknown };
});

// Unit tests do not compile the Lingui macros: a message keeps its text as its id, and a template is its text.
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { id?: string }) => descriptor.id ?? "" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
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

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                acp: {
                    functions: {
                        getHostSession: {
                            queryOptions: () => {
                                return { queryFn: async () => harness.session, queryKey: ["getHostSession"] };
                            },
                        },
                    },
                },
            };
        },
    };
});

vi.mock("@/lib/native/bridge", () => {
    return { hasNativeCapability: (name: string) => harness.capabilities.includes(name) };
});

const openSettings = vi.hoisted(() => vi.fn());

vi.mock("@/lib/native/device-bridge", () => {
    return { openNativeDeviceSettings: openSettings };
});

beforeEach(() => {
    harness.capabilities = [];
    harness.session = undefined;
    openSettings.mockClear();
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

const open = async () => {
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: WORKTREE_CHIP }));

    return user;
};

describe("a thread whose worktree is live", () => {
    it("shows the branch on the chip and says what the worktree is", async () => {
        render(<HostWorktreeView worktree={{ branch: "neore/0a1b2c3d", state: "active" }} />);

        expect(screen.getByRole("button", { name: "Worktree: neore/0a1b2c3d" })).toBeTruthy();
        await open();

        expect(await screen.findByText("This chat works in its own worktree")).toBeTruthy();
        expect(screen.getByTestId("worktree-branch").textContent).toBe("neore/0a1b2c3d");
        // The start notice is plain text: the cloud holds no git state of the folder.
        expect(screen.getByText(NOT_COMMITTED)).toBeTruthy();
    });
});

describe("a thread whose worktree is not live", () => {
    it("says the computer is still making it while the state is unset", async () => {
        render(<HostWorktreeView worktree={{}} />);
        await open();

        expect(await screen.findByText("Making this chat's worktree")).toBeTruthy();
        expect(screen.getByRole("button", { name: "Worktree: Making a worktree…" })).toBeTruthy();
    });

    it("says nothing is being made when the session ended before the computer reported", async () => {
        render(<HostWorktreeView ended worktree={{}} />);

        expect(screen.getByRole("button", { name: "Worktree: No worktree" })).toBeTruthy();
        await open();
        expect(await screen.findByText("The worktree could not be made.")).toBeTruthy();
        expect(screen.queryByText("Making this chat's worktree")).toBeNull();
    });

    it("gives a failed one's reason from the fixed list in the person's words, never the text it was stored with", async () => {
        render(<HostWorktreeView worktree={{ reason: "git is not installed on this computer", state: "failed" }} />);
        await open();

        expect(await screen.findByText("The worktree could not be used")).toBeTruthy();
        expect(screen.getByText("Git is not installed on this computer.")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Open the desktop app's window" })).toBeNull();
    });

    it("falls back to one generic sentence for a reason that is not on the list", async () => {
        render(<HostWorktreeView worktree={{ reason: "/home/me/secret failed", state: "failed" }} />);
        await open();

        expect(await screen.findByText("The worktree could not be made.")).toBeTruthy();
        expect(screen.queryByText(SECRET)).toBeNull();
    });

    it("says where the switch is when the folder's worktrees are off, and offers the window only inside the desktop app", async () => {
        const { unmount } = render(<HostWorktreeView worktree={{ reason: "worktrees are off for that folder", state: "failed" }} />);

        await open();
        expect(await screen.findByText(TURN_ON)).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Open the desktop app's window" })).toBeNull();
        unmount();

        harness.capabilities = ["device"];
        render(<HostWorktreeView worktree={{ reason: "worktrees are off for that folder", state: "failed" }} />);

        const user = await open();

        await user.click(await screen.findByRole("button", { name: "Open the desktop app's window" }));
        await vi.waitFor(() => expect(openSettings).toHaveBeenCalledTimes(1));
    });

    it.each([
        ["kept", "Kept: unsaved work", "This worktree was kept"],
        ["removed", "Worktree removed", "This chat's worktree was removed"],
    ] as const)("names a %s worktree", async (state, label, title) => {
        render(<HostWorktreeView worktree={{ state }} />);

        expect(screen.getByRole("button", { name: `Worktree: ${label}` })).toBeTruthy();
        await open();
        expect(await screen.findByText(title)).toBeTruthy();
    });

    // A narrow place cuts a long name and sends the person here for the rest (the details panel's Branch row does).
    it.each(["kept", "removed"] as const)("shows the whole branch of a %s worktree", async (state) => {
        const branch = "neore/round-every-invoice-total-once-at-the-very-end-and-check-each-currency-against-the-payment-provider";

        render(<HostWorktreeView worktree={{ branch, state }} />);
        await open();

        const shown = await screen.findByTestId("worktree-branch");

        expect(shown.textContent).toBe(branch);
    });

    it.each([
        ["failed", { branch: "neore/0a1b2c3d", state: "failed" }],
        ["not reported yet", { branch: "neore/0a1b2c3d" }],
    ] as const)("shows no branch for a worktree that is %s", async (_case, worktree) => {
        render(<HostWorktreeView worktree={worktree} />);
        await open();

        expect(await screen.findByRole("dialog")).toBeTruthy();
        expect(screen.queryByTestId("worktree-branch")).toBeNull();
    });
});

describe("the chip of a thread", () => {
    const mount = () =>
        render(
            <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
                <HostWorktree threadId="t1" />
            </QueryClientProvider>,
        );

    it("is left out for a thread with no worktree", async () => {
        harness.session = { status: "idle" };

        const { container } = mount();

        await vi.waitFor(() => expect(container.textContent).toBe(""));
        expect(screen.queryByRole("button")).toBeNull();
    });

    it("is shown for a thread whose session names one", async () => {
        harness.session = { status: "idle", worktree: { branch: "neore/0a1b2c3d", state: "active" } };
        mount();

        expect(await screen.findByRole("button", { name: "Worktree: neore/0a1b2c3d" })).toBeTruthy();
    });
});
