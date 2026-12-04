/**
 * The new chat's context row: where it runs (a paired computer starts a host chat), "Add to task" (opens the task form with the
 * draft, and leaves the draft in the composer), and who sees the chips.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { useModelStore } from "@/features/chat/core/stores/model-store";

import ComposerContext from "./composer-context";

// Unit tests do not compile the Lingui macros.
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

const NOW = 1_000_000_000_000;
const NONE_ONLINE = /No paired computer is online/u;
const START_CLAUDE = /Start Claude Code/u;

const state = vi.hoisted(() => {
    return {
        devices: [] as object[] | undefined,
        isAnonymous: false,
        navigate: vi.fn(),
        repos: [] as object[],
        start: vi.fn(),
    };
});

vi.mock("@tanstack/react-query", () => {
    return {
        skipToken: Symbol("skipToken"),
        useMutation: () => {
            return { isPending: false, mutate: state.start };
        },
        useQuery: () => {
            return { data: state.devices };
        },
        useQueryClient: () => {
            return { fetchQuery: async () => state.repos };
        },
    };
});
vi.mock("@tanstack/react-router", () => {
    return { useNavigate: () => state.navigate };
});
vi.mock("sonner", () => {
    return { toast: { error: vi.fn() } };
});

const option = () => {
    return {
        queryOptions: () => {
            return {};
        },
        mutationOptions: () => {
            return {};
        },
    };
};

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                acp: { remote: { startHostSession: option() } },
                chat: { functions: { getThread: option() } },
                devices: { functions: { listDevices: option() } },
                projects: { functions: { listProjectRepos: option() } },
            };
        },
    };
});

vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatThread: () => {
            return { isNewThread: true, thread: undefined, threadId: undefined };
        },
    };
});
vi.mock("@/features/auth/hooks/use-is-anonymous", () => {
    return {
        default: () => {
            return { isAnonymous: state.isAnonymous };
        },
    };
});
vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUserSettings: () => {
            return { data: {} };
        },
    };
});
vi.mock("./composer-project-hint", () => {
    return { default: () => <button type="button">File in Billing</button> };
});
vi.mock("@/features/tasks/components/draft-task-dialog", () => {
    return {
        default: ({ prefill }: { prefill: { instructions: string; projectId?: string; repoUrl?: string } }) => (
            <div role="dialog">
                <p>{`instructions:${prefill.instructions}`}</p>
                <p>{`project:${prefill.projectId}`}</p>
                <p>{`repo:${prefill.repoUrl}`}</p>
            </div>
        ),
    };
});

const mac = {
    _id: "d1",
    acpOffers: [{ agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "neore" }],
    lastSeenAt: NOW,
    name: "Studio Mac",
};

beforeEach(() => {
    // The menu's positioning needs a constructible observer; the setup's mock is an arrow function.
    vi.stubGlobal(
        "ResizeObserver",
        class {
            disconnect = vi.fn();

            observe = vi.fn();

            unobserve = vi.fn();
        },
    );
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    state.devices = [mac];
    state.isAnonymous = false;
    state.navigate.mockReset();
    state.repos = [];
    state.start.mockReset();
    useModelStore.setState({ pendingSettings: { projectId: "p1" } as never });
    useChatUIStore.setState({ composerText: "" });
});

const openMenu = async () => fireEvent.click(await screen.findByRole("button", { name: "Where it runs: Cloud" }));

describe("new chat context row", () => {
    it("shows the project, where it runs and Add to task", async () => {
        render(<ComposerContext busy={false} textMode />);
        await screen.findByRole("button", { name: "Where it runs: Cloud" });

        expect(screen.getByRole("group", { name: "Context" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "File in Billing" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "Where it runs: Cloud" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "Add to task" })).toBeTruthy();
    });

    it("leaves the account-only chips out for an anonymous visitor", () => {
        state.isAnonymous = true;
        render(<ComposerContext busy={false} textMode />);

        expect(screen.queryByRole("button", { name: "Add to task" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Where it runs: Cloud" })).toBeNull();
    });

    it("lists Cloud as the checked default and an online computer's agent", async () => {
        render(<ComposerContext busy={false} textMode />);
        await openMenu();

        const cloud = await screen.findByRole("menuitemcheckbox", { name: "Cloud" });

        expect(cloud.getAttribute("aria-checked")).toBe("true");
        expect(screen.getByRole("menuitem", { name: "Start Claude Code in neore" })).toBeTruthy();
    });

    it("does not list a computer that is offline", async () => {
        state.devices = [{ ...mac, lastSeenAt: NOW - 10 * 60_000 }];
        render(<ComposerContext busy={false} textMode />);
        await openMenu();

        expect(await screen.findByText(NONE_ONLINE)).toBeTruthy();
        expect(screen.queryByRole("menuitem", { name: START_CLAUDE })).toBeNull();
    });

    it("starts a host chat on the chosen computer, in the chosen project, and opens it", async () => {
        state.start.mockImplementation((_input: unknown, options: { onSuccess: (result: { threadId: string }) => void }) =>
            options.onSuccess({ threadId: "t9" }),
        );
        render(<ComposerContext busy={false} textMode />);
        await openMenu();
        fireEvent.click(await screen.findByRole("menuitem", { name: "Start Claude Code in neore" }));

        expect(state.start).toHaveBeenCalledWith(
            expect.objectContaining({ agentKey: "claude", deviceId: "d1", folderId: "f1", projectId: "p1" }),
            expect.anything(),
        );
        expect(state.navigate).toHaveBeenCalledWith({ params: { threadId: "t9" }, to: "/chat/$threadId" });
    });

    it("disables a computer limited to other projects", async () => {
        state.devices = [{ ...mac, projectIds: ["p2"] }];
        render(<ComposerContext busy={false} textMode />);
        await openMenu();

        const item = await screen.findByRole("menuitem", { name: "Start Claude Code in neore" });

        expect(item.getAttribute("aria-disabled")).toBe("true");
    });

    it("opens the task form with the draft, project and repository, and keeps the draft", async () => {
        state.repos = [{ defaultBranch: "main", id: "r1", isDefault: true, revision: 1, url: "https://github.com/acme/neore" }];
        useChatUIStore.setState({ composerText: "Fix the flaky upload test\nit fails on CI" });
        render(<ComposerContext busy={false} textMode />);
        fireEvent.click(screen.getByRole("button", { name: "Add to task" }));

        const dialog = await screen.findByRole("dialog");

        expect(dialog.textContent).toContain("instructions:Fix the flaky upload test\nit fails on CI");
        expect(await screen.findByText("project:p1")).toBeTruthy();
        expect(screen.getByText("repo:https://github.com/acme/neore")).toBeTruthy();
        expect(useChatUIStore.getState().composerText).toBe("Fix the flaky upload test\nit fails on CI");
    });
});
