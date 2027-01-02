// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useAsideStore } from "@/features/chat/aside/aside-store";
import { turnDiffChannel } from "@/features/chat/thread/turn-diff-request";

import ThreadContext from "./thread-context";

/** What the server answers, by query; a missing name answers `null`, as a read that is not the caller's does. */
const server = vi.hoisted(() => new Map<string, unknown>());
const chat = vi.hoisted(() => {
    return { editing: null as string | null, messages: [] as unknown[] };
});
const sidebar = vi.hoisted(() => {
    return { isMobile: false, setState: vi.fn() };
});
const setTab = vi.hoisted(() => vi.fn());
const shell = vi.hoisted(() => {
    return { status: undefined as unknown };
});

const interpolate = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

vi.mock("@lingui/react/macro", () => {
    return {
        Plural: ({ one, other, value }: { one: string; other: string; value: number }) => <>{(value === 1 ? one : other).replace("#", () => String(value))}</>,
        useLingui: () => {
            return { i18n: { locale: "en" }, t: interpolate };
        },
    };
});
vi.mock("@neore/client-runtime", () => {
    return { useUnlockProof: () => undefined };
});
vi.mock("@/lib/lunora/crpc", () => {
    const query = (name: string) => {
        return {
            queryOptions: (args: unknown) => {
                return { enabled: typeof args !== "symbol", queryFn: () => server.get(name) ?? null, queryKey: [name] };
            },
        };
    };

    return {
        useCRPC: () => {
            return {
                acp: { functions: { getHostSession: query("hostSession") } },
                chat: { sharing: { getThreadAccess: query("access") } },
                devices: { functions: { listDevices: query("devices") } },
                source_control: {
                    issue_threads: {
                        listForThread: query("issues"),
                        removeLink: {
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
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: "u1" } } };
        },
    };
});
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatMessages: () => {
            return { messages: chat.messages };
        },
    };
});
vi.mock("@/features/chat/core/stores/chat-ui-store", () => {
    return { useChatUIStore: (select: (state: unknown) => unknown) => select({ editingMessageId: chat.editing, setActiveRightSidebarTab: setTab }) };
});
vi.mock("@neore/ui/components/sidebar", () => {
    return { useSidebar: () => sidebar };
});
// Its own row, with its own words and reads: `helper-agents-row.render.test.tsx`. Here only its place counts.
vi.mock("@/features/chat/sidebar/helper-agents-row", () => {
    return { default: () => <span>helper agents</span> };
});
vi.mock("@/lib/native/device-bridge", () => {
    return { getNativeDeviceStatus: async () => shell.status };
});
vi.mock("@/components/model-picker/utilities", () => {
    return { formatTokenCount: String };
});
vi.mock("@/features/chat/core/hooks/use-thread-usage", () => {
    return { default: () => undefined };
});
vi.mock("@/features/chat/goal/use-thread-goal", () => {
    return { useThreadGoal: () => null };
});
vi.mock("@/features/chat/thread/composer-permission-mode", () => {
    return { useShownPermissionMode: () => undefined };
});
vi.mock("@/features/chat/host/host-guidance", () => {
    return { default: () => <span>told to the agent</span> };
});
vi.mock("@/features/develop/components/thread-pull-requests", () => {
    return { default: () => <span>linked pull requests</span> };
});
vi.mock("@/features/chat/sidebar/keep-after-merge", () => {
    return { default: () => null };
});
vi.mock("@/features/projects/hooks/use-projects", () => {
    return { useProject: () => undefined };
});
vi.mock("@/hooks/use-cached-model-name", () => {
    return { default: () => undefined };
});

const SESSION = {
    agentKey: "claude",
    agentLabel: "Claude Code",
    deviceId: "d1",
    folderLabel: "~/work/app",
    status: "idle",
    worktree: { branch: "billing/round-once", state: "active" },
};

const reply = (id: string, files: { added: number; path: string; removed: number }[], patch: unknown = "diff") => {
    return { hostChanges: { files, patch }, id, role: "assistant" };
};

const REPLIES = [
    reply("m1", [{ added: 40, path: "a.ts", removed: 30 }]),
    { id: "m2", role: "user" },
    reply("m3", [
        { added: 7, path: "a.ts", removed: 2 },
        { added: 4, path: "b.ts", removed: 0 },
    ]),
    { id: "m4", role: "assistant" },
];

const QUOTA = {
    agentKey: "claude",
    agentLabel: "Claude Code",
    at: 1,
    id: '[null,"claude"]',
    pools: [
        {
            id: "plan",
            meters: [
                { id: "five_hour", usedPercent: 38 },
                { id: "seven_day", usedPercent: 19 },
            ],
        },
    ],
};

const inDesktopApp = () => {
    const page = globalThis as { neoreNative?: unknown };

    page.neoreNative = {
        agentQuotas: async () => [QUOTA],
        capabilities: ["agent-quotas"],
        notify: async () => {},
        onCompose: () => () => {},
        takePendingCompose: async () => undefined,
    };
};

const ask = (count: number) => {
    for (let index = 1; index <= count; index += 1) {
        useAsideStore.getState().add("t1", { id: `q${String(index)}`, question: `Question ${String(index)}?`, status: "pending" });
    }
};

const HOST_THREAD = { runner: "host" };

const renderPanel = (thread: { runner?: string } = HOST_THREAD, extra?: ReactNode) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
        <QueryClientProvider client={client}>
            <ThreadContext thread={thread} threadId="t1" />
            {extra}
        </QueryClientProvider>,
    );

    /** Every read the panel started has answered: what is absent now stays absent. */
    return { settled: async () => await waitFor(() => expect(client.isFetching()).toBe(0)) };
};

const asOwner = (session: unknown = SESSION) => {
    server.set("hostSession", session);
    server.set("access", { isOwner: true });
};

/** What the whole box says, in reading order. */
const boxText = () => screen.getByRole("region", { name: "Context" }).textContent ?? "";

beforeEach(() => {
    sidebar.isMobile = false;
    server.clear();
    server.set("devices", []);
    server.set("issues", []);
    chat.editing = null;
    chat.messages = REPLIES;
    shell.status = { deviceId: "d1", hosts: [], platform: "linux" };
    useAsideStore.setState({ byThread: {} });
});

afterEach(() => {
    delete (globalThis as { neoreNative?: unknown }).neoreNative;
    turnDiffChannel.store.getState().take();
    vi.clearAllMocks();
});

describe("the rows of a coding agent's chat in the details panel", () => {
    it("stand in the order a person reads them", async () => {
        inDesktopApp();
        ask(1);
        asOwner();
        renderPanel();

        await screen.findByText("Left on your agent's plan");

        const labels = [
            "Computer",
            "Branch",
            "Latest changes",
            "Pull requests",
            "helper agents",
            "Side questions",
            "Left on your agent's plan",
            "Told to the agent",
        ];
        const places = labels.map((label) => boxText().indexOf(label));

        expect(places).not.toContain(-1);
        expect(places).toStrictEqual(places.toSorted((a, b) => a - b));
    });

    it.each([
        ["a reader the chat is shared with", { isOwner: false }],
        ["an organization reader", { isOwner: false, via: "organization" }],
    ])("are not drawn for %s, whatever the page holds", async (_who, access) => {
        inDesktopApp();
        ask(1);
        // The server answers a host session to the owner alone.
        server.set("access", access);
        const { settled } = renderPanel();

        await settled();

        for (const label of ["Computer", "Branch", "Latest changes", "Side questions", "Left on your agent's plan", "Told to the agent"]) {
            expect(screen.queryByText(label)).toBeNull();
        }

        expect(screen.queryByText("billing/round-once")).toBeNull();
    });

    it("are not drawn in a cloud chat", async () => {
        inDesktopApp();
        ask(1);
        asOwner();
        renderPanel({});

        await screen.findByText("linked pull requests");

        for (const label of ["Branch", "Latest changes", "Side questions", "Left on your agent's plan"]) {
            expect(screen.queryByText(label)).toBeNull();
        }
    });

    it("are left out when there is nothing to say", async () => {
        chat.messages = [{ id: "m1", role: "user" }];
        asOwner({ ...SESSION, worktree: undefined });
        renderPanel();

        await screen.findByText("Computer");

        for (const label of ["Branch", "Latest changes", "Side questions", "Left on your agent's plan"]) {
            expect(screen.queryByText(label)).toBeNull();
        }
    });
});

describe("the Branch row", () => {
    it("names the branch of the chat's own copy, and the popup has the whole of it", async () => {
        const user = userEvent.setup();

        asOwner();
        renderPanel();

        const branch = await screen.findByRole("button", { name: "billing/round-once" });

        expect(screen.getByText("Its own copy of the folder")).toBeTruthy();

        await user.click(branch);

        await expect(screen.findByTestId("worktree-branch")).resolves.toHaveProperty("textContent", "billing/round-once");
    });

    it.each([
        ["kept", "This worktree was kept"],
        ["removed", "This chat's worktree was removed"],
    ])("says in the header's words that the worktree was %s", async (state, words) => {
        asOwner({ ...SESSION, worktree: { branch: "billing/round-once", state } });
        renderPanel();

        await screen.findByText("Branch");

        expect(screen.getByText(words)).toBeTruthy();
        expect(screen.queryByText("Its own copy of the folder")).toBeNull();
    });

    it.each([
        ["failed", { branch: "billing/round-once", state: "failed" }],
        ["not made yet", {}],
        ["not reported yet", { branch: "billing/round-once" }],
    ])("is not drawn while the worktree is %s", async (_state, worktree) => {
        asOwner({ ...SESSION, worktree });
        renderPanel();

        await screen.findByText("Computer");

        expect(screen.queryByText("Branch")).toBeNull();
    });
});

describe("the Latest changes row", () => {
    it("shows what the newest reply that wrote anything changed, never a sum over the chat", async () => {
        asOwner();
        renderPanel();

        await screen.findByText("Latest changes");

        expect(boxText()).toContain("Latest changes2 files +11 −2");
    });

    it("asks that reply to open its diff", async () => {
        const user = userEvent.setup();
        const opened = vi.fn();

        asOwner();
        renderPanel();

        await user.click(await screen.findByRole("button", { name: "Open diff" }));
        turnDiffChannel.consume(opened)();

        expect(opened).toHaveBeenCalledWith({ messageId: "m3" });
    });

    it("offers no diff while that reply is edited, when nothing on the page could open it", async () => {
        chat.editing = "m3";
        asOwner();
        renderPanel();

        await screen.findByText("Latest changes");

        expect(screen.queryByRole("button", { name: "Open diff" })).toBeNull();
    });

    it("offers no diff that was too large to keep", async () => {
        chat.messages = [reply("m1", [{ added: 1, path: "a.ts", removed: 0 }], { tooLarge: true })];
        asOwner();
        renderPanel();

        await screen.findByText("Latest changes");

        expect(screen.queryByRole("button", { name: "Open diff" })).toBeNull();
    });
});

describe("the Side questions row", () => {
    it("opens the Ask tab on the question that was picked", async () => {
        const user = userEvent.setup();

        ask(5);
        asOwner();
        renderPanel(HOST_THREAD, <li aria-label="The fourth question" data-aside-entry-id="q4" tabIndex={-1} />);

        await screen.findByText("Side questions");

        // The newest three; the tab has them all.
        expect(screen.queryByRole("button", { name: "Question 2?" })).toBeNull();
        expect(screen.getByRole("button", { name: "Show all (5)" })).toBeTruthy();

        await user.click(screen.getByRole("button", { name: "Question 4?" }));

        expect(setTab).toHaveBeenCalledWith("aside");
        // Not the sheet of a phone as well, which would come up once the window is narrow.
        expect(sidebar.setState).toHaveBeenCalledWith({ isOpen: true });
        await waitFor(() => expect(screen.getByRole("listitem", { name: "The fourth question" }).matches(":focus")).toBe(true));
    });
});

describe("a side question on a phone", () => {
    it("opens the sheet, and leaves the column of a wide window as it was", async () => {
        sidebar.isMobile = true;
        ask(1);
        asOwner();
        renderPanel(HOST_THREAD);

        await userEvent.setup().click(await screen.findByRole("button", { name: "Question 1?" }));

        expect(sidebar.setState).toHaveBeenLastCalledWith({ isMobileOpen: true });
    });
});

describe("the plan row", () => {
    it("shows what is left as two bars that say their value", async () => {
        inDesktopApp();
        asOwner();
        renderPanel();

        const session = await screen.findByRole("meter", { name: "Session" });

        expect(session.getAttribute("aria-valuetext")).toBe("62% left");
        expect(screen.getByRole("meter", { name: "Week" }).getAttribute("aria-valuetext")).toBe("81% left");
    });

    it("is not drawn for an agent that runs on a computer this app does not speak for", async () => {
        inDesktopApp();
        shell.status = { deviceId: "another", hosts: [], platform: "linux" };
        asOwner();
        const { settled } = renderPanel();

        await screen.findByText("Computer");
        await settled();

        expect(screen.queryByRole("meter")).toBeNull();
    });

    it("is not drawn in a browser", async () => {
        asOwner();
        const { settled } = renderPanel();

        await screen.findByText("Computer");
        await settled();

        expect(screen.queryByRole("meter")).toBeNull();
    });
});
