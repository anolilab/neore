// @vitest-environment jsdom

/**
 * The chat shell's one search field: it is in the top bar and nowhere else, with the sidebar open or folded away; typing in it
 * opens a folded list; Threads | Messages switches what it searches; a phone has no bar.
 */
// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sharedView = vi.hoisted(() => {
    return { isShared: false };
});
const sharedViewReads = vi.hoisted(() => {
    return { count: 0 };
});
const viewport = vi.hoisted(() => {
    return { isMobile: false };
});
const shell = vi.hoisted(() => {
    return { back: vi.fn(), isNative: false };
});

vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray | string | { message: string }, ...values: unknown[]) => {
        if (typeof strings === "string") {
            return strings;
        }

        return "message" in strings ? strings.message : String.raw({ raw: strings }, ...values);
    };

    return {
        useLingui: () => {
            return { i18n: { _: (value: string) => value }, t };
        },
    };
});

vi.mock("@tanstack/react-router", () => {
    return {
        useCanGoBack: () => true,
        useNavigate: () => vi.fn(),
        useRouter: () => {
            return { history: { back: shell.back, forward: vi.fn() } };
        },
    };
});

vi.mock("@/lib/native/bridge", () => {
    return { getAddProjectBridge: () => undefined, isNativeShell: () => shell.isNative };
});

vi.mock("@/assets/logo/neore.svg?react", () => {
    return { default: () => <svg data-testid="logo" /> };
});

// Chat | Code reads the router and the code-mode flag; the bar only has to place it.
vi.mock("@/features/layout/components/workspace-switch", () => {
    return { default: () => <nav aria-label="Workspace" /> };
});

vi.mock("@/features/chat/group/create-group-chat-button", () => {
    return { default: () => null };
});

vi.mock("@/features/chat/tags/thread-categories", () => {
    return { THREAD_CATEGORY_LABELS: {} };
});

vi.mock("@/features/chat/tags/use-thread-tags", () => {
    return { useThreadTags: () => [] };
});

vi.mock("@/lib/lunora/crpc", () => {
    return { useCRPCClient: () => {} };
});

// Whose past searches the field offers: nobody's here (`search-bar.render.test.tsx` covers them).
vi.mock("@/features/chat/thread-list/hooks/use-thread-list-cache", () => {
    return { useCacheUserId: () => undefined };
});

vi.mock("@/features/admin/hooks/use-is-impersonating", () => {
    return { useImpersonating: () => false };
});

// The thread list's header (the phone sheet's search) reads the organizations; here there are none.
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthActiveOrganization: () => {
            return { data: undefined };
        },
        useAuthOrganizationList: () => {
            return { data: [] };
        },
    };
});

vi.mock("@/features/chat/shared/use-shared-threads", () => {
    return {
        useSharedView: () => {
            sharedViewReads.count += 1;

            return sharedView;
        },
    };
});

const { SidebarProvider, useSidebar } = await import("@neore/ui/components/sidebar");
const { default: ThreadListDock } = await import("@/features/chat/thread-list/thread-list-dock");
const { useThreadListUIStore } = await import("@/features/chat/thread-list/stores/thread-list-ui-store");
const { default: ThreadListHeader } = await import("@/features/chat/thread-list/thread-list-header");
const { default: ShellTopBar } = await import("./shell-top-bar");

/** Reports whether the thread list is open, as the sidebar's own state says. */
const OpenProbe = () => {
    const { isOpen } = useSidebar("left");

    return <output data-testid="list-state">{isOpen ? "open" : "folded"}</output>;
};

const renderShell = (isOpen: boolean, extra?: ReactNode) =>
    render(
        <SidebarProvider defaultOpen={isOpen ? ["left"] : []} sidebarNames={["left"]}>
            <ShellTopBar />
            <ThreadListHeader />
            <ThreadListDock />
            <OpenProbe />
            {extra}
        </SidebarProvider>,
    );

describe("ShellTopBar", () => {
    beforeEach(() => {
        sharedView.isShared = false;
        viewport.isMobile = false;
        shell.isNative = false;
        localStorage.clear();
        useThreadListUIStore.getState().reset();
        vi.stubGlobal("matchMedia", (query: string) => {
            return {
                addEventListener: vi.fn(),
                addListener: vi.fn(),
                matches: viewport.isMobile,
                media: query,
                removeEventListener: vi.fn(),
                removeListener: vi.fn(),
            };
        });
        vi.stubGlobal(
            "ResizeObserver",
            class {
                disconnect = vi.fn();

                observe = vi.fn();

                unobserve = vi.fn();
            },
        );
    });

    afterEach(() => {
        cleanup();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it.each([true, false])(
        "has exactly one search field in the shell (the bar, the thread list's header and dock included), with the thread list open: %s",
        (isOpen) => {
            const { container } = renderShell(isOpen);

            // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access -- the shortcut finds the field by this attribute
            expect(container.querySelectorAll("[data-search-input]")).toHaveLength(1);
            expect(screen.getAllByRole("combobox")).toHaveLength(1);
            expect(screen.getByRole("banner").contains(screen.getByRole("combobox"))).toBe(true);
        },
    );

    it("has exactly one search field on a phone too: the sheet's, not the bar's", () => {
        viewport.isMobile = true;
        const { container } = renderShell(true);

        // eslint-disable-next-line testing-library/no-container, testing-library/no-node-access -- the shortcut finds the field by this attribute
        expect(container.querySelectorAll("[data-search-input]")).toHaveLength(1);
        expect(screen.queryByRole("banner")).toBeNull();
    });

    it("writes the thread list's own query and search type", () => {
        renderShell(true);

        fireEvent.change(screen.getByRole("combobox"), { target: { value: "budget" } });

        expect(useThreadListUIStore.getState().searchQuery).toBe("budget");

        fireEvent.click(screen.getByRole("button", { name: "Messages" }));

        expect(useThreadListUIStore.getState().searchType).toBe("messages");
        expect(screen.getByRole("combobox", { name: "Search message content" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "Messages" }).getAttribute("aria-pressed")).toBe("true");
        expect(screen.getByRole("button", { name: "Threads" }).getAttribute("aria-pressed")).toBe("false");
    });

    it("opens a folded thread list as the person types, where the results show, and not before", () => {
        renderShell(false);

        expect(screen.getByTestId("list-state").textContent).toBe("folded");

        fireEvent.change(screen.getByRole("combobox"), { target: { value: "" } });

        expect(screen.getByTestId("list-state").textContent).toBe("folded");

        fireEvent.change(screen.getByRole("combobox"), { target: { value: "b" } });

        expect(screen.getByTestId("list-state").textContent).toBe("open");
    });

    it("turns Messages off in the Shared view, which searches titles and owners only, and shows Threads as the pressed one", () => {
        sharedView.isShared = true;
        act(() => {
            useThreadListUIStore.getState().setSearchType("messages");
        });
        renderShell(true);

        const messages = screen.getByRole("button", { name: "Messages" });

        expect((messages as HTMLButtonElement).disabled).toBe(true);
        expect(screen.getByRole("button", { name: "Threads" }).getAttribute("aria-pressed")).toBe("true");
        expect(screen.getByRole("combobox", { name: "Search shared chats by title or owner" })).toBeTruthy();
        // Mine's choice is kept for when the person comes back.
        expect(useThreadListUIStore.getState().searchType).toBe("messages");
    });

    it("prints the Focus Search keys the way the platform does", () => {
        vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
        renderShell(true);

        expect(screen.getByText("⌘⇧F")).toBeTruthy();

        cleanup();
        vi.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
        renderShell(true);

        expect(screen.getByText("Ctrl Shift F")).toBeTruthy();
    });

    it("is not mounted on a phone, whose sheet carries the search", () => {
        viewport.isMobile = true;
        renderShell(true);

        expect(screen.queryByRole("banner")).toBeNull();
    });

    it("starts no shared-chat read on a phone, where the closed sheet shows nothing", () => {
        viewport.isMobile = true;
        sharedViewReads.count = 0;
        render(
            <SidebarProvider defaultOpen={[]} sidebarNames={["left"]}>
                <ShellTopBar />
            </SidebarProvider>,
        );

        expect(sharedViewReads.count).toBe(0);
    });

    it("has no Back and Forward on the web, and the logo is there", () => {
        renderShell(true);

        expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
        expect(screen.getByTestId("logo")).toBeTruthy();
    });

    it("carries Back and Forward in the desktop shell, in the logo's place, as the window has no browser chrome", async () => {
        shell.isNative = true;
        renderShell(true);

        fireEvent.click(await screen.findByRole("button", { name: "Back" }));

        expect(shell.back).toHaveBeenCalledTimes(1);
        expect(screen.getByRole("button", { name: "Forward" })).toBeTruthy();
        expect(screen.queryByTestId("logo")).toBeNull();
    });
});
