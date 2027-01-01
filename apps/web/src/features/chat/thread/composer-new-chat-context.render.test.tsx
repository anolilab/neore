/**
 * The new chat's context row: where it runs (a paired computer starts a host chat), "Add to task" (opens the task form with the
 * draft, and leaves the draft in the composer), and who sees the chips.
 */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { FC } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { useModelStore } from "@/features/chat/core/stores/model-store";
import { useFanOutStore } from "@/features/chat/fan-out/fan-out-store";
import { isWorkerDraftTyped, peekWorkerDraft, saveWorkerDraft, workerDraftFrom } from "@/features/chat/split/composer-drafts";

import ComposerPlace, { ComposerNewChatActions } from "./composer-context";
import ComposerOptionsOverflow from "./composer-options-overflow";
import { useDraftTaskStore } from "./draft-task-store";

// Unit tests do not compile the Lingui macros.
// The start refusal text is made of messages (`msg`), which unit tests do not compile: a message keeps its text as its id.
vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray, ...values: unknown[]) => {
            return { id: String.raw({ raw: strings }, ...values) };
        },
    };
});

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
// The menu's clock refresh (`CLOCK_REFRESH_MS` in the component).
const CLOCK_REFRESH_MS = 15_000;
const NONE_ONLINE = /No paired computer is online/u;
const NO_AGENT = /No coding agent is approved on your online computers/u;
const START_CLAUDE = /Start Claude Code/u;

const state = vi.hoisted(() => {
    return {
        devices: [] as object[] | undefined,
        devicesError: false,
        fetching: false,
        projectArgs: undefined as unknown,
        focusBy: new Map<string, { current: HTMLElement | null } | undefined>(),
        finalFocus: undefined as { current: HTMLElement | null } | undefined,
        projectGate: undefined as Promise<void> | undefined,
        settingsError: false,
        settings: { newChatsTemporary: false } as { newChatsTemporary: boolean } | undefined,
        userId: "me" as string | undefined,
        isAnonymous: false,
        sessionUnknown: false,
        navigate: vi.fn(),
        project: { _id: "p1", userId: "me" } as { _id: string; userId?: string } | null,
        repos: [] as object[],
        online: true,
        startOptions: undefined as unknown[] | undefined,
        queryKeys: [] as string[],
        /** The device-list reads that were started (an enabled query), by the last part of their key. */
        reads: new Set<string>(),
        lastQuery: undefined as { enabled?: boolean; queryKey?: unknown[]; refetchInterval?: unknown } | undefined,
        reposFail: false,
        reposGate: undefined as Promise<void> | undefined,
        reposAccessLost: false,
        reposOnlyFail: false,
        toastError: vi.fn(),
        start: vi.fn(),
    };
});

vi.mock("@tanstack/react-query", () => {
    return {
        onlineManager: { isOnline: () => state.online },
        skipToken: Symbol("skipToken"),
        useMutation: () => {
            return { isPending: false, mutateAsync: state.start };
        },
        useQuery: (options: unknown) => {
            if ((options as { enabled?: boolean }).enabled) {
                state.reads.add(JSON.stringify((options as { queryKey?: unknown[] }).queryKey?.at(-1)));
            }

            state.queryKeys.push(JSON.stringify((options as { queryKey?: unknown[] }).queryKey?.at(-1)));
            state.lastQuery = options as { enabled?: boolean; queryKey?: unknown[]; refetchInterval?: unknown };

            return { data: state.devices, isError: state.devicesError, isFetching: state.fetching };
        },
        useQueryClient: () => {
            return {
                fetchQuery: async (options: { args?: unknown; kind?: string }) => {
                    if (options.kind === "project") {
                        state.projectArgs = options.args;
                        await state.projectGate;

                        return state.reposFail ? Promise.reject(new Error("Project not found")) : state.project;
                    }

                    if (state.reposAccessLost) {
                        throw Object.assign(new Error("Project not found"), { code: "NOT_FOUND" });
                    }

                    await state.reposGate;

                    if (state.reposFail || state.reposOnlyFail) {
                        throw new Error("Project not found");
                    }

                    return state.repos;
                },
            };
        },
    };
});
vi.mock("@tanstack/react-router", () => {
    return { useNavigate: () => state.navigate };
});
vi.mock("sonner", () => {
    return { toast: { error: state.toastError } };
});

const option = (kind?: string) => {
    return {
        queryOptions: (args?: unknown) => {
            return { args, kind, queryKey: ["mock", kind ?? "none"] };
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
                acp: {
                    remote: {
                        startHostSession: {
                            mutationOptions: (...args: unknown[]) => {
                                state.startOptions = args;

                                return {};
                            },
                        },
                    },
                },
                chat: { functions: { getThread: option() } },
                devices: { functions: { listDevices: option() } },
                projects: { functions: { getProject: option("project"), listProjectRepos: option("repos") } },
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
vi.mock("@/lib/auth/current-user", () => {
    return { currentUserId: () => state.userId };
});
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: state.userId === undefined ? undefined : { user: { id: state.userId } } };
        },
    };
});
vi.mock("@/features/auth/hooks/use-is-anonymous", () => {
    return {
        default: () => {
            return { isAnonymous: state.isAnonymous, user: state.sessionUnknown ? undefined : { isAnonymous: state.isAnonymous } };
        },
    };
});
vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUserSettings: () => {
            return { data: state.settings, isError: state.settingsError };
        },
    };
});
vi.mock("./composer-project-hint", () => {
    return { default: () => <button type="button">File in Billing</button> };
});
vi.mock("@/features/tasks/components/draft-task-dialog", () => {
    return {
        default: ({
            finalFocus,
            notice,
            prefill,
        }: {
            finalFocus?: { current: HTMLElement | null };
            notice?: string;
            prefill: { branch?: string; instructions: string; projectId?: string; repoUrl?: string };
        }) => {
            state.finalFocus = finalFocus;
            state.focusBy.set(prefill.instructions, finalFocus);

            return (
                <div role="dialog">
                    <p>{`instructions:${prefill.instructions}`}</p>
                    <p>{`project:${prefill.projectId}`}</p>
                    <p>{`repo:${prefill.repoUrl}`}</p>
                    <p>{`branch:${prefill.branch}`}</p>
                    <p>{`notice:${notice}`}</p>
                </div>
            );
        },
    };
});

const mac = {
    _id: "d1",
    acpOffers: [{ agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "neore" }],
    lastSeenAt: NOW,
    name: "Studio Mac",
};

// The row loads the computer menu lazily; loading it up front keeps the first test from racing the chunk's import under load.
beforeAll(async () => {
    await import("./composer-runs-on");
});

afterEach(() => {
    vi.useRealTimers();
});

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
    state.sessionUnknown = false;
    state.navigate.mockReset();
    state.settings = { newChatsTemporary: false };
    state.settingsError = false;
    state.devicesError = false;
    state.fetching = false;
    state.projectGate = undefined;
    state.userId = "me";
    state.focusBy.clear();
    useDraftTaskStore.setState({ entries: {} });
    state.project = { _id: "p1", userId: "me" };
    state.repos = [];
    state.reposFail = false;
    state.reposGate = undefined;
    state.reposOnlyFail = false;
    state.reposAccessLost = false;

    for (const id of ["t7", "t8", "t9"]) {
        saveWorkerDraft(id, "");
    }

    state.lastQuery = undefined;
    state.online = true;
    state.queryKeys = [];
    state.reads = new Set();
    state.toastError.mockReset();
    state.start.mockReset();
    useModelStore.setState({ pendingSettings: { projectId: "p1" } as never });
    useChatUIStore.setState({ composerText: "" });
});

/** Lets the promises a click started (the mocked start, the repository read) settle, inside `act`. */
const flush = async () => {
    // eslint-disable-next-line testing-library/no-unnecessary-act -- drains the microtasks a click started; there is nothing else to run in it
    await act(async () => {});
};

const openMenu = async () => fireEvent.click(await screen.findByRole("button", { name: "Where it runs: Cloud" }));

/** The two places a new chat's context shows in: under the tray, and in the More menu. */
const ComposerContext: FC<{ busy: boolean; textMode: boolean }> = (props) => (
    <>
        <ComposerPlace {...props} />
        <ComposerNewChatActions {...props} />
    </>
);

describe("new chat context row", () => {
    it("shows the project, where it runs and Add to task", async () => {
        render(<ComposerContext busy={false} textMode />);
        // The first look at it also loads its chunk, which a busy runner can hold back for more than the default second.
        await screen.findByRole("button", { name: "Where it runs: Cloud" }, { timeout: 10_000 });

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

    it("leaves the account-only chips out while the session is unknown", () => {
        state.sessionUnknown = true;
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

    it("offers a choice of several agents, says when it is made, and Cloud ends it", async () => {
        const user = userEvent.setup();

        useFanOutStore.setState({ isPicking: false, pick: undefined });
        render(<ComposerContext busy={false} textMode />);
        await user.click(await screen.findByRole("button", { name: "Where it runs: Cloud" }));
        await user.click(await screen.findByRole("menuitem", { name: "Several agents…" }));

        expect(useFanOutStore.getState().isPicking).toBe(true);
        expect(state.start).not.toHaveBeenCalled();

        act(() =>
            useFanOutStore.setState({
                isPicking: false,
                pick: {
                    account: { epoch: useDraftTaskStore.getState().epoch, userId: "me" },
                    agents: [],
                    deviceId: "d1",
                    deviceName: "",
                    folderId: "f1",
                    folderLabel: "",
                },
            }),
        );

        const chosen = await screen.findByRole("button", { name: "Where it runs: Several agents" });

        act(() => useFanOutStore.setState({ active: { agentLabel: "Codex", at: 1, of: 2 } }));
        expect(chosen.hasAttribute("disabled")).toBe(true);
        act(() => useFanOutStore.setState({ active: undefined }));

        await user.click(chosen);
        await user.click(await screen.findByRole("menuitemcheckbox", { name: "Cloud" }));

        expect(useFanOutStore.getState().pick).toBeUndefined();
    });

    it("does not list a computer that is offline", async () => {
        state.devices = [{ ...mac, lastSeenAt: NOW - 10 * 60_000 }];
        render(<ComposerContext busy={false} textMode />);
        await openMenu();

        expect(await screen.findByText(NONE_ONLINE, { selector: "p" })).toBeTruthy();
        expect(screen.queryByRole("menuitem", { name: START_CLAUDE })).toBeNull();
    });

    it("asks for an agent approval, not a pairing, when an online computer has no coding agent", async () => {
        state.devices = [{ ...mac, acpOffers: [] }];
        render(<ComposerContext busy={false} textMode />);
        await openMenu();

        expect(await screen.findByText(NO_AGENT, { selector: "p" })).toBeTruthy();
        expect(screen.queryByText(NONE_ONLINE, { selector: "p" })).toBeNull();
    });

    it("starts a host chat on the chosen computer, in the chosen project, and opens it", async () => {
        const user = userEvent.setup();

        state.start.mockResolvedValue({ started: true, threadId: "t9" });
        render(<ComposerContext busy={false} textMode />);
        await openMenu();
        await user.click(await screen.findByRole("menuitem", { name: "Start Claude Code in neore" }));

        await flush();
        expect(state.navigate).toHaveBeenCalledWith({ params: { threadId: "t9" }, to: "/chat/$threadId" });
        expect(state.start).toHaveBeenCalledWith(expect.objectContaining({ agentKey: "claude", deviceId: "d1", folderId: "f1", projectId: "p1" }));
    });

    it("still opens the chat when the row unmounts while the start is in flight", async () => {
        const user = userEvent.setup();

        let finish: (value: { started: boolean; threadId: string }) => void = () => {};

        state.start.mockReturnValue(
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this project's TypeScript lib
            new Promise((resolve) => {
                finish = resolve;
            }),
        );

        const { unmount } = render(<ComposerContext busy={false} textMode />);

        await openMenu();
        await user.click(await screen.findByRole("menuitem", { name: "Start Claude Code in neore" }));
        unmount();
        await act(async () => {
            finish({ started: true, threadId: "t9" });
        });
        expect(state.navigate).toHaveBeenCalledWith({ params: { threadId: "t9" }, to: "/chat/$threadId" });
    });

    it("shows the server's refusal as an error", async () => {
        const user = userEvent.setup();

        state.start.mockRejectedValue(new Error("That computer is not online."));
        render(<ComposerContext busy={false} textMode />);
        await openMenu();
        await user.click(await screen.findByRole("menuitem", { name: "Start Claude Code in neore" }));

        await flush();
        expect(state.toastError).toHaveBeenCalledWith("That computer is not online.");
        expect(state.navigate).not.toHaveBeenCalled();
    });

    it("offers a computer limited to some projects each of its projects, and starts in the one picked", async () => {
        const user = userEvent.setup();

        useModelStore.setState({ pendingSettings: undefined as never });
        state.devices = [
            {
                ...mac,
                projectIds: ["p2", "p3"],
                scopeProjects: [
                    { _id: "p2", title: "Billing" },
                    { _id: "p3", title: "Search" },
                ],
            },
        ];
        state.start.mockResolvedValue({ started: true, threadId: "t5" });
        render(<ComposerContext busy={false} textMode />);
        await openMenu();
        await user.click(await screen.findByRole("menuitem", { name: "Start Claude Code in neore for Search" }));

        expect(screen.queryByRole("menuitem", { name: "Start Claude Code in neore" })).toBeNull();
        await flush();
        expect(state.start).toHaveBeenCalledWith(expect.objectContaining({ deviceId: "d1", projectId: "p3" }));
    });

    it("starts a limited computer in the chosen project when it is one of its projects", async () => {
        const user = userEvent.setup();

        state.devices = [
            {
                ...mac,
                projectIds: ["p1", "p3"],
                scopeProjects: [
                    { _id: "p1", title: "Q1" },
                    { _id: "p3", title: "Search" },
                ],
            },
        ];
        state.start.mockResolvedValue({ started: true, threadId: "t5" });
        render(<ComposerContext busy={false} textMode />);
        await openMenu();
        await user.click(await screen.findByRole("menuitem", { name: "Start Claude Code in neore" }));

        await flush();
        expect(state.start).toHaveBeenCalledWith(expect.objectContaining({ projectId: "p1" }));
    });

    it("opens the task form with the draft, project and repository, and keeps the draft", async () => {
        const user = userEvent.setup();

        state.repos = [{ defaultBranch: "main", id: "r1", isDefault: true, revision: 1, url: "https://github.com/acme/neore" }];
        useChatUIStore.setState({ composerText: "Fix the flaky upload test\nit fails on CI" });
        render(<ComposerContext busy={false} textMode />);
        await user.click(screen.getByRole("button", { name: "Add to task" }));

        const dialog = await screen.findByRole("dialog");

        expect(dialog.textContent).toContain("instructions:Fix the flaky upload test\nit fails on CI");
        expect(await screen.findByText("project:p1")).toBeTruthy();
        expect(screen.getByText("repo:https://github.com/acme/neore")).toBeTruthy();
        expect(useChatUIStore.getState().composerText).toBe("Fix the flaky upload test\nit fails on CI");
    });

    it("leaves the project, repository and branch out of the task for a temporary chat", async () => {
        const user = userEvent.setup();

        state.settings = { newChatsTemporary: true };
        state.repos = [{ defaultBranch: "main", id: "r1", isDefault: true, revision: 1, url: "https://github.com/acme/neore" }];
        useChatUIStore.setState({ composerText: "Fix it" });
        render(<ComposerContext busy={false} textMode />);
        await user.click(screen.getByRole("button", { name: "Add to task" }));

        const dialog = await screen.findByRole("dialog");

        expect(dialog.textContent).toContain("project:undefined");
        expect(dialog.textContent).toContain("repo:undefined");
        expect(dialog.textContent).toContain("branch:undefined");
    });

    it("opens the task without the project, and says so, when the project cannot be read", async () => {
        const user = userEvent.setup();

        state.reposFail = true;
        useChatUIStore.setState({ composerText: "Fix it" });
        render(<ComposerContext busy={false} textMode />);
        await user.click(screen.getByRole("button", { name: "Add to task" }));

        const dialog = await screen.findByRole("dialog");

        expect(dialog.textContent).toContain("project:undefined");
        expect(dialog.textContent).toContain("notice:That project could not be read");
    });

    it("shows the chip as busy while the repositories are read", async () => {
        const user = userEvent.setup();

        let release: () => void = () => {};

        // The project read succeeds; the repository list stays pending until after the busy check.
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this project's TypeScript lib
        state.reposGate = new Promise<void>((resolve) => {
            release = resolve;
        });
        render(<ComposerContext busy={false} textMode />);

        const chip = screen.getByRole("button", { name: "Add to task" });

        await user.click(chip);
        await flush();
        expect(chip.getAttribute("aria-busy")).toBe("true");
        expect((chip as HTMLButtonElement).disabled).toBe(true);
        await act(async () => {
            release();
        });
        await screen.findByRole("dialog");
        expect(chip.getAttribute("aria-busy")).toBe("false");
    });

    it("opens the task without a teammate's project, repository or branch, and says so", async () => {
        const user = userEvent.setup();

        state.project = { _id: "p1", userId: "someone-else" };
        state.repos = [{ defaultBranch: "main", id: "r1", isDefault: true, revision: 1, url: "https://github.com/acme/neore" }];
        useChatUIStore.setState({ composerText: "Fix it" });
        render(<ComposerContext busy={false} textMode />);
        await user.click(screen.getByRole("button", { name: "Add to task" }));

        const dialog = await screen.findByRole("dialog");

        expect(dialog.textContent).toContain("project:undefined");
        expect(dialog.textContent).toContain("repo:undefined");
        expect(dialog.textContent).toContain("branch:undefined");
        expect(dialog.textContent).toContain("notice:Tasks cannot be filed in that project");
    });

    it("keeps an organization project nobody owns", async () => {
        const user = userEvent.setup();

        state.project = { _id: "p1" };
        useChatUIStore.setState({ composerText: "Fix it" });
        render(<ComposerContext busy={false} textMode />);
        await user.click(screen.getByRole("button", { name: "Add to task" }));

        const dialog = await screen.findByRole("dialog");

        expect(dialog.textContent).toContain("project:p1");
    });

    it("holds the host start and the task chip back until the new-chat default is known", async () => {
        state.settings = undefined;
        useModelStore.setState({ pendingSettings: { projectId: "p1" } as never });
        render(<ComposerContext busy={false} textMode />);

        const trigger = await screen.findByRole("button", { name: "Where it runs: Cloud" });

        expect((trigger as HTMLButtonElement).disabled).toBe(true);
        expect((screen.getByRole("button", { name: "Add to task" }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("lets an explicit temporary choice decide before the settings load", async () => {
        state.settings = undefined;
        useModelStore.setState({ pendingSettings: { isTempChat: false, projectId: "p1" } as never });
        render(<ComposerContext busy={false} textMode />);

        const trigger = await screen.findByRole("button", { name: "Where it runs: Cloud" });

        expect((trigger as HTMLButtonElement).disabled).toBe(false);
    });

    it("keeps Add to task unavailable until the signed-in user is known", async () => {
        const user = userEvent.setup();

        state.userId = undefined;
        render(<ComposerContext busy={false} textMode />);

        const chip = screen.getByRole("button", { name: "Add to task" }) as HTMLButtonElement;

        expect(chip.disabled).toBe(true);
        await user.click(chip);
        expect(useDraftTaskStore.getState().entries).toEqual({});
    });

    it("offers no cached computer while this opening's list is being read", async () => {
        // Nothing of this opening's read has arrived yet.
        state.devices = undefined;
        state.fetching = true;
        render(<ComposerContext busy={false} textMode />);
        await openMenu();

        expect(await screen.findByText("Looking for your computers…", { selector: "p" })).toBeTruthy();
        expect(screen.queryByRole("menuitem", { name: START_CLAUDE })).toBeNull();
        expect(screen.getByRole("menuitemcheckbox", { name: "Cloud" })).toBeTruthy();
    });

    it("offers no cached computer after the list failed to load, and says so", async () => {
        state.devicesError = true;
        render(<ComposerContext busy={false} textMode />);
        await openMenu();

        expect(await screen.findByText("Could not load your computers.", { selector: "p" })).toBeTruthy();
        expect(screen.queryByRole("menuitem", { name: START_CLAUDE })).toBeNull();
        expect(screen.getByRole("menuitemcheckbox", { name: "Cloud" })).toBeTruthy();
    });

    it("still opens the task form when the row is hidden while the project is read", async () => {
        const user = userEvent.setup();

        let release: () => void = () => {};

        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this project's TypeScript lib
        state.projectGate = new Promise<void>((resolve) => {
            release = resolve;
        });
        useChatUIStore.setState({ composerText: "Fix it" });

        const { rerender } = render(<ComposerContext busy={false} textMode />);

        await user.click(screen.getByRole("button", { name: "Add to task" }));
        rerender(<ComposerContext busy={false} textMode={false} />);
        expect(screen.queryByRole("button", { name: "Add to task" })).toBeNull();

        await act(async () => {
            release();
        });

        const dialog = await screen.findByRole("dialog");

        expect(dialog.textContent).toContain("project:p1");
    });

    it("announces the loading, failure and empty messages in one polite status region", async () => {
        state.devices = [];
        render(<ComposerContext busy={false} textMode />);

        const status = await screen.findByRole("status");

        expect(status.getAttribute("aria-live")).toBe("polite");
        expect(status.textContent).toBe("");
        await openMenu();
        expect(await screen.findByText(NONE_ONLINE, { selector: "p" })).toBeTruthy();
        expect(screen.getByRole("status").textContent).toMatch(NONE_ONLINE);
    });

    it("shows loading, not the old error, while a failed read is tried again", async () => {
        state.devicesError = true;

        const view = render(<ComposerContext busy={false} textMode />);

        await openMenu();
        expect(await screen.findByText("Could not load your computers.", { selector: "p" })).toBeTruthy();

        // A retry (or a later poll that failed, tried again): loading again, not the failure it follows.
        state.fetching = true;
        view.rerender(<ComposerContext busy={false} textMode />);

        expect(await screen.findByText("Looking for your computers…", { selector: "p" })).toBeTruthy();
        expect(screen.queryByText("Could not load your computers.", { selector: "p" })).toBeNull();
    });

    it("drops a pending task request when the account switches", async () => {
        const user = userEvent.setup();

        let release: () => void = () => {};

        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this project's TypeScript lib
        state.projectGate = new Promise<void>((resolve) => {
            release = resolve;
        });
        render(<ComposerContext busy={false} textMode />);
        await user.click(screen.getByRole("button", { name: "Add to task" }));
        // What the root does after a successful switch.
        useDraftTaskStore.getState().reset();
        await act(async () => {
            release();
        });

        expect(screen.queryByRole("dialog")).toBeNull();
        expect(useDraftTaskStore.getState().entries).toEqual({});
    });

    it("closes an open task form when the account switches", async () => {
        const user = userEvent.setup();

        useChatUIStore.setState({ composerText: "Fix it" });
        render(<ComposerContext busy={false} textMode />);
        await user.click(screen.getByRole("button", { name: "Add to task" }));
        await screen.findByRole("dialog");

        act(() => {
            useDraftTaskStore.getState().reset();
        });

        expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("drops a pending task request when the composer is left, and keeps it when only the row hides", async () => {
        const user = userEvent.setup();

        let release: () => void = () => {};

        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this project's TypeScript lib
        state.projectGate = new Promise<void>((resolve) => {
            release = resolve;
        });

        const view = render(<ComposerContext busy={false} textMode />);

        await user.click(screen.getByRole("button", { name: "Add to task" }));
        view.unmount();
        // Back in a composer: the old draft's read finishes now, and must not open here.
        render(<ComposerContext busy={false} textMode />);
        await act(async () => {
            release();
        });

        expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("shows no toast for a project read that finished after the request was reset", async () => {
        const user = userEvent.setup();

        let release: () => void = () => {};

        state.project = { _id: "p1", userId: "someone-else" };
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this project's TypeScript lib
        state.projectGate = new Promise<void>((resolve) => {
            release = resolve;
        });
        render(<ComposerContext busy={false} textMode />);
        await user.click(screen.getByRole("button", { name: "Add to task" }));
        useDraftTaskStore.getState().reset();
        await act(async () => {
            release();
        });

        expect(state.toastError).not.toHaveBeenCalled();
        expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("shows no toast for a failed project read that finished after the request was reset", async () => {
        const user = userEvent.setup();

        let release: () => void = () => {};

        state.reposFail = true;
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this project's TypeScript lib
        state.projectGate = new Promise<void>((resolve) => {
            release = resolve;
        });
        render(<ComposerContext busy={false} textMode />);
        await user.click(screen.getByRole("button", { name: "Add to task" }));
        useDraftTaskStore.getState().reset();
        await act(async () => {
            release();
        });

        expect(state.toastError).not.toHaveBeenCalled();
    });

    it("tells the person when a start comes back without a chat", async () => {
        const user = userEvent.setup();

        state.start.mockResolvedValue({ started: false });
        render(<ComposerContext busy={false} textMode />);
        await openMenu();
        await user.click(await screen.findByRole("menuitem", { name: "Start Claude Code in neore" }));
        await flush();

        expect(state.toastError).toHaveBeenCalledWith("The agent could not be started on that computer.");
        expect(state.navigate).not.toHaveBeenCalled();
    });

    it("falls back to the send path's default (not temporary) when the settings cannot be read", async () => {
        state.settings = undefined;
        state.settingsError = true;
        render(<ComposerContext busy={false} textMode />);

        const trigger = await screen.findByRole("button", { name: "Where it runs: Cloud" });
        const chip = screen.getByRole("button", { name: "Add to task" });

        expect((trigger as HTMLButtonElement).disabled).toBe(false);
        expect((chip as HTMLButtonElement).disabled).toBe(false);
        expect(chip.getAttribute("aria-busy")).toBe("false");
    });

    it("keeps the computer items disabled, and sends one start, when the row remounts mid-start", async () => {
        const user = userEvent.setup();

        let finish: (value: { started: boolean; threadId: string }) => void = () => {};

        state.start.mockReturnValue(
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this project's TypeScript lib
            new Promise((resolve) => {
                finish = resolve;
            }),
        );

        const view = render(<ComposerContext busy={false} textMode />);

        await openMenu();
        await user.click(await screen.findByRole("menuitem", { name: "Start Claude Code in neore" }));
        view.unmount();

        render(<ComposerContext busy={false} textMode />);

        const trigger = await screen.findByRole("button", { name: "Where it runs: Cloud" });

        expect((trigger as HTMLButtonElement).disabled).toBe(true);
        expect(state.start).toHaveBeenCalledTimes(1);

        await act(async () => {
            finish({ started: true, threadId: "t9" });
        });

        expect(state.navigate).toHaveBeenCalledTimes(1);
        expect((screen.getByRole("button", { name: "Where it runs: Cloud" }) as HTMLButtonElement).disabled).toBe(false);
    });

    it("drops the outcome of a start that finishes after an account switch", async () => {
        const user = userEvent.setup();

        let finish: (value: { started: boolean; threadId: string }) => void = () => {};

        state.start.mockReturnValue(
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this project's TypeScript lib
            new Promise((resolve) => {
                finish = resolve;
            }),
        );
        render(<ComposerContext busy={false} textMode />);
        await openMenu();
        await user.click(await screen.findByRole("menuitem", { name: "Start Claude Code in neore" }));
        // What the root does after a successful switch.
        useDraftTaskStore.getState().reset();
        await act(async () => {
            finish({ started: true, threadId: "t9" });
        });

        expect(state.navigate).not.toHaveBeenCalled();
        expect(state.toastError).not.toHaveBeenCalled();
    });

    it("drops a refusal that arrives after an account switch", async () => {
        const user = userEvent.setup();

        let fail: (error: Error) => void = () => {};

        state.start.mockReturnValue(
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this project's TypeScript lib
            new Promise((_resolve, reject) => {
                fail = reject;
            }),
        );
        render(<ComposerContext busy={false} textMode />);
        await openMenu();
        await user.click(await screen.findByRole("menuitem", { name: "Start Claude Code in neore" }));
        useDraftTaskStore.getState().reset();
        await act(async () => {
            fail(new Error("That computer is not online."));
        });

        expect(state.toastError).not.toHaveBeenCalled();
    });

    it("keeps a recently seen computer selectable and drops a lapsed one as the menu's clock moves, and stops the timer on close", async () => {
        const user = userEvent.setup();

        vi.useFakeTimers({ now: NOW, toFake: ["Date", "setInterval", "clearInterval"] });
        // Seen 10 s ago: still online 30 s later. Seen 60 s ago: online now (the window is 75 s), offline 30 s later.
        state.devices = [
            { ...mac, _id: "d-recent", lastSeenAt: NOW - 10_000, name: "Recent Mac" },
            {
                ...mac,
                _id: "d-lapsing",
                acpOffers: [{ agentKey: "codex", agentLabel: "Codex", folderId: "f2", folderLabel: "lapsing" }],
                lastSeenAt: NOW - 60_000,
                name: "Lapsing PC",
            },
        ];
        const setSpy = vi.spyOn(globalThis, "setInterval");
        const clearSpy = vi.spyOn(globalThis, "clearInterval");

        render(<ComposerContext busy={false} textMode />);
        await openMenu();

        expect(await screen.findByRole("menuitem", { name: "Start Codex in lapsing" })).toBeTruthy();

        // The menu's clock timer: the one set for the refresh interval while the menu is open.
        const refresh = setSpy.mock.calls.findIndex(([, delay]) => delay === CLOCK_REFRESH_MS);

        expect(refresh).toBeGreaterThanOrEqual(0);

        const timer = setSpy.mock.results[refresh]?.value as unknown;

        await act(async () => {
            vi.advanceTimersByTime(CLOCK_REFRESH_MS * 2);
        });

        expect(screen.getByRole("menuitem", { name: "Start Claude Code in neore" })).toBeTruthy();
        expect(screen.queryByRole("menuitem", { name: "Start Codex in lapsing" })).toBeNull();

        // Closed: the interval is cleared.
        act(() => {
            screen.getByRole("menu").focus();
        });
        await user.keyboard("{Escape}");
        await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
        expect(clearSpy).toHaveBeenCalledWith(timer);
        setSpy.mockRestore();
        clearSpy.mockRestore();
    });

    it("starts the host session online-only and never held for a reconnect", () => {
        render(<ComposerContext busy={false} textMode />);

        expect(state.startOptions).toEqual([{ networkMode: "always", retry: 0 }, { onlineOnly: true }]);
    });

    it("reads the project from the primary", async () => {
        const user = userEvent.setup();

        render(<ComposerContext busy={false} textMode />);
        await user.click(screen.getByRole("button", { name: "Add to task" }));
        await screen.findByRole("dialog");

        expect(state.projectArgs).toEqual({ primary: true, projectId: "p1" });
    });

    it("returns focus to the Add to task button, or to its composer's input once the row is hidden", async () => {
        const user = userEvent.setup();

        const pane = (busy: boolean) => (
            <div>
                <div aria-label="Message" role="textbox" />
                <ComposerContext busy={busy} textMode />
            </div>
        );
        const view = render(pane(false));
        const chip = screen.getByRole("button", { name: "Add to task" });

        await user.click(chip);
        await screen.findByRole("dialog");
        expect(state.finalFocus?.current).toBe(chip);

        view.rerender(pane(true));
        expect(state.finalFocus?.current).toBe(screen.getByRole("textbox"));
    });

    it("closes the More menu for the task form, and returns focus to the menu's button", async () => {
        const onOpenChange = vi.fn();

        render(<ComposerOptionsOverflow items={[<ComposerContext busy={false} key="new-chat" textMode />]} onOpenChange={onOpenChange} open />);
        await userEvent.click(await screen.findByRole("button", { name: "Add to task" }));

        await waitFor(() => expect(state.finalFocus?.current).toBe(screen.getByRole("button", { hidden: true, name: "More options" })));
        expect(onOpenChange).toHaveBeenCalledWith(false);
    });

    it("lets the new account start while the earlier account's start is still in flight", async () => {
        const user = userEvent.setup();

        let finishOld: (value: { started: boolean; threadId: string }) => void = () => {};
        let finishNew: (value: { started: boolean; threadId: string }) => void = () => {};

        state.start
            .mockReturnValueOnce(
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this project's TypeScript lib
                new Promise((resolve) => {
                    finishOld = resolve;
                }),
            )
            .mockReturnValueOnce(
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this project's TypeScript lib
                new Promise((resolve) => {
                    finishNew = resolve;
                }),
            );
        render(<ComposerContext busy={false} textMode />);
        await openMenu();
        await user.click(await screen.findByRole("menuitem", { name: "Start Claude Code in neore" }));

        const trigger = () => screen.getByRole("button", { name: "Where it runs: Cloud" }) as HTMLButtonElement;

        expect(trigger().disabled).toBe(true);

        // The account switches: the earlier start no longer holds the lock.
        act(() => {
            useDraftTaskStore.getState().reset();
        });
        expect(trigger().disabled).toBe(false);

        await openMenu();
        await user.click(await screen.findByRole("menuitem", { name: "Start Claude Code in neore" }));
        expect(state.start).toHaveBeenCalledTimes(2);

        // The earlier start settles: it must not release the new account's lock.
        await act(async () => {
            finishOld({ started: true, threadId: "old" });
        });
        expect(trigger().disabled).toBe(true);

        await act(async () => {
            finishNew({ started: true, threadId: "new" });
        });
        expect(trigger().disabled).toBe(false);
        expect(state.navigate).toHaveBeenCalledTimes(1);
        expect(state.navigate).toHaveBeenCalledWith({ params: { threadId: "new" }, to: "/chat/$threadId" });
    });

    it("keeps the computers listed while a background poll runs after this opening's read arrived", async () => {
        state.devices = undefined;
        state.fetching = true;

        const view = render(<ComposerContext busy={false} textMode />);

        await openMenu();
        expect(await screen.findByText("Looking for your computers…", { selector: "p" })).toBeTruthy();

        // This opening's read arrives; the next poll is under way.
        state.devices = [mac];
        view.rerender(<ComposerContext busy={false} textMode />);

        expect(await screen.findByRole("menuitem", { name: "Start Claude Code in neore" })).toBeTruthy();
        expect(screen.queryByText("Looking for your computers…", { selector: "p" })).toBeNull();
    });

    it("reads the list under a key of its own for each opening", async () => {
        const user = userEvent.setup();

        render(<ComposerContext busy={false} textMode />);
        await openMenu();

        const first = JSON.stringify(state.lastQuery?.queryKey);

        const focusTarget = await screen.findByRole("menu");

        act(() => {
            focusTarget.focus();
        });
        await user.keyboard("{Escape}");
        await openMenu();

        expect(JSON.stringify(state.lastQuery?.queryKey)).not.toBe(first);
    });

    it("checks the heartbeat again at the click, not only on the menu's clock", async () => {
        const user = userEvent.setup();

        state.devices = [{ ...mac, lastSeenAt: NOW - 60_000 }];
        render(<ComposerContext busy={false} textMode />);
        await openMenu();

        const item = await screen.findByRole("menuitem", { name: "Start Claude Code in neore" });

        // The heartbeat lapses between the menu's ticks.
        vi.setSystemTime(NOW + 30_000);
        await user.click(item);

        expect(state.start).not.toHaveBeenCalled();
        expect(state.toastError).toHaveBeenCalledWith("The agent could not be started on that computer.");
    });

    it("seeds the host chat with a copy of the text captured at the pick, and leaves the new-chat draft untouched", async () => {
        const user = userEvent.setup();

        useChatUIStore.getState().clearComposer();
        useChatUIStore.setState({ composerAttachments: [{ id: "a1" } as never], composerText: "Fix the flaky test" });
        state.start.mockResolvedValue({ started: true, threadId: "t9" });
        render(<ComposerContext busy={false} textMode />);
        await openMenu();
        await user.click(await screen.findByRole("menuitem", { name: "Start Claude Code in neore" }));
        await flush();

        expect(peekWorkerDraft("t9")).toBe("Fix the flaky test");
        expect(isWorkerDraftTyped("t9")).toBe(true);
        // A copy: the new-chat draft, its attachments included, stays exactly as it was.
        expect(useChatUIStore.getState().composerText).toBe("Fix the flaky test");
        expect(useChatUIStore.getState().composerAttachments).toHaveLength(1);
        useChatUIStore.setState({ composerAttachments: [] });
    });

    it("does not call the copy typed when something else filled the new-chat draft", async () => {
        const user = userEvent.setup();

        useChatUIStore.setState({ composerDraftFrom: "promptLink", composerText: "From a link" });
        state.start.mockResolvedValue({ started: true, threadId: "t9" });
        render(<ComposerContext busy={false} textMode />);
        await openMenu();
        await user.click(await screen.findByRole("menuitem", { name: "Start Claude Code in neore" }));
        await flush();

        expect(peekWorkerDraft("t9")).toBe("From a link");
        expect(isWorkerDraftTyped("t9")).toBe(false);
        expect(workerDraftFrom("t9")).toBe("promptLink");
        useChatUIStore.setState({ composerDraftFrom: undefined });
    });

    it("does not let text typed after the pick leak into the copy", async () => {
        const user = userEvent.setup();

        let finish: (value: { started: boolean; threadId: string }) => void = () => {};

        useChatUIStore.setState({ composerText: "first words" });
        state.start.mockReturnValue(
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this project's TypeScript lib
            new Promise((resolve) => {
                finish = resolve;
            }),
        );
        render(<ComposerContext busy={false} textMode />);
        await openMenu();
        await user.click(await screen.findByRole("menuitem", { name: "Start Claude Code in neore" }));
        useChatUIStore.setState({ composerText: "first words and later ones" });
        await act(async () => {
            finish({ started: true, threadId: "t9" });
        });

        expect(peekWorkerDraft("t9")).toBe("first words");
        expect(useChatUIStore.getState().composerText).toBe("first words and later ones");
    });

    it("seeds nothing when the account switches during the start", async () => {
        const user = userEvent.setup();

        let finish: (value: { started: boolean; threadId: string }) => void = () => {};

        useChatUIStore.setState({ composerText: "my draft" });
        state.start.mockReturnValue(
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this project's TypeScript lib
            new Promise((resolve) => {
                finish = resolve;
            }),
        );
        render(<ComposerContext busy={false} textMode />);
        await openMenu();
        await user.click(await screen.findByRole("menuitem", { name: "Start Claude Code in neore" }));
        act(() => {
            useDraftTaskStore.getState().reset();
        });
        await act(async () => {
            finish({ started: true, threadId: "t9" });
        });

        expect(peekWorkerDraft("t9")).toBeUndefined();
        expect(useChatUIStore.getState().composerText).toBe("my draft");
    });

    it("keeps the draft and seeds nothing when the start is refused", async () => {
        const user = userEvent.setup();

        useChatUIStore.setState({ composerText: "Fix the flaky test" });
        state.start.mockRejectedValue(new Error("That computer is not online."));
        render(<ComposerContext busy={false} textMode />);
        await openMenu();
        await user.click(await screen.findByRole("menuitem", { name: "Start Claude Code in neore" }));
        await flush();

        expect(useChatUIStore.getState().composerText).toBe("Fix the flaky test");
        expect(peekWorkerDraft("t9")).toBeUndefined();
    });

    it("takes the copy back when the host chat cannot be opened", async () => {
        const user = userEvent.setup();

        useChatUIStore.setState({ composerText: "Fix the flaky test" });
        state.start.mockResolvedValue({ started: true, threadId: "t8" });
        state.navigate.mockRejectedValueOnce(new Error("navigation failed"));
        render(<ComposerContext busy={false} textMode />);
        await openMenu();
        await user.click(await screen.findByRole("menuitem", { name: "Start Claude Code in neore" }));
        await flush();

        expect(peekWorkerDraft("t8")).toBeUndefined();
        expect(useChatUIStore.getState().composerText).toBe("Fix the flaky test");
    });

    it("opens one task form, in the pane that asked, when two panes are mounted", async () => {
        const user = userEvent.setup();

        useChatUIStore.setState({ composerText: "Fix it" });
        render(
            <>
                <ComposerContext busy={false} textMode />
                <ComposerContext busy={false} textMode />
            </>,
        );

        const chips = screen.getAllByRole("button", { name: "Add to task" });

        await user.click(chips[0] as HTMLElement);
        await screen.findByRole("dialog");

        expect(screen.getAllByRole("dialog")).toHaveLength(1);
    });

    it("opens the task without the project when the repository read says access was lost after the project was confirmed", async () => {
        const user = userEvent.setup();

        state.reposAccessLost = true;
        render(<ComposerContext busy={false} textMode />);
        await user.click(screen.getByRole("button", { name: "Add to task" }));

        const dialog = await screen.findByRole("dialog");

        expect(dialog.textContent).toContain("project:undefined");
        expect(dialog.textContent).toContain("notice:That project could not be read");
    });
    it("reads the list again every 15 seconds while the menu is open, and not when it is closed", async () => {
        render(<ComposerContext busy={false} textMode />);
        await screen.findByRole("button", { name: "Where it runs: Cloud" });
        expect(state.lastQuery?.refetchInterval).toBe(false);

        await openMenu();
        expect(state.lastQuery?.refetchInterval).toBe(15_000);
    });

    it("closes the menu on an account switch and reads the devices under the new account's key", async () => {
        render(<ComposerContext busy={false} textMode />);
        await openMenu();
        await screen.findByRole("menu");

        const before = JSON.stringify(state.lastQuery?.queryKey);

        act(() => {
            useDraftTaskStore.getState().reset();
        });

        expect(screen.queryByRole("menu")).toBeNull();
        expect(state.lastQuery?.enabled).toBe(false);
        expect(JSON.stringify(state.lastQuery?.queryKey)).not.toBe(before);
    });

    it("keeps the project, and drops only the repository, when only the repository list cannot be read", async () => {
        const user = userEvent.setup();

        state.reposOnlyFail = true;
        useChatUIStore.setState({ composerText: "Fix it" });
        render(<ComposerContext busy={false} textMode />);
        await user.click(screen.getByRole("button", { name: "Add to task" }));

        const dialog = await screen.findByRole("dialog");

        expect(dialog.textContent).toContain("project:p1");
        expect(dialog.textContent).toContain("repo:undefined");
        expect(dialog.textContent).toContain("notice:That project's repositories could not be read");
    });

    it("returns focus to the pane whose form closes, even after another pane asked for a task", async () => {
        const user = userEvent.setup();

        render(
            <>
                <ComposerContext busy={false} textMode />
                <ComposerContext busy={false} textMode />
            </>,
        );

        const [chipA, chipB] = screen.getAllByRole("button", { name: "Add to task" }) as [HTMLElement, HTMLElement];

        useChatUIStore.setState({ composerText: "from A" });
        await user.click(chipA);
        await screen.findByRole("dialog");

        useChatUIStore.setState({ composerText: "from B" });
        await user.click(chipB);
        await screen.findAllByRole("dialog");
        await flush();

        // B's press did not overwrite A's return target.
        expect(state.focusBy.get("from A")?.current).toBe(chipA);
        expect(state.focusBy.get("from B")?.current).toBe(chipB);
    });

    it("falls back to the closing pane's own composer input, never another pane's, and to nothing when it is gone", async () => {
        const user = userEvent.setup();

        const panes = (aInput: boolean, aBusy: boolean) => (
            <>
                <div>
                    {aInput && <div aria-label="A input" role="textbox" />}
                    <ComposerContext busy={aBusy} textMode />
                </div>
                <div>
                    <div aria-label="B input" role="textbox" />
                    <ComposerContext busy={false} textMode />
                </div>
            </>
        );
        const view = render(panes(true, false));

        useChatUIStore.setState({ composerText: "from A" });
        await user.click(screen.getAllByRole("button", { name: "Add to task" })[0] as HTMLElement);
        await screen.findByRole("dialog");

        // Pane A's row goes away (its composer is busy): its own input takes the focus back, not B's.
        view.rerender(panes(true, true));
        expect(state.focusBy.get("from A")?.current).toBe(screen.getByLabelText("A input"));

        // Neither A's button nor A's input is mounted: nothing, rather than a guess at B's.
        view.rerender(panes(false, true));
        expect(state.focusBy.get("from A")?.current).toBeNull();
    });

    it("starts a separate device read, under its own key, for each composer whose menu opens", async () => {
        const user = userEvent.setup();

        render(
            <>
                <ComposerContext busy={false} textMode />
                <ComposerContext busy={false} textMode />
            </>,
        );

        const triggers = await screen.findAllByRole("button", { name: "Where it runs: Cloud" });

        // Nothing is read while both menus are closed.
        expect(state.reads.size).toBe(0);

        await user.click(triggers[0] as HTMLElement);
        await screen.findByRole("menu");
        expect(state.reads.size).toBe(1);

        act(() => {
            screen.getByRole("menu").focus();
        });
        await user.keyboard("{Escape}");
        await user.click(triggers[1] as HTMLElement);
        await screen.findByRole("menu");

        // Both openings are "opening 1" of the same account: only the composer id tells their reads apart.
        const reads = [...state.reads].map((key) => JSON.parse(key) as { composer: string; opening: number });

        expect(reads).toHaveLength(2);
        expect(new Set(reads.map((read) => read.composer)).size).toBe(2);
        expect(reads.every((read) => read.opening === 1)).toBe(true);
    });

    it("describes a disabled agent item by the reason item, which arrow keys reach and announce", async () => {
        const user = userEvent.setup();

        state.devices = [{ ...mac, updateRequired: true }];
        render(<ComposerContext busy={false} textMode />);
        await openMenu();

        const item = await screen.findByRole("menuitem", { name: "Start Claude Code in neore" });
        const reason = screen.getByRole("menuitem", { name: "Update the desktop app on this computer first." });

        expect(item.getAttribute("aria-disabled")).toBe("true");
        expect(item.getAttribute("aria-describedby")).toBe(reason.id);
        expect(reason.getAttribute("aria-disabled")).toBe("true");

        // Arrow keys skip the disabled agent item but land on the reason, so it is announced to keyboard users.
        const menu = screen.getByRole("menu");

        /* eslint-disable testing-library/no-node-access -- focus placement is what this asserts */
        act(() => {
            menu.focus();
        });

        for (let step = 0; step < 4 && document.activeElement !== reason; step += 1) {
            await user.keyboard("{ArrowDown}");
        }

        expect(document.activeElement).toBe(reason);
        /* eslint-enable testing-library/no-node-access */
    });

    it("lists why a computer limited to unavailable projects offers nothing as a disabled menu item", async () => {
        state.devices = [{ ...mac, projectIds: [], scopeProjects: [] }];
        render(<ComposerContext busy={false} textMode />);
        await openMenu();

        const reason = await screen.findByRole("menuitem", { name: "This computer is limited to projects that are not available to you." });

        expect(reason.getAttribute("aria-disabled")).toBe("true");
    });

    it("sends nothing, and says so, when a computer is picked while the client is offline", async () => {
        const user = userEvent.setup();

        render(<ComposerContext busy={false} textMode />);
        await openMenu();

        const item = await screen.findByRole("menuitem", { name: "Start Claude Code in neore" });

        state.online = false;
        await user.click(item);
        await flush();

        // Not queued for a reconnect that could come after an account switch.
        expect(state.start).not.toHaveBeenCalled();
        expect(state.toastError).toHaveBeenCalledWith("You are offline. Reconnect and try again.");
        expect(state.navigate).not.toHaveBeenCalled();
    });

    it("closes the device menu, and reads under a new key, when the signed-in user changes without the switch action", async () => {
        const view = render(<ComposerContext busy={false} textMode />);

        await openMenu();
        await screen.findByRole("menu");

        const before = JSON.stringify(state.lastQuery?.queryKey);

        // A sign-out and sign-in elsewhere, or an expired session followed by another account: the epoch never moved.
        state.userId = "someone-else";
        view.rerender(<ComposerContext busy={false} textMode />);

        expect(screen.queryByRole("menu")).toBeNull();
        expect(state.lastQuery?.enabled).toBe(false);
        expect(JSON.stringify(state.lastQuery?.queryKey)).not.toBe(before);
    });

    it("drops a host start's outcome when the user changed after the row unmounted, without the switch action", async () => {
        const user = userEvent.setup();

        let finish: (value: { started: boolean; threadId: string }) => void = () => {};

        state.start.mockReturnValue(
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this project's TypeScript lib
            new Promise((resolve) => {
                finish = resolve;
            }),
        );

        const view = render(<ComposerContext busy={false} textMode />);

        await openMenu();
        await user.click(await screen.findByRole("menuitem", { name: "Start Claude Code in neore" }));
        view.unmount();

        // The session user changes while nothing of the row is mounted, and the epoch never moves.
        state.userId = "someone-else";
        await act(async () => {
            finish({ started: true, threadId: "t9" });
        });

        expect(state.navigate).not.toHaveBeenCalled();
        expect(state.toastError).not.toHaveBeenCalled();
        expect(peekWorkerDraft("t9")).toBeUndefined();
    });

    it("releases the start lock for a new account when the user changes, and the old start cannot clear the new lock", async () => {
        const user = userEvent.setup();

        let finishOld: (value: { started: boolean; threadId: string }) => void = () => {};
        let finishNew: (value: { started: boolean; threadId: string }) => void = () => {};

        state.start
            .mockReturnValueOnce(
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this project's TypeScript lib
                new Promise((resolve) => {
                    finishOld = resolve;
                }),
            )
            .mockReturnValueOnce(
                // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- `Promise.withResolvers` is not in this project's TypeScript lib
                new Promise((resolve) => {
                    finishNew = resolve;
                }),
            );

        const view = render(<ComposerContext busy={false} textMode />);

        await openMenu();
        await user.click(await screen.findByRole("menuitem", { name: "Start Claude Code in neore" }));

        const trigger = () => screen.getByRole("button", { name: "Where it runs: Cloud" }) as HTMLButtonElement;

        expect(trigger().disabled).toBe(true);

        // Another user signs in (no switch action): the lock of the first account does not hold the second.
        state.userId = "someone-else";
        view.rerender(<ComposerContext busy={false} textMode />);
        expect(trigger().disabled).toBe(false);

        await openMenu();
        await user.click(await screen.findByRole("menuitem", { name: "Start Claude Code in neore" }));
        expect(state.start).toHaveBeenCalledTimes(2);

        // The first account's start settles: it must not release the new account's lock, and opens nothing.
        await act(async () => {
            finishOld({ started: true, threadId: "old" });
        });
        expect(trigger().disabled).toBe(true);
        expect(state.navigate).not.toHaveBeenCalled();

        await act(async () => {
            finishNew({ started: true, threadId: "new" });
        });
        expect(trigger().disabled).toBe(false);
        expect(state.navigate).toHaveBeenCalledTimes(1);
        expect(state.navigate).toHaveBeenCalledWith({ params: { threadId: "new" }, to: "/chat/$threadId" });
    });
});
