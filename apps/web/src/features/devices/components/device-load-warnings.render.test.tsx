/* eslint-disable testing-library/no-node-access -- focus placement, the paragraph around an announced sentence and the ids that aria-describedby names are what these tests assert */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { MouseEvent, ReactNode } from "react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";

import DeviceLoadWarnings from "./device-load-warnings";

const LOW_MEMORY = /low on memory/u;
/** The warning as it is drawn, not the copy a screen reader is told of. */
const DRAWN = { ignore: "[aria-live] *, script, style" };
/** What a screen reader is told of. */
const announced = (): Element[] => [...document.querySelectorAll("[aria-live=polite]")];
const LOW_DISK = /low on disk space/u;
const VERY_BUSY = /very busy/u;

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children: ReactNode }) => children,
        useLingui: () => {
            return { i18n: { locale: "en" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@tanstack/react-router", () => {
    return {
        Link: ({ children, onClick, params }: { children: ReactNode; onClick: (event: MouseEvent) => void; params: { threadId: string } }) => (
            <a href={`/chat/${params.threadId}`} onClick={onClick}>
                {children}
            </a>
        ),
    };
});

const closeSettings = vi.fn();
const cancelHostTurn = vi.fn<(args: unknown) => Promise<{ cancelled: boolean; delivered?: boolean }>>();

vi.mock("sonner", () => {
    return { toast: { error: vi.fn() } };
});

const openChat = vi.fn();

vi.mock("@/features/chat/split/use-open-chat-link-props", () => {
    return {
        useOpenChatLinkProps: () => (threadId: string) => {
            return {
                onAuxClick: vi.fn(),
                onClick: (event: MouseEvent) => {
                    event.preventDefault();
                    openChat(threadId);
                },
            };
        },
    };
});

vi.mock("@/features/layout/hooks/use-ui-state", () => {
    return {
        useModalState: () => {
            return { close: closeSettings };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                acp: {
                    remote: {
                        cancelHostTurn: {
                            mutationOptions: (options: object) => {
                                return { ...options, mutationFn: cancelHostTurn };
                            },
                        },
                    },
                },
            };
        },
    };
});

const device = (id: string, over: { lastSeenAt?: number; reportedAt?: number } = {}) => {
    return {
        _id: id,
        lastSeenAt: over.lastSeenAt ?? Date.now(),
        load: { highCpu: false, lowDisk: true, lowMemory: true, reportedAt: over.reportedAt ?? Date.now() },
    };
};

describe("a computer's load warnings", () => {
    it("shows nothing for an offline computer, a stale report or none", () => {
        const hourAgo = Date.now() - 60 * 60_000;

        render(
            <>
                <DeviceLoadWarnings device={device("offline", { lastSeenAt: hourAgo })} restorable />
                <DeviceLoadWarnings device={device("stale", { reportedAt: hourAgo })} restorable />
                <DeviceLoadWarnings device={{ _id: "older-build", lastSeenAt: Date.now() }} restorable />
            </>,
        );

        expect(screen.queryByText(LOW_MEMORY, DRAWN)).toBeNull();
        expect(announced().map((region) => region.textContent)).toStrictEqual(["", "", ""]);
    });

    it("announces through a region that was there before the warning", () => {
        const view = render(<DeviceLoadWarnings device={undefined} />);
        const [region] = announced();

        view.rerender(<DeviceLoadWarnings device={device("late")} />);

        expect(announced()).toStrictEqual([region]);
        expect(region!.textContent).toContain("This computer is low on memory.");
    });

    it("hides one warning of one computer and can bring it back", async () => {
        const user = userEvent.setup();

        render(<DeviceLoadWarnings device={device("laptop")} restorable />);

        await user.click(screen.getAllByRole("button", { name: "Hide" })[0]!);

        expect(screen.queryByText(LOW_MEMORY, DRAWN)).toBeNull();
        expect(screen.getByText(LOW_DISK, DRAWN)).toBeDefined();
        expect(JSON.parse(localStorage.getItem("neore.hidden-load-warnings") ?? "[]")).toStrictEqual(["laptop:lowMemory"]);

        await user.click(screen.getByRole("button", { name: "Show hidden warnings" }));

        expect(screen.getByText(LOW_MEMORY, DRAWN)).toBeDefined();
    });

    it("takes over a choice made in another window", () => {
        render(<DeviceLoadWarnings device={device("desk")} restorable />);

        localStorage.setItem("neore.hidden-load-warnings", JSON.stringify(["desk:lowDisk"]));
        act(() => {
            globalThis.dispatchEvent(new StorageEvent("storage", { key: "neore.hidden-load-warnings" }));
        });

        expect(screen.queryByText(LOW_DISK, DRAWN)).toBeNull();
        expect(screen.getByText(LOW_MEMORY, DRAWN)).toBeDefined();
    });

    it("takes over a choice made while no warning was on screen", () => {
        render(<DeviceLoadWarnings device={device("tower")} restorable />).unmount();

        localStorage.setItem("neore.hidden-load-warnings", JSON.stringify(["tower:lowDisk"]));
        globalThis.dispatchEvent(new StorageEvent("storage", { key: "neore.hidden-load-warnings" }));
        render(<DeviceLoadWarnings device={device("tower")} restorable />);

        expect(screen.queryByText(LOW_DISK, DRAWN)).toBeNull();
    });

    it("keeps the general sentence and offers no Stop when no agent is named", () => {
        render(<DeviceLoadWarnings device={device("shelf")} />);

        expect(screen.getByText(LOW_MEMORY, DRAWN).parentElement?.textContent).toBe("This computer is low on memory. Agent runs may be slow or stop.");
        expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    });
});

describe("a load warning that names an agent", () => {
    const agent = { agentName: "Claude Code", amount: 6349, streamId: "stream-1", threadId: "thread-1", title: "Fix login" };
    let client: QueryClient;

    beforeEach(() => {
        client = new QueryClient();
        cancelHostTurn.mockReset().mockResolvedValue({ cancelled: true, delivered: true });
        vi.mocked(toast.error).mockReset();
    });

    /** A computer whose warnings name agents, in the client a Stop runs through. */
    const named = (load: Record<string, unknown>) => {
        const computer = device("studio");

        return (
            <QueryClientProvider client={client}>
                <DeviceLoadWarnings device={{ ...computer, load: { ...computer.load, ...load } }} />
            </QueryClientProvider>
        );
    };

    it("names the agent and its chat, and announces the general sentence alone", async () => {
        const user = userEvent.setup();

        render(named({ highCpu: true, highCpuAgent: { agentName: "Codex", amount: 62, isLocked: true, threadId: "thread-2" }, lowMemoryAgent: agent }));

        const memory = screen.getByText(LOW_MEMORY, DRAWN);
        const [stop] = screen.getAllByRole("button", { name: "Stop" });

        expect(memory.parentElement?.textContent).toContain("Claude Code in “Fix login” uses 6.2 GB of memory.");
        expect(screen.getByText(VERY_BUSY, DRAWN).parentElement?.textContent).toContain("Codex in “Locked chat” uses 62% of");
        // Numbers that change with every report are not in a live region: the warning is not read out again for them.
        expect(announced().map((region) => region.textContent)).toStrictEqual([
            [
                "This computer is low on memory. Agent runs may be slow or stop.",
                "This computer is low on disk space. Agent runs may fail when they write files.",
                "The processor on this computer has been very busy for a while. Agent runs may be slow.",
            ].join(""),
        ]);
        // The idle one has no reply to stop.
        expect(screen.getAllByRole("button", { name: "Stop" })).toHaveLength(1);
        expect(stop!.getAttribute("aria-describedby")).toBe(`${memory.id} ${memory.id}-agent`);
        expect(screen.getByRole("link", { name: "Fix login" }).getAttribute("href")).toBe("/chat/thread-1");

        await user.click(screen.getByRole("link", { name: "Fix login" }));

        expect(closeSettings).toHaveBeenCalledOnce();
        expect(openChat).toHaveBeenCalledExactlyOnceWith("thread-1");
    });

    it("stops the reply that was measured, once, and keeps the keyboard on the button", async () => {
        const user = userEvent.setup();
        const view = render(named({ lowMemoryAgent: agent }));
        const stop = screen.getByRole("button", { name: "Stop" });

        await user.click(stop);
        await user.keyboard("{Enter}");

        expect(cancelHostTurn).toHaveBeenCalledExactlyOnceWith({ streamId: "stream-1", threadId: "thread-1" }, expect.anything());
        expect(stop.getAttribute("aria-disabled")).toBe("true");
        expect(document.activeElement).toBe(stop);
        expect(toast.error).not.toHaveBeenCalled();

        // The reply is over: the button stays, without one to stop.
        view.rerender(named({ lowMemoryAgent: { ...agent, streamId: undefined } }));

        expect(screen.getByRole("button", { name: "Stop" })).toBe(stop);
        expect(document.activeElement).toBe(stop);

        // It stopped that reply itself: pressing again has nothing to report.
        await user.click(stop);

        expect(toast.error).not.toHaveBeenCalled();

        // A later report measured the next reply.
        view.rerender(named({ lowMemoryAgent: { ...agent, streamId: "stream-2" } }));
        await user.click(stop);

        expect(cancelHostTurn).toHaveBeenLastCalledWith({ streamId: "stream-2", threadId: "thread-1" }, expect.anything());
    });

    it("keeps a button it offered once the reply ends by itself, and says so when pressed", async () => {
        const user = userEvent.setup();
        const view = render(named({ lowMemoryAgent: agent }));
        const stop = screen.getByRole("button", { name: "Stop" });

        stop.focus();
        view.rerender(named({ lowMemoryAgent: { ...agent, streamId: undefined } }));

        expect(screen.getByRole("button", { name: "Stop" })).toBe(stop);
        expect(document.activeElement).toBe(stop);
        expect(stop.getAttribute("aria-disabled")).toBe("true");

        await user.keyboard("{Enter}");

        expect(cancelHostTurn).not.toHaveBeenCalled();
        expect(toast.error).toHaveBeenCalledExactlyOnceWith("That reply had already ended, so nothing was stopped.");
    });

    it("keeps the button when a report names nobody, and the row while the button has the keyboard", async () => {
        const user = userEvent.setup();
        const view = render(named({ lowMemoryAgent: agent }));
        const stop = screen.getByRole("button", { name: "Stop" });

        stop.focus();
        view.rerender(named({ lowMemoryAgent: undefined }));

        expect(screen.getByRole("button", { name: "Stop" })).toBe(stop);
        expect(document.activeElement).toBe(stop);
        expect(stop.getAttribute("aria-disabled")).toBe("true");

        view.rerender(named({ lowMemory: false, lowMemoryAgent: undefined }));

        expect(screen.getByRole("button", { name: "Stop" })).toBe(stop);
        expect(document.activeElement).toBe(stop);

        await user.click(document.body);

        expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
        expect(screen.queryByText(LOW_MEMORY, DRAWN)).toBeNull();
    });

    it("moves the keyboard to Hide when another chat's button takes the place of the focused one", async () => {
        const user = userEvent.setup();
        const view = render(named({ lowMemoryAgent: agent }));

        screen.getByRole("button", { name: "Stop" }).focus();
        view.rerender(named({ lowMemoryAgent: { ...agent, streamId: "stream-9", threadId: "thread-9", title: "Other" } }));

        expect(document.activeElement).toBe(screen.getAllByRole("button", { name: "Hide" })[0]);

        await user.click(screen.getByRole("button", { name: "Stop" }));

        expect(cancelHostTurn).toHaveBeenCalledExactlyOnceWith({ streamId: "stream-9", threadId: "thread-9" }, expect.anything());
    });

    it.each([
        ["the reply had ended", { cancelled: false }, "That reply had already ended, so nothing was stopped."],
        ["the computer was not reached", { cancelled: true, delivered: false }, "The reply stopped, but the stop did not reach the computer"],
        ["the request failed", new Error("RATE_LIMITED"), "Could not stop the reply. Try again in a moment."],
    ])("says when %s", async (_why, answer, message) => {
        const user = userEvent.setup();

        if (answer instanceof Error) {
            cancelHostTurn.mockRejectedValue(answer);
        } else {
            cancelHostTurn.mockResolvedValue(answer);
        }

        render(named({ lowMemoryAgent: agent }));
        await user.click(screen.getByRole("button", { name: "Stop" }));

        await waitFor(() => expect(toast.error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(message)));
    });
});
