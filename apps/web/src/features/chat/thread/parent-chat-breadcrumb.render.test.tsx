// @vitest-environment jsdom

/**
 * The parent chat breadcrumb: shown for every kind of child chat, hidden for a
 * root thread, and never carrying a parent title the viewer was not given.
 */

import { forgetAllUnlockProofs, rememberUnlockProof } from "@neore/client-runtime";
import { QueryClient, QueryClientProvider, skipToken } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { ElementType, ReactNode } from "react";
import { createElement } from "react";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

type Relationship = { branchType?: string; parentThreadId: string } | null;

const harness = vi.hoisted(() => {
    return {
        parent: null as { title?: string } | null,
        parentProofs: [] as (string | undefined)[],
        /** Queries that opted in to live updates, as the live-query manager would see them. */
        liveReads: new Map<string, { key: unknown[]; read: () => unknown }>(),
        openChat: vi.fn<(threadId: string, click: unknown, originThreadId?: string) => void>(),
        parentReads: [] as string[],
        relationship: null as Relationship,
        settled: true,
    };
});

vi.mock("@/hooks/use-after-first-paint", () => {
    return { default: () => harness.settled };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@/features/chat/split/use-open-chat", () => {
    return { useOpenChatClick: () => harness.openChat };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
                    composite: {
                        getThreadPaneState: {
                            queryOptions: (args: unknown, options?: { live?: boolean }) => {
                                const queryKey = ["relationship", args];
                                const read = () => {
                                    return { relationship: harness.relationship };
                                };

                                if (args !== skipToken && options?.live !== false) {
                                    harness.liveReads.set(JSON.stringify(queryKey), { key: queryKey, read });
                                }

                                return { queryFn: args === skipToken ? skipToken : async () => read(), queryKey };
                            },
                        },
                    },
                    functions: {
                        getThread: {
                            queryOptions: (args: typeof skipToken | { threadId: string; unlockProof?: string }, options?: { live?: boolean }) => {
                                const queryKey = ["thread", args];

                                if (args !== skipToken && options?.live !== false) {
                                    harness.liveReads.set(JSON.stringify(queryKey), { key: queryKey, read: () => harness.parent });
                                }

                                return {
                                    queryFn:
                                        args === skipToken
                                            ? skipToken
                                            : async () => {
                                                  harness.parentReads.push(args.threadId);
                                                  harness.parentProofs.push(args.unlockProof);

                                                  return harness.parent;
                                              },
                                    queryKey,
                                };
                            },
                        },
                    },
                },
            };
        },
    };
});

vi.mock("@tanstack/react-router", () => {
    return {
        Link: ({ children, params, to, ...rest }: { children: ReactNode; params: { threadId: string }; to: string }) =>
            createElement("a", { href: to.split("$threadId").join(params.threadId), ...rest }, children),
    };
});

// The real tooltip mounts its content only while open: render it inline so the full title is observable.
vi.mock("@neore/ui/components/tooltip", () => {
    return {
        Tooltip: ({ children }: { children: ReactNode }) => createElement("div", null, children),
        TooltipContent: ({ children }: { children: ReactNode }) => createElement("div", { "data-testid": "tooltip" }, children),
        TooltipTrigger: ({ children, render: element }: { children: ReactNode; render: { props: object; type: ElementType } }) =>
            createElement(element.type, element.props, children),
    };
});

const { default: ParentChatBreadcrumb } = await import("./parent-chat-breadcrumb");

const LONG_TITLE = "A very long parent conversation title that the header has to truncate to fit";

const mount = (threadId: string | undefined = "child-1") => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    return { queryClient, ...render(createElement(QueryClientProvider, { client: queryClient }, createElement(ParentChatBreadcrumb, { threadId }))) };
};

/** What the live-query manager does on a write: push the current answer into every live query's cache entry. */
const pushLive = (queryClient: QueryClient) => {
    act(() => {
        for (const { key, read } of harness.liveReads.values()) {
            queryClient.setQueryData(key, read());
        }
    });
};

const settle = async () => {
    await new Promise((resolve) => {
        setTimeout(resolve, 20);
    });
};

afterEach(() => {
    harness.liveReads.clear();
    harness.openChat.mockReset();
    harness.parent = null;
    harness.parentProofs = [];
    harness.parentReads = [];
    harness.relationship = null;
    harness.settled = true;
});

describe("parent chat breadcrumb", () => {
    it("links a sub-agent child to its parent, with the full title in the tooltip", async () => {
        harness.relationship = { branchType: "subagent", parentThreadId: "parent-1" };
        harness.parent = { title: LONG_TITLE };
        mount();

        const link = await screen.findByRole("link", { name: LONG_TITLE });

        expect(link.getAttribute("href")).toBe("/chat/parent-1");
        expect(within(link).getByText(LONG_TITLE).className).toContain("truncate");
        expect(screen.getByTestId("tooltip").textContent).toBe(LONG_TITLE);
    });

    it("reads nothing until first paint has settled", async () => {
        harness.relationship = { branchType: "subagent", parentThreadId: "parent-1" };
        harness.parent = { title: "Deferred parent" };
        harness.settled = false;
        const { container, rerender, queryClient } = mount();

        await settle();

        expect(harness.liveReads.size).toBe(0);
        expect(harness.parentReads).toEqual([]);
        expect(container.textContent).toBe("");

        harness.settled = true;
        rerender(createElement(QueryClientProvider, { client: queryClient }, createElement(ParentChatBreadcrumb, { threadId: "child-1" })));

        expect(await screen.findByRole("link", { name: "Deferred parent" })).toBeTruthy();
    });

    it("is hidden for a root thread", async () => {
        harness.parent = { title: "Should not be read" };
        const { container } = mount("root-1");

        await settle();

        expect(container.textContent).toBe("");
        expect(screen.queryByRole("navigation")).toBeNull();
        expect(harness.parentReads).toEqual([]);
    });

    it.each([
        ["branch", "Branched from Source chat"],
        [undefined, "Branched from Source chat"],
        ["side", "Side chat of Source chat"],
        ["continuation", "Continued from Source chat"],
        ["comparison", "From Source chat"],
    ])("links a %s child to its source chat", async (branchType, label) => {
        harness.relationship = { branchType, parentThreadId: "parent-1" };
        harness.parent = { title: "Source chat" };
        mount();

        const link = await screen.findByRole("link", { name: label });

        expect(link.getAttribute("href")).toBe("/chat/parent-1");
        expect(screen.getByTestId("tooltip").textContent).toBe(label);
    });

    it("opens the source through the chat opener, so the setting and the modifier keys apply", async () => {
        harness.relationship = { branchType: "side", parentThreadId: "parent-1" };
        harness.parent = { title: "Source chat" };
        mount();

        const link = await screen.findByRole("link", { name: "Side chat of Source chat" });

        // `false`: the default was prevented, so the plain link does not also navigate.
        expect(fireEvent.click(link, { ctrlKey: true })).toBe(false);
        expect(harness.openChat).toHaveBeenLastCalledWith("parent-1", expect.objectContaining({ button: 0, ctrlKey: true }), "child-1");

        expect(fireEvent(link, new MouseEvent("auxclick", { bubbles: true, button: 1, cancelable: true }))).toBe(false);
        expect(harness.openChat).toHaveBeenLastCalledWith("parent-1", expect.objectContaining({ button: 1 }), "child-1");
        expect(harness.openChat).toHaveBeenCalledTimes(2);
    });

    it("leaves a Shift-click and a right click to the browser", async () => {
        harness.relationship = { branchType: "branch", parentThreadId: "parent-1" };
        harness.parent = { title: "Source chat" };
        mount();

        const link = await screen.findByRole("link", { name: "Branched from Source chat" });

        // jsdom cannot follow the link the component leaves alone, so it is stopped after the component has had it.
        globalThis.addEventListener("click", (event) => event.preventDefault(), { once: true });
        fireEvent.click(link, { shiftKey: true });
        fireEvent(link, new MouseEvent("auxclick", { bubbles: true, button: 2, cancelable: true }));

        expect(harness.openChat).not.toHaveBeenCalled();
    });

    it.each(["branch", "side"])("shows no link for a %s child whose source the viewer cannot read", async (branchType) => {
        harness.relationship = { branchType, parentThreadId: "parent-1" };
        harness.parent = null;
        const { container } = mount();

        await vi.waitFor(() => {
            expect(harness.parentReads).toEqual(["parent-1"]);
        });
        await settle();

        expect(container.textContent).toBe("");
        expect(screen.queryByRole("navigation")).toBeNull();
    });

    it("shows nothing when the parent read answers nobody", async () => {
        harness.relationship = { branchType: "subagent", parentThreadId: "parent-1" };
        harness.parent = null;
        const { container } = mount();

        await vi.waitFor(() => {
            expect(harness.parentReads).toEqual(["parent-1"]);
        });
        await settle();

        expect(container.textContent).toBe("");
        expect(screen.queryByRole("navigation")).toBeNull();
    });

    it("shows nothing for a locked parent, whose stub carries no title", async () => {
        harness.relationship = { branchType: "subagent", parentThreadId: "parent-1" };
        harness.parent = {};
        const { container } = mount();

        await vi.waitFor(() => {
            expect(harness.parentReads).toEqual(["parent-1"]);
        });
        await settle();

        expect(container.textContent).toBe("");
        expect(screen.queryByRole("navigation")).toBeNull();
    });

    it("reads a locked source with its unlock proof, so an unlocked one is linked", async () => {
        rememberUnlockProof("parent-1", "proof-1", Date.now() + 60_000);
        // Runs after the breadcrumb is unmounted, so forgetting cannot re-read into the next test.
        onTestFinished(forgetAllUnlockProofs);
        harness.relationship = { branchType: "branch", parentThreadId: "parent-1" };
        harness.parent = { title: "Unlocked chat" };
        mount();

        await screen.findByRole("link", { name: "Branched from Unlocked chat" });

        expect(harness.parentProofs).toEqual(["proof-1"]);
    });

    it("never reads the parent when the relation is withheld from the viewer", async () => {
        // `getThreadRelationship` answers a non-owner with null, so the parent id never reaches the page.
        harness.relationship = null;
        harness.parent = { title: "Secret parent title" };
        const { container } = mount();

        await settle();

        expect(harness.parentReads).toEqual([]);
        expect(container.textContent).not.toContain("Secret parent title");
    });

    it("shows the breadcrumb when the relation arrives after the first render", async () => {
        harness.parent = { title: "Late parent" };
        const { container, queryClient } = mount();

        await settle();

        expect(container.textContent).toBe("");

        harness.relationship = { branchType: "subagent", parentThreadId: "parent-1" };
        pushLive(queryClient);

        expect(await screen.findByRole("link", { name: "Late parent" })).toBeTruthy();
    });

    it("updates the title when the parent is renamed", async () => {
        harness.relationship = { branchType: "subagent", parentThreadId: "parent-1" };
        harness.parent = { title: "Old title" };
        const { queryClient } = mount();

        await screen.findByRole("link", { name: "Old title" });

        harness.parent = { title: "New title" };
        pushLive(queryClient);

        expect(await screen.findByRole("link", { name: "New title" })).toBeTruthy();
        expect(screen.queryByRole("link", { name: "Old title" })).toBeNull();
    });

    it("reads the new thread's relation when the child thread id changes", async () => {
        harness.relationship = { branchType: "subagent", parentThreadId: "parent-1" };
        harness.parent = { title: "First parent" };
        const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
        const tree = (threadId: string) => createElement(QueryClientProvider, { client: queryClient }, createElement(ParentChatBreadcrumb, { threadId }));
        const { rerender } = render(tree("child-1"));

        await screen.findByRole("link", { name: "First parent" });

        harness.relationship = null;
        rerender(tree("root-2"));

        await vi.waitFor(() => {
            expect(screen.queryByRole("navigation")).toBeNull();
        });
    });
});
