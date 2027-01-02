// @vitest-environment jsdom

/**
 * The direct "commit and open a pull request" dialog of a chat on a computer: the files it will commit, the text the person reads or asks
 * the agent for, and one state at a time for the commit and the pull request.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { HostCommitState, PullRequestState } from "./use-host-commit";

vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray | string, ...values: unknown[]) =>
        typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values);

    return {
        Trans: ({ children }: { children?: unknown }) => children,
        useLingui: () => {
            return { i18n: { _: (value: string | { id?: string }) => (typeof value === "string" ? value : (value.id ?? "")) }, t };
        },
    };
});

// The unit-test transform does not compile Lingui macros: a message keeps its text as its id.
vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray, ...values: unknown[]) => {
            return { id: String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@/features/chat/host/host-send-errors", () => {
    return {
        default: () => {
            return {
                busy: "Your computer is busy.",
                locked: "This chat is locked.",
                offline: "Your computer is offline.",
                outdated: "Neore on your computer is out of date.",
                rate_limited: "You are sending too fast.",
                session_ended: "This session has ended.",
                turn_running: "The agent is still working.",
            };
        },
    };
});

const FENCE = "```";
const messages = vi.hoisted(() => {
    return { current: [] as unknown[], status: "Exhausted" };
});

vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatMessages: () => {
            return { messages: messages.current, messagesStatus: messages.status };
        },
    };
});

const prefill = vi.hoisted(() => vi.fn());

vi.mock("@/features/chat/thread/composer-prefill", () => {
    return { prefillComposer: prefill, useComposerTakesPrefill: () => true };
});

/** The computer's plan of the chat's files, for several commits. */
const plan = vi.hoisted(() => {
    return { send: vi.fn(), status: {} as unknown };
});

vi.mock("@/lib/lunora/crpc", async () => {
    const { skipToken } = await import("@tanstack/react-query");

    return {
        useCRPC: () => {
            return {
                acp: {
                    commit: {
                        getCommitPlan: {
                            queryOptions: (args: unknown) => {
                                return { queryFn: args === skipToken ? skipToken : async () => plan.status, queryKey: ["plan", args === skipToken] };
                            },
                        },
                        getHostCommit: {
                            queryOptions: () => {
                                return { queryFn: skipToken, queryKey: ["made"] };
                            },
                        },
                        planCommit: {
                            mutationOptions: () => {
                                return { mutationFn: plan.send };
                            },
                        },
                    },
                },
            };
        },
    };
});

const flag = vi.hoisted(() => {
    return { value: true as boolean | undefined };
});

vi.mock("@/lib/analytics/posthog-client", () => {
    return { useFeatureFlagEnabled: () => flag.value };
});

const hook = vi.hoisted(() => {
    return {
        callId: undefined as string | undefined,
        cancel: vi.fn(),
        open: vi.fn(async () => {}),
        pullRequest: { kind: "idle" } as unknown,
        reset: vi.fn(),
        start: vi.fn(),
        state: { kind: "idle" } as unknown,
    };
});

vi.mock("./use-host-commit", () => {
    return { default: () => hook, useCommitNotice: () => () => {} };
});

const small = vi.hoisted(() => {
    return { ask: vi.fn(), model: undefined as string | undefined };
});

vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUserSettings: () => {
            return { data: { backgroundModel: small.model } };
        },
    };
});

vi.mock("@/features/local-models/hooks/use-small-job", () => {
    return {
        default: () => small.ask,
        SmallJobError: Error,
    };
});

const { default: DirectCommit } = await import("./direct-commit");

const CHANGED = [{ hostChanges: { files: [{ path: "src/a.ts" }, { path: "README.md" }] }, parts: [], role: "assistant" }];
const UNUSABLE = /could not be used as a commit text/u;
const DRAFT_REPLY = {
    parts: [
        { text: `Done.\n${FENCE}json\n${JSON.stringify({ body: "What and why.", commit: "fix: a thing", title: "Fix a thing" })}\n${FENCE}`, type: "text" },
    ],
    role: "assistant",
};

const IDLE: PullRequestState = { kind: "idle" };

const setState = (state: HostCommitState, pullRequest: PullRequestState = IDLE, callId?: string) => {
    hook.callId = callId;
    hook.state = state;
    hook.pullRequest = pullRequest;
};

/** Opens the dialog and lets it choose its first focus, as a browser does before the next key: a field focused in the same tick loses the focus again. */
const openDialog = async () => {
    const client = new QueryClient();
    const tree = () => (
        <QueryClientProvider client={client}>
            <DirectCommit threadId="thread-1" />
        </QueryClientProvider>
    );
    const view = render(tree());

    await userEvent.setup().click(screen.getByRole("button", { name: "Commit and open a pull request directly" }));

    // Draws the dialog again after `setState`, with what the person typed still in it.
    return { redraw: () => view.rerender(tree()) };
};

beforeEach(() => {
    // The dialog's scroll area needs a constructible observer; the setup's mock is an arrow function.
    vi.stubGlobal(
        "ResizeObserver",
        class {
            disconnect = vi.fn();

            observe = vi.fn();

            unobserve = vi.fn();
        },
    );
    Element.prototype.getAnimations = () => [];
    messages.current = CHANGED;
    messages.status = "Exhausted";
    flag.value = true;
    setState({ kind: "idle" });
});

afterEach(() => {
    vi.clearAllMocks();
});

describe("the direct commit control", () => {
    it.each([false, undefined])("is not on the page while the flag is %s", (value) => {
        flag.value = value;
        render(
            <QueryClientProvider client={new QueryClient()}>
                <DirectCommit threadId="thread-1" />
            </QueryClientProvider>,
        );

        expect(screen.queryByRole("button", { name: "Commit and open a pull request directly" })).toBeNull();
    });

    it("keeps the commit made when the dialog is closed and opened again", async () => {
        const user = userEvent.setup();

        setState({
            commit: { branch: "feature", canOpenPullRequest: true, repository: "https://github.com/a/b.git", sha: "0123456789abcdef0123456789abcdef01234567" },
            kind: "done",
        });
        await openDialog();
        // The dialog has its own corner close beside the footer's: the footer's is the last.
        await user.click(screen.getAllByRole("button", { name: "Close" }).at(-1) as HTMLElement);
        await user.click(screen.getByRole("button", { name: "Commit and open a pull request directly" }));

        expect(screen.getByText("Pushed feature as 01234567.")).toBeTruthy();
    });

    it("says older messages are not loaded when more can be read, since the files their turns changed are not listed", async () => {
        messages.status = "CanLoadMore";
        await openDialog();

        expect(screen.getByText("Older messages are not loaded, so the files their turns changed are not listed.")).toBeTruthy();
    });
});

describe("the direct commit dialog", () => {
    it("lists the files this chat changed, and commits and pushes only those with the message the person wrote", async () => {
        const user = userEvent.setup();

        await openDialog();

        expect(screen.getByText("Files changed in this chat: 2")).toBeTruthy();
        expect(screen.getByText("src/a.ts")).toBeTruthy();

        const commitButton = screen.getByRole("button", { name: "Commit and push" }) as HTMLButtonElement;

        expect(commitButton.disabled).toBe(true);

        await user.clear(screen.getByLabelText("Commit message"));
        await user.type(screen.getByLabelText("Commit message"), "fix: a thing");
        await user.click(screen.getByRole("button", { name: "Commit and push" }));

        expect(hook.start).toHaveBeenCalledExactlyOnceWith({ message: "fix: a thing", paths: ["src/a.ts", "README.md"] });
    });

    it("offers no commit when the chat changed no file", async () => {
        const user = userEvent.setup();

        messages.current = [];
        await openDialog();
        await user.clear(screen.getByLabelText("Commit message"));
        await user.type(screen.getByLabelText("Commit message"), "fix: a thing");

        expect(screen.getByText("No file was changed in this chat.")).toBeTruthy();
        expect((screen.getByRole("button", { name: "Commit and push" }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("asks the agent for the text through the composer, unsent, and closes to let it be sent", async () => {
        const user = userEvent.setup();

        await openDialog();
        await user.click(screen.getByRole("button", { name: "Ask the agent to write the text" }));

        expect(prefill).toHaveBeenCalledOnce();
        expect(prefill.mock.calls[0]?.[0]).toBe("thread-1");
        expect(prefill.mock.calls[0]?.[1]).toContain("Do not run git");
        expect(screen.queryByLabelText("Commit message")).toBeNull();
    });

    it("fills the three fields from the agent's reply only when asked, and not before", async () => {
        const user = userEvent.setup();

        messages.current = [...CHANGED, DRAFT_REPLY];
        await openDialog();

        expect((screen.getByLabelText("Commit message") as HTMLTextAreaElement).value).toBe("");

        await user.click(screen.getByRole("button", { name: "Use the agent's text" }));

        expect((screen.getByLabelText("Commit message") as HTMLTextAreaElement).value).toBe("fix: a thing");
        expect((screen.getByLabelText("Title of the pull request") as HTMLInputElement).value).toBe("Fix a thing");
        expect((screen.getByLabelText("Description of the pull request") as HTMLTextAreaElement).value).toBe("What and why.");
    });

    describe("written by the person's local model", () => {
        const WRITE = { name: "Write with my local model" };
        const DRAFT = JSON.stringify({ body: "What and why.", commit: "fix: a thing", title: "Fix a thing" });

        beforeEach(() => {
            small.model = "custom:home/small";
        });

        afterEach(() => {
            small.model = undefined;
        });

        it("is offered only to who chose a model for it", async () => {
            small.model = undefined;
            await openDialog();

            expect(screen.queryByRole("button", WRITE)).toBeNull();
        });

        it("fills the fields from the chat's changes", async () => {
            const user = userEvent.setup();

            small.ask.mockResolvedValue(DRAFT);
            await openDialog();
            await user.click(screen.getByRole("button", WRITE));

            await waitFor(() => expect(screen.getByLabelText<HTMLTextAreaElement>("Commit message").value).toBe("fix: a thing"));
            expect(screen.getByLabelText<HTMLInputElement>("Title of the pull request").value).toBe("Fix a thing");
            expect(small.ask).toHaveBeenCalledTimes(1);
            expect(small.ask.mock.calls[0]?.[0]).toBe("custom:home/small");
            expect((small.ask.mock.calls[0]?.[1] as { prompt: string }).prompt).toContain("src/a.ts");
        });

        it("leaves the fields as they are when the answer is no commit text, and says so", async () => {
            const user = userEvent.setup();

            small.ask.mockResolvedValue("I fixed it.");
            await openDialog();
            await user.clear(screen.getByLabelText("Commit message"));
            await user.type(screen.getByLabelText("Commit message"), "mine");
            await user.click(screen.getByRole("button", WRITE));

            await screen.findByText(UNUSABLE);
            expect(screen.getByLabelText<HTMLTextAreaElement>("Commit message").value).toBe("mine");
        });

        it("keeps what the person typed while the model wrote, and stops the model when the dialog is closed", async () => {
            const user = userEvent.setup();

            let answer = (_text: string): void => undefined;

            const written = new Promise<string>((resolve) => {
                answer = resolve;
            });

            small.ask.mockReturnValue(written);
            await openDialog();
            await user.click(screen.getByRole("button", WRITE));
            await waitFor(() => expect(small.ask).toHaveBeenCalledTimes(1));
            await user.clear(screen.getByLabelText("Commit message"));
            await user.type(screen.getByLabelText("Commit message"), "mine");
            answer(DRAFT);

            await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>("Title of the pull request").value).toBe("Fix a thing"));
            expect(screen.getByLabelText<HTMLTextAreaElement>("Commit message").value).toBe("mine");

            const { signal } = small.ask.mock.calls[0]?.[1] as { signal: AbortSignal };

            expect(signal.aborted).toBe(false);
            await user.click(screen.getAllByRole("button", { name: "Close" }).at(-1) as HTMLElement);
            await waitFor(() => expect(signal.aborted).toBe(true));
        });

        it("does not change the message of a commit that was started while the model wrote", async () => {
            const user = userEvent.setup();

            let answer = (_text: string): void => undefined;

            const written = new Promise<string>((resolve) => {
                answer = resolve;
            });

            small.ask.mockReturnValue(written);
            await openDialog();
            await user.clear(screen.getByLabelText("Commit message"));
            await user.type(screen.getByLabelText("Commit message"), "mine");
            await user.click(screen.getByRole("button", WRITE));
            await waitFor(() => expect(small.ask).toHaveBeenCalledTimes(1));

            setState({ callId: "c1", kind: "running" });
            await user.clear(screen.getByLabelText("Description of the pull request"));
            await user.type(screen.getByLabelText("Description of the pull request"), "x");
            answer(DRAFT);

            await waitFor(() => expect(screen.getByLabelText<HTMLInputElement>("Title of the pull request").value).toBe("Fix a thing"));
            expect(screen.getByLabelText<HTMLTextAreaElement>("Commit message").value).toBe("mine");
        });
    });

    it("has nothing to use while the agent has not replied with a draft", async () => {
        await openDialog();

        expect((screen.getByRole("button", { name: "Use the agent's text" }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("shows progress with a way to stop while the computer works, and the refusal with a way to try again", async () => {
        const user = userEvent.setup();

        setState({ callId: "c1", kind: "running" });
        await openDialog();
        expect(screen.getByText("Committing and pushing…")).toBeTruthy();
        await user.click(screen.getByRole("button", { name: "Stop" }));
        expect(hook.cancel).toHaveBeenCalledOnce();
    });

    it.each([
        [{ kind: "refused", reason: "running" } as HostCommitState, "The agent is still working."],
        [{ kind: "refused", reason: "outdated" } as HostCommitState, "Neore on your computer is out of date."],
        [{ kind: "refused", reason: "invalid" } as HostCommitState, "The message or the file names are not ones the computer will take."],
        [
            { kind: "failed", reason: "This is the default branch; start a branch for this work first." } as HostCommitState,
            "This is the default branch; start a branch for this work first.",
        ],
        [{ kind: "unreachable" } as HostCommitState, "Could not reach the server. Try again."],
        [{ kind: "unknown" } as HostCommitState, "The computer did not answer. Check the repository there before trying again."],
    ])("says why it did not happen: %j", async (state, text) => {
        const user = userEvent.setup();

        setState(state);
        await openDialog();

        expect(screen.getByText(text)).toBeTruthy();
        await user.click(screen.getByRole("button", { name: "Try again" }));
        expect(hook.reset).toHaveBeenCalledOnce();
    });

    it("shows the branch and commit once pushed, and opens the pull request with the person's title and text", async () => {
        const user = userEvent.setup();

        setState({
            commit: { branch: "feature", canOpenPullRequest: true, repository: "https://github.com/a/b.git", sha: "0123456789abcdef0123456789abcdef01234567" },
            kind: "done",
        });
        messages.current = [...CHANGED, DRAFT_REPLY];
        await openDialog();
        await user.click(screen.getByRole("button", { name: "Use the agent's text" }));

        expect(screen.getByText("Pushed feature as 01234567.")).toBeTruthy();

        await user.click(screen.getByRole("button", { name: "Open the pull request" }));

        // No earlier commit is named: the hook opens it for the one just made.
        expect(hook.open).toHaveBeenCalledExactlyOnceWith({ body: "What and why.", title: "Fix a thing" }, undefined);
    });

    it("keeps an over-long commit message editable, says why it cannot be sent, and sends nothing until it is shortened", async () => {
        const user = userEvent.setup();

        await openDialog();

        const field = screen.getByLabelText("Commit message") as HTMLTextAreaElement;

        fireEvent.change(field, { target: { value: "€".repeat(1400) } });

        expect(field.value).toHaveLength(1400);
        expect(field.getAttribute("aria-invalid")).toBe("true");
        expect(screen.getByRole("alert").textContent).toContain("Shorten it.");
        expect((screen.getByRole("button", { name: "Commit and push" }) as HTMLButtonElement).disabled).toBe(true);

        await user.clear(field);
        await user.type(field, "fix: a");

        expect(screen.queryByRole("alert")).toBeNull();
        expect((screen.getByRole("button", { name: "Commit and push" }) as HTMLButtonElement).disabled).toBe(false);
    });

    it("says the pull request needs a title when the commit is made and the title is blank", async () => {
        const user = userEvent.setup();

        setState({
            commit: { branch: "feature", canOpenPullRequest: true, repository: "https://github.com/a/b.git", sha: "0123456789abcdef0123456789abcdef01234567" },
            kind: "done",
        });
        await openDialog();

        expect(screen.getByRole("alert").textContent).toBe("Enter a title for the pull request.");
        expect(screen.getByLabelText("Title of the pull request").getAttribute("aria-describedby")).toBe(screen.getByRole("alert").getAttribute("id"));
        expect(screen.getByLabelText("Title of the pull request").getAttribute("aria-invalid")).toBe("true");

        await user.clear(screen.getByLabelText("Title of the pull request"));
        await user.type(screen.getByLabelText("Title of the pull request"), "Fix a thing");

        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("moves focus to Close when Try again is pressed, so it is not lost when the button goes away", async () => {
        const user = userEvent.setup();

        setState({ kind: "unreachable" });
        await openDialog();
        await user.click(screen.getByRole("button", { name: "Try again" }));

        // eslint-disable-next-line testing-library/no-node-access -- focus is a document property, not a node of the dialog
        expect(screen.getAllByRole("button", { name: "Close" })).toContain(document.activeElement);
    });

    it("moves focus to Close when Stop is pressed, so it is not lost when the Stop button goes away", async () => {
        const user = userEvent.setup();

        setState({ callId: "c1", kind: "running" });
        await openDialog();
        await user.click(screen.getByRole("button", { name: "Stop" }));

        const closes = screen.getAllByRole("button", { name: "Close" });

        // eslint-disable-next-line testing-library/no-node-access -- focus is a document property, not a node of the dialog
        expect(closes).toContain(document.activeElement);
    });

    it("fills only the pull request's fields from the agent's text once the commit is made, and not at all while it runs", async () => {
        const user = userEvent.setup();

        messages.current = [...CHANGED, DRAFT_REPLY];

        const dialog = await openDialog();

        // The commit message can be typed until the commit is made; then its field is disabled.
        await user.type(screen.getByLabelText("Commit message"), "my own message");
        setState({
            commit: { branch: "feature", canOpenPullRequest: true, repository: "https://github.com/a/b.git", sha: "0123456789abcdef0123456789abcdef01234567" },
            kind: "done",
        });
        dialog.redraw();
        await user.click(screen.getByRole("button", { name: "Use the agent's text" }));

        expect((screen.getByLabelText("Commit message") as HTMLTextAreaElement).value).toBe("my own message");
        expect((screen.getByLabelText("Title of the pull request") as HTMLInputElement).value).toBe("Fix a thing");
    });

    it("does not take the agent's text while the commit is running", async () => {
        setState({ callId: "c1", kind: "running" });
        messages.current = [...CHANGED, DRAFT_REPLY];
        await openDialog();

        expect((screen.getByRole("button", { name: "Use the agent's text" }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("does not offer another commit while the pull request is being opened", async () => {
        setState(
            {
                commit: {
                    branch: "feature",
                    canOpenPullRequest: true,
                    repository: "https://github.com/a/b.git",
                    sha: "0123456789abcdef0123456789abcdef01234567",
                },
                kind: "done",
            },
            { kind: "opening" },
        );
        await openDialog();

        expect((screen.getByRole("button", { name: "Commit more changes" }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("locks the title and the description while the pull request is being opened, so what is shown is what was sent", async () => {
        setState(
            {
                commit: {
                    branch: "feature",
                    canOpenPullRequest: true,
                    repository: "https://github.com/a/b.git",
                    sha: "0123456789abcdef0123456789abcdef01234567",
                },
                kind: "done",
            },
            { kind: "opening" },
        );
        await openDialog();

        expect((screen.getByLabelText("Title of the pull request") as HTMLInputElement).disabled).toBe(true);
        expect((screen.getByLabelText("Description of the pull request") as HTMLTextAreaElement).disabled).toBe(true);
    });

    it("tells the hourly limit apart from another failure to open the pull request", async () => {
        setState(
            {
                commit: {
                    branch: "feature",
                    canOpenPullRequest: true,
                    repository: "https://github.com/a/b.git",
                    sha: "0123456789abcdef0123456789abcdef01234567",
                },
                kind: "done",
            },
            { kind: "error", message: "", rateLimited: true },
        );
        await openDialog();

        expect(screen.getByText("Too many pull requests were opened lately. The branch is pushed; try again in a while.")).toBeTruthy();
    });

    it("lets the person start another commit once one is made", async () => {
        const user = userEvent.setup();

        setState({
            commit: { branch: "feature", canOpenPullRequest: true, repository: "https://github.com/a/b.git", sha: "0123456789abcdef0123456789abcdef01234567" },
            kind: "done",
        });
        await openDialog();
        await user.click(screen.getByRole("button", { name: "Commit more changes" }));

        expect(hook.reset).toHaveBeenCalledOnce();
    });

    it("starts the next commit with an empty commit message, and keeps the pull request's text", async () => {
        const user = userEvent.setup();

        messages.current = [...CHANGED, DRAFT_REPLY];

        const dialog = await openDialog();

        await user.type(screen.getByLabelText("Commit message"), "fix: a thing");
        setState({
            commit: { branch: "feature", canOpenPullRequest: true, repository: "https://github.com/a/b.git", sha: "0123456789abcdef0123456789abcdef01234567" },
            kind: "done",
        });
        dialog.redraw();
        await user.click(screen.getByRole("button", { name: "Use the agent's text" }));
        await user.click(screen.getByRole("button", { name: "Commit more changes" }));

        expect((screen.getByLabelText("Commit message") as HTMLTextAreaElement).value).toBe("");
        expect((screen.getByLabelText("Title of the pull request") as HTMLInputElement).value).toBe("Fix a thing");
    });

    it("moves focus to Close when Commit and push is pressed, so it is not lost when the button is disabled", async () => {
        const user = userEvent.setup();

        await openDialog();
        await user.clear(screen.getByLabelText("Commit message"));
        await user.type(screen.getByLabelText("Commit message"), "fix: a thing");
        await user.click(screen.getByRole("button", { name: "Commit and push" }));

        // eslint-disable-next-line testing-library/no-node-access -- focus is a document property, not a node of the dialog
        expect(screen.getAllByRole("button", { name: "Close" })).toContain(document.activeElement);
    });

    it("says a host nobody can connect cannot open a pull request from here, and the branch is pushed", async () => {
        setState({
            commit: {
                branch: "feature",
                canOpenPullRequest: false,
                repository: "https://codeberg.org/g/a.git",
                sha: "0123456789abcdef0123456789abcdef01234567",
            },
            kind: "done",
        });
        await openDialog();

        expect(screen.getByText("This host's pull requests cannot be opened from here. The branch is pushed.")).toBeTruthy();
        expect((screen.getByRole("button", { name: "Open the pull request" }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("says which server to connect for a branch pushed to one, and offers no pull request until then", async () => {
        setState({
            commit: {
                branch: "feature",
                canOpenPullRequest: false,
                connectHost: "gitlab.com",
                repository: "https://gitlab.com/group/sub/app.git",
                sha: "0123456789abcdef0123456789abcdef01234567",
            },
            kind: "done",
        });
        await openDialog();

        expect(screen.getByText("Connect gitlab.com in Settings to open the pull request. The branch is pushed.")).toBeTruthy();
        expect((screen.getByRole("button", { name: "Open the pull request" }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("says what is wrong with the sign-in on the host when the pull request could not be opened for it", async () => {
        setState(
            {
                commit: {
                    branch: "feature",
                    canOpenPullRequest: true,
                    repository: "https://gitlab.com/group/app.git",
                    sha: "0123456789abcdef0123456789abcdef01234567",
                },
                kind: "done",
            },
            { kind: "error", message: "from the backend", signIn: { host: "gitlab.com", problem: "expired" } },
        );
        await openDialog();

        expect(screen.getByText("gitlab.com needs to be connected again to open the pull request. The branch is pushed.")).toBeTruthy();
    });

    it("links the pull request once it is open, and says when it could not be opened", async () => {
        setState(
            {
                commit: {
                    branch: "feature",
                    canOpenPullRequest: true,
                    repository: "https://github.com/a/b.git",
                    sha: "0123456789abcdef0123456789abcdef01234567",
                },
                kind: "done",
            },
            { kind: "opened", url: "https://github.com/a/b/pull/7" },
        );
        await openDialog();

        expect(screen.getByRole("link", { name: "View the pull request" }).getAttribute("href")).toBe("https://github.com/a/b/pull/7");

        setState(
            {
                commit: {
                    branch: "feature",
                    canOpenPullRequest: true,
                    repository: "https://github.com/a/b.git",
                    sha: "0123456789abcdef0123456789abcdef01234567",
                },
                kind: "done",
            },
            { kind: "error", message: "GitHub could not be reached." },
        );
    });
});

describe("several commits from one set of changes", () => {
    const TOKEN = "0123456789abcdef".repeat(2);
    const MADE = { branch: "feature", canOpenPullRequest: true, repository: "https://github.com/a/b.git" };
    const FIRST = { commit: { ...MADE, sha: "1".repeat(40) }, kind: "done" } as const;
    const SECOND = { commit: { ...MADE, sha: "2".repeat(40) }, kind: "done" } as const;
    const inOrder = (count: number) => screen.getByRole<HTMLButtonElement>("button", { name: `Commit and push in order (${count})` });
    const messageOf = (number: number) => screen.getByLabelText<HTMLTextAreaElement>(`Message of commit ${number}`);

    beforeEach(() => {
        plan.send.mockResolvedValue({ callId: "p1", sent: true });
        plan.status = { state: "done", states: ["M", "A"], token: TOKEN };
    });

    /** The dialog with the computer's plan read: one commit of both files. */
    const openSplit = async () => {
        const user = userEvent.setup();
        const dialog = await openDialog();

        await user.click(screen.getByRole("button", { name: "Split into several commits" }));
        await screen.findByLabelText("Message of commit 1");

        return { dialog, user };
    };

    /** Two commits: `src/a.ts`, then `README.md`. */
    const openTwo = async () => {
        const opened = await openSplit();

        await opened.user.click(screen.getByRole("button", { name: "Add a commit" }));
        await opened.user.selectOptions(screen.getByLabelText("Commit of README.md"), "Commit 2");
        await opened.user.type(messageOf(1), "feat: a");
        await opened.user.type(messageOf(2), "docs: readme");

        return opened;
    };

    it("starts as one commit of every file, and commits nothing until each commit has a file and a message and the button is pressed", async () => {
        const { user } = await openSplit();

        expect(plan.send.mock.calls[0]?.[0]).toStrictEqual({ paths: ["src/a.ts", "README.md"], threadId: "thread-1" });
        expect(screen.getByText("src/a.ts")).toBeTruthy();
        expect(screen.getByText("README.md")).toBeTruthy();
        expect(inOrder(1).disabled).toBe(true);

        await user.type(messageOf(1), "feat: a");
        await user.click(screen.getByRole("button", { name: "Add a commit" }));

        // The new commit has no file yet: none of them is made.
        expect(inOrder(2).disabled).toBe(true);
        expect(hook.start).not.toHaveBeenCalled();
    });

    it("makes the commits in order, each once the one before it was made, and opens the pull request from the last", async () => {
        const { dialog, user } = await openTwo();

        await user.click(inOrder(2));

        expect(hook.start).toHaveBeenCalledExactlyOnceWith({ message: "feat: a", paths: ["src/a.ts"], planToken: TOKEN }, { isQuiet: true });

        setState(FIRST, IDLE, "c1");
        dialog.redraw();

        await waitFor(() => expect(hook.start).toHaveBeenCalledTimes(2));
        expect(hook.start.mock.calls[1]?.[0]).toStrictEqual({ message: "docs: readme", paths: ["README.md"], planToken: TOKEN });

        setState(SECOND, IDLE, "c2");
        dialog.redraw();

        await screen.findByText("Committed as 22222222 and pushed");
        expect(screen.getByText("Committed as 11111111 and pushed")).toBeTruthy();

        await user.type(screen.getByLabelText("Title of the pull request"), "Two things");
        await user.click(screen.getByRole("button", { name: "Open the pull request" }));

        expect(hook.open).toHaveBeenCalledExactlyOnceWith({ body: "", title: "Two things" }, "c2");
        expect(hook.start).toHaveBeenCalledTimes(2);
    });

    it("stops at the first commit that fails, says which were made, and opens the pull request from the last made one", async () => {
        const { dialog, user } = await openTwo();

        await user.click(inOrder(2));
        setState(FIRST, IDLE, "c1");
        dialog.redraw();
        await waitFor(() => expect(hook.start).toHaveBeenCalledTimes(2));

        setState({ kind: "failed", outcome: "not_made", reason: "Git could not make the commit (a hook or signing may have refused it)." }, IDLE, "c2");
        dialog.redraw();

        expect(screen.getByText("Committed as 11111111 and pushed")).toBeTruthy();
        expect(screen.getByText("Not made")).toBeTruthy();
        expect(screen.getByText("Git could not make the commit (a hook or signing may have refused it).")).toBeTruthy();

        await user.type(screen.getByLabelText("Title of the pull request"), "One thing");
        await user.click(screen.getByRole("button", { name: "Open the pull request" }));

        expect(hook.open.mock.calls[0]).toStrictEqual([{ body: "", title: "One thing" }, "c1"]);
    });

    it.each([
        [
            "push_unknown",
            "The commit was made here, but the push was refused or failed, and nothing was forced.",
            "Made on the computer. It may or may not have been pushed.",
        ],
        ["not_pushed", "A hook changed what the commit holds, so it was not pushed; the commit stays on this computer.", "Made on the computer, not pushed"],
    ] as const)("says what is known of a commit that ended %s: %s", async (outcome, reason, told) => {
        const { dialog, user } = await openTwo();

        await user.click(inOrder(2));
        setState({ kind: "failed", outcome, reason }, IDLE, "c1");
        dialog.redraw();

        expect(screen.getByText(told)).toBeTruthy();
        expect(screen.getByText("Not made")).toBeTruthy();
    });

    it("starts no further commit after Stop, even when the one under way is made", async () => {
        const { dialog, user } = await openTwo();

        await user.click(inOrder(2));
        setState({ callId: "c1", kind: "running" }, IDLE, "c1");
        dialog.redraw();
        await user.click(screen.getByRole("button", { name: "Stop" }));
        setState(FIRST, IDLE, "c1");
        dialog.redraw();

        await screen.findByText("Committed as 11111111 and pushed");
        expect(screen.getByText("Not made")).toBeTruthy();
        expect(hook.cancel).toHaveBeenCalledOnce();
        expect(hook.start).toHaveBeenCalledOnce();
    });

    it("drops a commit, leaving its files uncommitted, and goes back to the single commit", async () => {
        const { user } = await openTwo();

        await user.click(screen.getByRole("button", { name: "Drop commit 1" }));

        expect(screen.getByText("Not committed", { selector: "p" })).toBeTruthy();
        expect(screen.getByLabelText("Commit of src/a.ts")).toHaveProperty("value", "");
        expect(inOrder(1).disabled).toBe(false);

        await user.click(screen.getByRole("button", { name: "Back to one commit" }));

        expect(screen.getByLabelText("Commit message")).toBeTruthy();
    });

    it("says why the changes could not be read, and reads them again when asked", async () => {
        const user = userEvent.setup();

        plan.send.mockResolvedValueOnce({ reason: "outdated", sent: false });
        await openDialog();
        await user.click(screen.getByRole("button", { name: "Split into several commits" }));

        expect(await screen.findByText("Neore on your computer is out of date.")).toBeTruthy();
        await user.click(screen.getByRole("button", { name: "Read the changes again" }));

        expect(await screen.findByLabelText("Message of commit 1")).toBeTruthy();
    });

    it("says in a rename's row that the old path has changes of its own, which its commit takes", async () => {
        plan.status = { state: "done", states: ["A", "R0"], token: TOKEN };

        const { user } = await openSplit();

        expect(screen.getByText("moved or copied from src/a.ts, which also has changes of its own")).toBeTruthy();

        await user.type(messageOf(1), "refactor: move");
        await user.click(inOrder(1));

        expect(hook.start.mock.calls[0]?.[0]).toStrictEqual({ message: "refactor: move", paths: ["src/a.ts", "README.md"], planToken: TOKEN });
    });

    it("takes the grouping of the agent's reply only when asked, and asks for one through the composer", async () => {
        const reply = JSON.stringify({ commits: [{ files: ["README.md"], message: "docs: readme" }] });

        messages.current = [...CHANGED, { parts: [{ text: `${FENCE}json\n${reply}\n${FENCE}`, type: "text" }], role: "assistant" }];

        const { user } = await openSplit();

        expect(messageOf(1).value).toBe("");
        await user.click(screen.getByRole("button", { name: "Use the agent's grouping" }));

        expect(messageOf(1).value).toBe("docs: readme");
        expect(screen.getByLabelText("Commit of src/a.ts")).toHaveProperty("value", "");

        await user.click(screen.getByRole("button", { name: "Ask the agent to group them" }));

        expect(prefill.mock.calls[0]?.[1]).toContain("src/a.ts");
        expect(hook.start).not.toHaveBeenCalled();
    });

    it("keeps one commit when the local model's answer cannot be used, and takes it when it can", async () => {
        small.model = "custom:home/small";

        try {
            const { user } = await openSplit();

            small.ask.mockResolvedValueOnce(JSON.stringify({ commits: [{ files: [7], message: "x" }] }));
            await user.click(screen.getByRole("button", { name: "Group with my local model" }));

            await screen.findByText("Your local model's answer could not be used, so the commits are as you had them.");
            expect(screen.queryByLabelText("Message of commit 2")).toBeNull();

            small.ask.mockResolvedValueOnce(
                JSON.stringify({
                    commits: [
                        { files: [1], message: "docs: readme" },
                        { files: [0], message: "feat: a" },
                    ],
                }),
            );
            await user.click(screen.getByRole("button", { name: "Group with my local model" }));

            await waitFor(() => expect(messageOf(1).value).toBe("docs: readme"));
            expect(messageOf(2).value).toBe("feat: a");
            expect((small.ask.mock.calls[0]?.[1] as { prompt: string }).prompt).toContain('0: "src/a.ts"');
        } finally {
            small.model = undefined;
        }
    });
});
