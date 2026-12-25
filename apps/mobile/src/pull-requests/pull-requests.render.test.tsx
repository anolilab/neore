// @vitest-environment jsdom

/** The pull request screens (`app/pull-requests/`) over a client that answers from the test: what a late or refused answer leaves on screen. */
import { TransportError } from "@lunora/client";
import type { ReactNode } from "react";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AuthValue } from "@/auth/auth-state";
import { AuthContext } from "@/auth/auth-state";
import { drainMicrotasks } from "@/lib/drain-microtasks";
import { OfflineContext } from "@/offline/offline-context";

import PullRequestScreen from "../../app/pull-requests/[...address]";
import PullRequestsScreen from "../../app/pull-requests/index";

type Answer = () => Promise<unknown>;

const harness = vi.hoisted(() => {
    return {
        /** What each action of the backend answers, by its name; the test sets the ones it needs. */
        answers: {} as Record<string, Answer>,
        reportRead: (_outcome: string) => {},
    };
});

// eslint-disable-next-line no-restricted-syntax -- react-native cannot load in Node; the screens import it directly
vi.mock(import("react-native"), async () => {
    const { nativeStub } = await import("./test-native");

    return nativeStub(() => {}) as never;
});

// eslint-disable-next-line no-restricted-syntax -- navigation needs a native navigator; the route is fixed here
vi.mock(import("expo-router"), () => ({
    Link: ({ children }: { children: ReactNode }) => children,
    useLocalSearchParams: () => {
        return { address: ["octo", "hello", "7"] };
    },
}) as never);

// eslint-disable-next-line no-restricted-syntax -- `getClient` reads the app's config and builds the real client, which a test must not
vi.mock(import("@/lib/lunora"), () => {
    const client = {
        action: async (reference: { __lunoraRef: string }) => {
            // eslint-disable-next-line no-underscore-dangle -- the client's own name for a procedure
            const answer = harness.answers[reference.__lunoraRef.split(":", 2)[1] ?? ""];

            return answer === undefined ? await new Promise(() => {}) : await answer();
        },
    };

    return { getClient: () => client } as never;
});

const authFor = (userId: string): AuthValue => {
    return {
        hasToken: true,
        isConfirming: false,
        retryToken: async () => undefined,
        signIn: async () => undefined,
        signOut: async () => undefined,
        status: "signed-in",
        tokenSerial: 0,
        user: { id: userId } as AuthValue["user"],
    };
};

const pull = (title: string, readAs = "u1") => {
    return {
        detail: {
            additions: 1,
            authorLogin: "ada",
            baseBranch: "main",
            baseSha: "b1",
            body: "",
            bodyTruncated: false,
            changedFiles: 1,
            commitCount: 1,
            createdAt: 0,
            deletions: 0,
            draft: false,
            headBranch: "feature",
            headInBaseRepository: true,
            headSha: "h1",
            number: 7,
            repository: "octo/hello",
            state: "open",
            title,
            updatedAt: 0,
            url: "https://host.example/octo/hello/pull/7",
        },
        leftOut: { commits: 0, files: 0 },
        readAs,
        status: "ok",
    };
};

const summary = (number: number) => {
    return { authorLogin: "ada", commentCount: 0, createdAt: 0, draft: false, labels: [], number, repository: "octo/hello", title: `Change ${number}`, updatedAt: 0, url: "" };
};

const checks = { checks: [], rollup: { complete: true, failing: 0, optionalFailing: 0, pending: 0, state: "none", waiting: [] }, status: "ok", total: 0 };

describe("the pull request screens", () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        harness.answers = { getPullRequestChecks: async () => checks };
        container = document.createElement("div");
        root = createRoot(container);
        // React reads this to know the test drives updates through `act`.
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    });

    afterEach(async () => {
        await act(async () => {
            root.unmount();
        });
    });

    const show = async (screen: () => ReactNode, userId = "u1", refreshTick = 0) => {
        const offline = { cache: undefined, isChecking: false, isOffline: false, refreshTick, reportRead: harness.reportRead };
        const page = createElement(OfflineContext, { value: offline }, createElement(screen));

        await act(async () => {
            root.render(createElement(AuthContext, { value: authFor(userId) }, page));
            await drainMicrotasks();
        });
    };

    const settle = async (step: () => void) => {
        await act(async () => {
            step();
            await drainMicrotasks();
        });
    };

    const press = async (name: string) => {
        const button = [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === name);

        if (button === undefined) {
            throw new Error(`No control "${name}" in: ${container.textContent ?? ""}`);
        }

        await settle(() => button.click());
    };

    it("drops the late answer of a read that a reconnect replaced", async () => {
        const late = Promise.withResolvers<unknown>();

        harness.answers["getPullRequest"] = async () => await late.promise;
        await show(PullRequestScreen);
        harness.answers["getPullRequest"] = async () => pull("The title now");
        await show(PullRequestScreen, "u1", 1);
        await settle(() => late.resolve(pull("The title before")));

        expect(container.textContent).toContain("The title now");
        expect(container.textContent).not.toContain("The title before");
    });

    it("drops the late answer of a read that another account's replaced", async () => {
        const late = Promise.withResolvers<unknown>();

        harness.answers["getPullRequest"] = async () => await late.promise;
        await show(PullRequestScreen);
        harness.answers["getPullRequest"] = async () => pull("The second account's title", "u2");
        await show(PullRequestScreen, "u2");
        await settle(() => late.resolve(pull("The first account's title")));

        expect(container.textContent).toContain("The second account's title");
        expect(container.textContent).not.toContain("The first account's title");
    });

    it("shows nothing of an answer the server read for another account", async () => {
        harness.answers["getPullRequest"] = async () => pull("Not yours", "u2");
        await show(PullRequestScreen);

        expect(container.textContent).not.toContain("Not yours");
    });

    it("keeps what it showed when a refresh gets no answer, and clears it when the account may not see it any more", async () => {
        harness.answers["getPullRequest"] = async () => pull("A private title");
        await show(PullRequestScreen);

        harness.answers["getPullRequest"] = async () => {
            throw new TransportError("no envelope");
        };
        await press("Refresh");
        expect(container.textContent).toContain("A private title");
        expect(container.textContent).toContain("No answer from the server");

        harness.answers["getPullRequest"] = async () => {
            return { status: "not_found" };
        };
        await press("Refresh");
        expect(container.textContent).not.toContain("A private title");
        expect(container.textContent).toContain("It does not exist");
    });

    it("reads failed commits and the host's name again on Refresh, not only the pull request", async () => {
        const failed = async () => {
            return { status: "host_error" };
        };

        harness.answers["getDevelopHost"] = async () => {
            throw new TransportError("no envelope");
        };
        harness.answers["getPullRequest"] = async () => pull("Add the thing");
        harness.answers["getPullRequestCommits"] = failed;
        await show(PullRequestScreen);
        await press("Commits");
        expect(container.textContent).toContain("Your Git host could not be reached");

        harness.answers["getDevelopHost"] = async () => {
            return { connected: true, host: { capabilities: { groups: {}, reportedAt: 0, version: 1 }, label: "Host" } };
        };
        harness.answers["getPullRequestCommits"] = async () => {
            return { commits: [{ authorName: "Ada", committedAt: 0, message: "First step", sha: "c1" }], hasMore: false, page: 1, status: "ok" };
        };
        await press("Refresh");
        expect(container.textContent).toContain("First step");

        harness.answers["getPullRequestCommits"] = failed;
        await press("Refresh");
        // Read already, and at the same comparison: it is not read again.
        expect(container.textContent).toContain("First step");
    });

    it("says how to connect the host when it is not connected", async () => {
        harness.answers["getInbox"] = async () => {
            return { status: "not_connected" };
        };
        await show(PullRequestsScreen);

        expect(container.textContent).toContain("is not connected. Connect it in the web app");
        expect(container.textContent).not.toContain("Nothing here.");
    });

    it("adds no page that was asked for before the list was read again", async () => {
        const late = Promise.withResolvers<unknown>();

        harness.answers["getInbox"] = async () => {
            return { hasMore: true, items: [summary(1)], page: 1, status: "ok", total: 2 };
        };
        await show(PullRequestsScreen);
        harness.answers["getInbox"] = async () => await late.promise;
        await press("Load more");
        harness.answers["getInbox"] = async () => {
            return { hasMore: false, items: [summary(3)], page: 1, status: "ok", total: 1 };
        };
        await press("Refresh");
        await settle(() => late.resolve({ hasMore: false, items: [summary(2)], page: 2, status: "ok", total: 2 }));

        expect(container.textContent).toContain("Change 3");
        expect(container.textContent).not.toContain("Change 2");
    });
});
