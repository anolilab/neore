import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { MouseEvent, ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import DeviceLoadWarnings from "./device-load-warnings";

const LOW_MEMORY = /low on memory/u;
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

const mutate = vi.fn();
const closeSettings = vi.fn();
const answer: { data?: { cancelled: boolean } } = {};

vi.mock("@tanstack/react-query", () => {
    return {
        useMutation: () => {
            return { data: answer.data, isPending: false, mutate };
        },
    };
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
                            mutationOptions: () => {
                                return {};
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

        expect(screen.queryByRole("status")).toBeNull();
    });

    it("hides one warning of one computer and can bring it back", async () => {
        const user = userEvent.setup();

        render(<DeviceLoadWarnings device={device("laptop")} restorable />);

        await user.click(screen.getAllByRole("button", { name: "Hide" })[0]!);

        expect(screen.queryByText(LOW_MEMORY)).toBeNull();
        expect(screen.getByText(LOW_DISK)).toBeDefined();
        expect(JSON.parse(localStorage.getItem("neore.hidden-load-warnings") ?? "[]")).toStrictEqual(["laptop:lowMemory"]);

        await user.click(screen.getByRole("button", { name: "Show hidden warnings" }));

        expect(screen.getByText(LOW_MEMORY)).toBeDefined();
    });

    it("takes over a choice made in another window", () => {
        render(<DeviceLoadWarnings device={device("desk")} restorable />);

        localStorage.setItem("neore.hidden-load-warnings", JSON.stringify(["desk:lowDisk"]));
        act(() => {
            globalThis.dispatchEvent(new StorageEvent("storage", { key: "neore.hidden-load-warnings" }));
        });

        expect(screen.queryByText(LOW_DISK)).toBeNull();
        expect(screen.getByText(LOW_MEMORY)).toBeDefined();
    });

    it("takes over a choice made while no warning was on screen", () => {
        render(<DeviceLoadWarnings device={device("tower")} restorable />).unmount();

        localStorage.setItem("neore.hidden-load-warnings", JSON.stringify(["tower:lowDisk"]));
        globalThis.dispatchEvent(new StorageEvent("storage", { key: "neore.hidden-load-warnings" }));
        render(<DeviceLoadWarnings device={device("tower")} restorable />);

        expect(screen.queryByText(LOW_DISK)).toBeNull();
    });

    it("names the agent and its chat, and stops that chat", async () => {
        const user = userEvent.setup();
        const computer = device("studio");

        render(
            <DeviceLoadWarnings
                device={{
                    ...computer,
                    load: {
                        ...computer.load,
                        highCpu: true,
                        highCpuAgent: { agentName: "Codex", amount: 62, isLocked: true, threadId: "thread-2" },
                        lowMemoryAgent: { agentName: "Claude Code", amount: 6349, threadId: "thread-1", title: "Fix login" },
                    },
                }}
            />,
        );

        const memory = screen.getByText(LOW_MEMORY);
        const processor = screen.getByText(VERY_BUSY);

        expect(memory.textContent).toContain("Claude Code in “Fix login” uses 6.2 GB of memory.");
        expect(processor.textContent).toContain("Codex in “Locked chat” uses 62% of");
        expect(screen.getByRole("link", { name: "Fix login" }).getAttribute("href")).toBe("/chat/thread-1");

        const stops = screen.getAllByRole("button", { name: "Stop" });

        expect(stops).toHaveLength(2);
        expect(stops[0]!.getAttribute("aria-describedby")).toBe(memory.id);

        // The server says it stopped the reply: no second press until the computer reports again.
        answer.data = { cancelled: true };
        await user.click(stops[0]!);

        expect(mutate).toHaveBeenCalledExactlyOnceWith({ threadId: "thread-1" });
        expect((stops[0] as HTMLButtonElement).disabled).toBe(true);

        await user.click(screen.getByRole("link", { name: "Fix login" }));

        expect(closeSettings).toHaveBeenCalledOnce();
        expect(openChat).toHaveBeenCalledExactlyOnceWith("thread-1");
    });

    it("keeps the general sentence and offers no Stop when no agent is named", () => {
        render(<DeviceLoadWarnings device={device("shelf")} />);

        expect(screen.getByText(LOW_MEMORY).textContent).toBe("This computer is low on memory. Agent runs may be slow or stop.");
        expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    });
});
