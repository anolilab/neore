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
import { CONFIRM_AFTER_MS } from "@/pull-requests/merge-rules";
import { unsavedText } from "@/pull-requests/unsaved-text";

import PullRequestScreen from "../../app/pull-requests/[...address]";
import PullRequestsScreen from "../../app/pull-requests/index";

type Answer = (args: unknown) => Promise<unknown>;

const harness = vi.hoisted(() => {
    return {
        /** What each action of the backend answers, by its name; the test sets the ones it needs. */
        answers: {} as Record<string, Answer>,
        /** The review draft's live query: the test hands it a draft as the server would. */
        draft: undefined as ((draft: unknown) => void) | undefined,
        /** The arguments of every merge that was asked for. */
        merges: [] as unknown[],
        reportRead: (_outcome: string) => {},
        /** The segments of the open pull request's route. */
        route: ["octo", "hello", "7"],
        /** Every write of the review, in order: its name, its arguments and the options it was sent with. */
        writes: [] as { args: unknown; name: string; options?: unknown }[],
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
        return { address: harness.route };
    },
}) as never);

// eslint-disable-next-line no-restricted-syntax -- `getClient` reads the app's config and builds the real client, which a test must not
vi.mock(import("@/lib/lunora"), () => {
    const client = {
        action: async (reference: { __lunoraRef: string }, args: unknown) => {
            // eslint-disable-next-line no-underscore-dangle -- the client's own name for a procedure
            const answer = harness.answers[reference.__lunoraRef.split(":", 2)[1] ?? ""];

            return answer === undefined ? await new Promise(() => {}) : await answer(args);
        },
        mutation: async (reference: { __lunoraRef: string }, args: unknown, options: unknown) => {
            // eslint-disable-next-line no-underscore-dangle -- the client's own name for a procedure
            const name = reference.__lunoraRef.split(":", 2)[1] ?? "";

            harness.writes.push({ args, name, options });

            return await harness.answers[name]?.(args);
        },
        /** The draft asked for directly, as `getReviewDraft`. */
        query: async (_reference: unknown, args: unknown) => await harness.answers["getReviewDraft"]?.(args),
        subscribe: (_reference: unknown, _args: unknown, onDraft: (draft: unknown) => void) => {
            harness.draft = onDraft;

            return () => {};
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

const supported = { degradation: "none", supported: true };

const hub = { capabilities: { groups: { inbox: { mine: supported, needsMyReview: supported } }, reportedAt: 0, version: 1 }, label: "Hub" };

const mergeStatus = { autoMergeAllowed: false, autoMergeEnabled: false, methods: ["squash"], stack: null, state: "clean", status: "ok" };

const checks = { checks: [], rollup: { complete: true, failing: 0, optionalFailing: 0, pending: 0, state: "none", waiting: [] }, status: "ok", total: 0 };

describe("the pull request screens", () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        harness.answers = { getMergeStatus: async () => mergeStatus, getPullRequestChecks: async () => checks };
        harness.merges = [];
        harness.route = ["octo", "hello", "7"];
        harness.writes = [];
        unsavedText.clear();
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

    const show = async (screen: () => ReactNode, userId = "u1", refreshTick = 0, isOffline = false) => {
        const offline = { cache: undefined, isChecking: false, isOffline, refreshTick, reportRead: harness.reportRead };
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

    const control = (name: string) => [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === name);

    const field = (name: string) => container.querySelector<HTMLTextAreaElement>(`[aria-label="${CSS.escape(name)}"]`);

    const type = async (name: string, value: string) => {
        await settle(() => {
            const input = field(name);

            // React listens to the native setter, as it does for a person typing.
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(input, value);
            input?.dispatchEvent(new Event("input", { bubbles: true }));
        });
    };

    const press = async (name: string) => {
        const button = control(name);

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
        harness.answers["getDevelopHost"] = async () => {
            return { connected: false, host: hub };
        };
        harness.answers["getInbox"] = async () => {
            return { status: "not_connected" };
        };
        await show(PullRequestsScreen);

        expect(container.textContent).toContain("is not connected. Connect it in the web app");
        expect(container.textContent).not.toContain("Nothing here.");
    });

    describe("several hosts", () => {
        const forge = { capabilities: { groups: { inbox: { mine: supported } }, reportedAt: 0, version: 1 }, label: "Forge" };
        const hosts = (isConnected: boolean) => {
            return {
                connected: isConnected,
                host: hub,
                hosts: [
                    { address: null, connected: isConnected, host: hub },
                    { address: "git.example.com", connected: true, host: forge },
                ],
            };
        };
        const asked: unknown[] = [];

        beforeEach(() => {
            asked.length = 0;
            harness.answers["getInbox"] = async (args) => {
                asked.push(args);

                return { hasMore: false, items: [], page: 1, status: "ok", total: 0 };
            };
        });

        it("lists from the one that is picked, by its address, and only the sections it has", async () => {
            harness.answers["getDevelopHost"] = async () => hosts(true);
            await show(PullRequestsScreen);
            expect(asked).toStrictEqual([{ page: 1, section: "needsMyReview" }]);

            await press("Forge · git.example.com");
            expect(asked.at(-1)).toStrictEqual({ host: "git.example.com", page: 1, section: "mine" });
            expect(control("Needs my review")).toBeUndefined();

            await press("Hub");
            expect(asked.at(-1)).toStrictEqual({ page: 1, section: "needsMyReview" });
        });

        it("opens on the one server that is connected, with no switch to one that is not", async () => {
            harness.answers["getDevelopHost"] = async () => hosts(false);
            await show(PullRequestsScreen);

            expect(asked.at(-1)).toStrictEqual({ host: "git.example.com", page: 1, section: "mine" });
            expect(control("Hub")).toBeUndefined();
        });

        it("reads a pull request with the name and abilities of the host it is on", async () => {
            harness.route = ["git.example.com", "group", "sub", "hello", "7"];
            harness.answers["getDevelopHost"] = async () => hosts(true);
            harness.answers["getPullRequest"] = async (args) => {
                expect(args).toStrictEqual({ number: 7, repository: "git.example.com/group/sub/hello" });

                return { status: "forbidden" };
            };
            await show(PullRequestScreen);

            expect(container.textContent).toContain("Forge refused this.");
        });

        it("names the server of a repository nobody connected, and offers none of another host's abilities", async () => {
            harness.route = ["gone.example.com", "group", "hello", "7"];
            harness.answers["getDevelopHost"] = async () => hosts(true);
            harness.answers["getPullRequest"] = async () => {
                return { status: "not_connected" };
            };
            await show(PullRequestScreen);

            expect(container.textContent).toContain("gone.example.com is not connected.");
        });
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

    it("opens a changed file with its conversation, and goes on to the next one", async () => {
        const fileAt = (path: string, code: string) => {
            return { additions: 1, deletions: 0, patch: `@@ -0,0 +1 @@\n+${code}`, patchState: "full", path, previousPath: null, status: "modified" };
        };

        harness.answers["getPullRequest"] = async () => pull("Add the thing");
        harness.answers["getPullRequestFiles"] = async () => {
            return {
                comparison: { baseBranch: "main", baseSha: "b1", headSha: "h1" },
                files: [fileAt("a.ts", "first()"), fileAt("b.ts", "second()")],
                hasMore: false,
                page: 1,
                status: "ok",
            };
        };
        harness.answers["getReviewThreads"] = async () => {
            const comments = [{ authorLogin: "bo", body: "Why <b>this</b>?", createdAt: 0, id: "c1" }];
            const thread = { canResolve: true, canUnresolve: false, comments, id: "t1", isOutdated: false, isResolved: false, line: 1, path: "a.ts", side: "new", startLine: null };

            return { endCursor: null, hasMore: false, status: "ok", threads: [thread] };
        };
        await show(PullRequestScreen);
        await press("Files");
        await settle(() => [...container.querySelectorAll("button")].find((candidate) => candidate.textContent.startsWith("a.ts"))?.click());

        expect(container.textContent).toContain("+first()");
        // The host's text is text, markup and all.
        expect(container.textContent).toContain("Why <b>this</b>?");

        await press("Next file");

        expect(container.textContent).toContain("+second()");
        expect(container.textContent).not.toContain("Why <b>this</b>?");
    });

    it("shows no diff that was read at another comparison than the one on screen", async () => {
        harness.answers["getPullRequest"] = async () => pull("Add the thing");
        harness.answers["getPullRequestFiles"] = async () => {
            return { comparison: { baseBranch: "main", baseSha: "b1", headSha: "h2" }, files: [], hasMore: false, page: 1, status: "ok" };
        };
        await show(PullRequestScreen);
        await press("Files");

        expect(container.textContent).toContain("This pull request has changed since it was read.");
        expect(container.textContent).not.toContain("No changed files.");
    });

    describe("merging", () => {
        /** Opens a pull request that may be merged; the merge answers with `answer`. */
        const open = async (answer: Answer) => {
            harness.answers["getDevelopHost"] = async () => {
                const groups = { merge: { now: { degradation: "none", supported: true } } };

                return { connected: true, host: { capabilities: { groups, reportedAt: 0, version: 1 }, label: "Host" } };
            };
            harness.answers["getPullRequest"] = async () => pull("Add the thing");
            harness.answers["mergePullRequest"] = async (args) => {
                harness.merges.push(args);

                return await answer(args);
            };
            await show(PullRequestScreen);
        };

        beforeEach(() => {
            vi.useFakeTimers();
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        /** The time a person takes to read the confirmation. */
        const readConfirmation = async () => {
            await settle(() => vi.advanceTimersByTime(CONFIRM_AFTER_MS));
        };

        it("takes no press on a confirmation that has just opened, so a double tap does not merge", async () => {
            await open(async () => {
                return { sha: null, status: "ok" };
            });
            await press("Merge…");
            await settle(() => vi.advanceTimersByTime(CONFIRM_AFTER_MS - 1));
            await press("Merge now");

            expect(harness.merges).toHaveLength(0);
        });

        it("says the host's abilities could not be read, instead of only leaving the merge out", async () => {
            await open(async () => {
                return { sha: null, status: "ok" };
            });
            harness.answers["getDevelopHost"] = async () => {
                throw new TransportError("no envelope");
            };
            await show(PullRequestScreen, "u2");
            harness.answers["getPullRequest"] = async () => pull("Add the thing", "u2");
            await press("Refresh");

            expect(control("Merge…")).toBeUndefined();
            expect(container.textContent).toContain("controls such as merging are missing here");
        });

        it("merges only after a second press that was shown the title and the branch, once, at the comparison on screen", async () => {
            await open(async () => {
                return { sha: null, status: "ok" };
            });
            await press("Merge…");

            const dialog = container.querySelector('[role="dialog"]');

            expect(dialog?.textContent).toContain("Add the thing");
            expect(dialog?.textContent).toContain("Target branch: main");
            expect(harness.merges).toHaveLength(0);

            await readConfirmation();

            const confirm = control("Merge now");

            await settle(() => {
                confirm?.click();
                confirm?.click();
            });

            expect(harness.merges).toStrictEqual([
                { expected: { baseBranch: "main", baseSha: "b1", headSha: "h1" }, headSha: "h1", method: "squash", number: 7, repository: "octo/hello" },
            ]);
            expect(container.textContent).toContain("Merged on Host.");
            expect(control("Merge…")).toBeUndefined();
        });

        it("closes a confirmation when a newer read replaces what it was opened over", async () => {
            await open(async () => {
                return { sha: null, status: "ok" };
            });
            await press("Merge…");
            await show(PullRequestScreen, "u1", 1);

            expect(container.querySelector('[role="dialog"]')).toBeNull();
            expect(harness.merges).toHaveLength(0);
        });

        it("does not offer the merge while a required check fails, and says so", async () => {
            harness.answers["getPullRequestChecks"] = async () => {
                return { ...checks, rollup: { ...checks.rollup, failing: 1, state: "failing" } };
            };
            await open(async () => {
                return { sha: null, status: "ok" };
            });

            expect(control("Merge…")?.disabled).toBe(true);
            expect(container.textContent).toContain("A required check is failing");
        });

        it("says to look on the host when no answer came, and does not ask again by itself", async () => {
            await open(async () => {
                throw new TransportError("no envelope");
            });
            await press("Merge…");
            await readConfirmation();
            await press("Merge now");

            expect(container.textContent).toContain("Look on Host before you try again");
            expect(harness.merges).toHaveLength(1);
        });
    });

    describe("reviewing", () => {
        const patch = "@@ -1,2 +1,2 @@\n keep\n-old\n+new";
        const comparison = { baseBranch: "main", baseSha: "b1", headSha: "h1" };

        beforeEach(() => {
            const review = { lineComments: supported, verdictApprove: supported, verdictComment: supported };

            harness.answers["getDevelopHost"] = async () => {
                return { connected: true, host: { capabilities: { groups: { review }, reportedAt: 0, version: 1 }, label: "Host" } };
            };
            harness.answers["getPullRequest"] = async () => pull("Add the thing");
            harness.answers["getPullRequestFiles"] = async () => {
                const file = { additions: 1, deletions: 1, patch, patchState: "full", path: "a.ts", previousPath: null, status: "modified" };

                return { comparison, files: [file], hasMore: false, page: 1, status: "ok" };
            };
            harness.answers["getReviewThreads"] = async () => {
                const comments = [{ authorLogin: "bo", body: "Why this?", createdAt: 0, id: "c1" }];
                const thread = { canResolve: true, canUnresolve: false, comments, id: "t1", isOutdated: false, isResolved: false, line: 1, path: "a.ts", side: "new", startLine: null };

                return { endCursor: null, hasMore: false, status: "ok", threads: [thread] };
            };
        });

        const draft = { body: "", comments: [], commitId: "h1", id: "r1", revision: 1, submitting: false, updatedAt: 0, verdict: "approve" };

        const openComposer = async () => {
            await show(PullRequestScreen);
            await settle(() => harness.draft?.(null));
            await press("Files");
            await settle(() => [...container.querySelectorAll("button")].find((candidate) => candidate.textContent?.startsWith("a.ts"))?.click());
            await settle(() => container.querySelector<HTMLButtonElement>('[aria-label="Added line 2: new"]')?.click());
            await press("Comment");
        };

        it("saves a comment on the line chosen into the shared draft, on the commit shown, and keeps the text when that fails", async () => {
            await openComposer();
            expect(container.textContent).toContain("Why this?");

            harness.answers["saveDraftComment"] = async () => {
                throw new TransportError("no envelope");
            };
            await type("Your comment", "Rename this");
            await press("Save to your review");
            expect(field("Your comment")?.value).toBe("Rename this");
            expect(container.textContent).toContain("No answer came, so it may or may not be saved.");

            // The draft has no such comment: the save had not gone through, so it is made again.
            harness.answers["getReviewDraft"] = async () => null;
            harness.answers["saveDraftComment"] = async () => {
                return { commentId: "d1", revision: 1, status: "ok" };
            };
            await press("Save to your review");
            expect(field("Your comment")).toBeNull();
            expect(harness.writes.at(-1)).toStrictEqual({
                args: {
                    body: "Rename this",
                    commitId: "h1",
                    line: 2,
                    number: 7,
                    path: "a.ts",
                    place: { new: 2, old: 3 },
                    repository: "octo/hello",
                    side: "new",
                    startLine: null,
                },
                name: "saveDraftComment",
                options: { onlineOnly: true },
            });
        });

        it("does not add a comment twice whose save went through without an answer", async () => {
            await openComposer();
            harness.answers["saveDraftComment"] = async () => {
                throw new TransportError("no envelope");
            };
            await type("Your comment", "Rename this");
            await press("Save to your review");

            const saved = { body: "Rename this", createdAt: 0, id: "d1", line: 2, path: "a.ts", side: "new", startLine: null };

            harness.answers["getReviewDraft"] = async () => {
                return { ...draft, comments: [saved] };
            };
            await press("Save to your review");

            expect(harness.writes).toHaveLength(1);
            expect(field("Your comment")).toBeNull();
        });

        it("keeps the first line of a comment on several lines when its text is changed", async () => {
            const comments = [{ body: "Both of these", createdAt: 0, id: "d1", line: 2, path: "a.ts", side: "new", startLine: 1 }];

            harness.answers["saveDraftComment"] = async (args) => {
                harness.writes.push({ args, name: "saveDraftComment" });

                return { commentId: "d1", revision: 2, status: "ok" };
            };
            await show(PullRequestScreen);
            await settle(() => harness.draft?.({ ...draft, comments }));
            await press("Files");
            await settle(() => [...container.querySelectorAll("button")].find((candidate) => candidate.textContent?.startsWith("a.ts"))?.click());
            await press("Edit");
            await type("Your comment", "Both of these, please");
            await press("Save to your review");

            expect(harness.writes[0]?.args).toMatchObject({ body: "Both of these, please", commentId: "d1", line: 2, side: "new", startLine: 1 });
        });

        it("leaves another line's box alone when a cancelled save ends", async () => {
            const slow = Promise.withResolvers<unknown>();

            await openComposer();
            harness.answers["saveDraftComment"] = async () => await slow.promise;
            await type("Your comment", "Rename this");
            await press("Save to your review");
            await press("Cancel");
            await settle(() => container.querySelector<HTMLButtonElement>('[aria-label="Line 1: keep"]')?.click());
            await press("Comment");
            await type("Your comment", "About the first line");
            await settle(() => slow.resolve({ status: "too_many" }));

            expect(field("Your comment")?.value).toBe("About the first line");
            expect(container.textContent).not.toContain("too long to keep");
        });

        const openReview = async () => {
            harness.answers["submitReview"] = async (args) => {
                harness.writes.push({ args, name: "submitReview" });

                return { reviewUrl: null, status: "ok" };
            };
            await show(PullRequestScreen);
            await settle(() => harness.draft?.(draft));
            await press("Review");
            await type("Summary", "Looks good");
        };

        it("stores the summary being typed, then submits once, for this account at the comparison on screen", async () => {
            harness.answers["setDraftReview"] = async () => {
                return { commentId: null, revision: 2, status: "ok" };
            };
            await openReview();
            await press("Submit review");

            expect(harness.writes.map(({ name }) => name)).toStrictEqual(["setDraftReview", "submitReview"]);
            expect(harness.writes[0]?.args).toStrictEqual({ body: "Looks good", commitId: "h1", number: 7, repository: "octo/hello" });
            expect(harness.writes[1]?.args).toStrictEqual({ confirmedBy: "u1", expected: comparison, number: 7, repository: "octo/hello" });
            expect(container.textContent).toContain("The review is on Host now.");
        });

        it("keeps a summary it just stored while the live draft still shows the one before", async () => {
            harness.answers["setDraftReview"] = async () => {
                return { commentId: null, revision: 2, status: "ok" };
            };
            await openReview();
            await press("○ Comment only");
            await press("● Approve");

            expect(harness.writes.map(({ args }) => args)).toMatchObject([
                { body: "Looks good", verdict: "comment" },
                { body: "Looks good", verdict: "approve" },
            ]);
        });

        it("does not bring a summary back once its draft was submitted or discarded elsewhere", async () => {
            harness.answers["setDraftReview"] = async () => {
                return { commentId: null, revision: 1, status: "ok" };
            };
            await show(PullRequestScreen);
            await settle(() => harness.draft?.(null));
            await press("Review");
            await type("Summary", "Looks good");
            await press("○ Approve");
            expect(field("Summary")?.value).toBe("Looks good");

            await settle(() => harness.draft?.({ ...draft, body: "Looks good" }));
            await settle(() => harness.draft?.(null));

            expect(field("Summary")?.value).toBe("");
        });

        const Elsewhere = () => null;

        it("saves the summary when the screen is left with the box still in focus", async () => {
            harness.answers["setDraftReview"] = async () => {
                return { commentId: null, revision: 2, status: "ok" };
            };
            await openReview();
            await show(Elsewhere);

            expect(harness.writes.map(({ args }) => args)).toStrictEqual([{ body: "Looks good", commitId: "h1", number: 7, repository: "octo/hello" }]);
        });

        it("shows a summary again that could not be saved on the way out", async () => {
            harness.answers["setDraftReview"] = async () => {
                throw new TransportError("no envelope");
            };
            await openReview();
            await show(Elsewhere);
            await show(PullRequestScreen);
            await settle(() => harness.draft?.(draft));
            await press("Review");

            expect(field("Summary")?.value).toBe("Looks good");
        });

        it("writes nothing on the way out for an account that signed out", async () => {
            await openReview();
            // As sign-out does (`auth-context.tsx`), before the screen goes.
            unsavedText.clear();
            await show(Elsewhere);

            expect(harness.writes).toStrictEqual([]);
        });

        it("submits nothing when the summary could not be stored", async () => {
            harness.answers["setDraftReview"] = async () => {
                return { status: "too_many" };
            };
            await openReview();
            await press("Submit review");

            expect(harness.writes.map(({ name }) => name)).toStrictEqual(["setDraftReview"]);
            expect(field("Summary")?.value).toBe("Looks good");
        });
    });

    describe("answering conversations and marking files", () => {
        const comparison = { baseBranch: "main", baseSha: "b1", headSha: "h1" };
        const calls: { args: unknown; name: string }[] = [];

        /** Records what an action was asked, and answers with `answer`. */
        const take = (name: string, answer: Answer) => {
            harness.answers[name] = async (args) => {
                calls.push({ args, name });

                return await answer(args);
            };
        };

        beforeEach(() => {
            const review = { replies: supported, resolveThreads: supported, viewedMarks: supported };

            calls.length = 0;
            harness.answers["getDevelopHost"] = async () => {
                return { connected: true, host: { capabilities: { groups: { review }, reportedAt: 0, version: 1 }, label: "Host" } };
            };
            harness.answers["getPullRequest"] = async () => pull("Add the thing");
            harness.answers["getPullRequestFiles"] = async () => {
                const file = { additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+new", patchState: "full", path: "a.ts", previousPath: null, status: "modified" };

                return { comparison, files: [file], hasMore: false, page: 1, status: "ok" };
            };
            harness.answers["getReviewThreads"] = async () => {
                const comments = [{ authorLogin: "bo", body: "Why this?", createdAt: 0, id: "c1" }];
                const thread = { canResolve: true, canUnresolve: false, comments, id: "t1", isOutdated: false, isResolved: false, line: 1, path: "a.ts", side: "new", startLine: null };

                return { endCursor: null, hasMore: false, status: "ok", threads: [thread] };
            };
            // The marks come on two pages: a file's mark can be on the later one.
            harness.answers["getViewedFiles"] = async (args) => {
                if ((args as { after?: string }).after === undefined) {
                    return { endCursor: "next", files: [], hasMore: true, status: "ok" };
                }

                return { endCursor: null, files: [{ path: "a.ts", state: "changed" }], hasMore: false, status: "ok" };
            };
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        const openFile = async () => {
            await press("Files");
            await settle(() => [...container.querySelectorAll("button")].find((candidate) => candidate.textContent?.startsWith("a.ts"))?.click());
        };

        it("posts a reply once per press, keeps the text when no answer came, and shows the reply without reading the list again", async () => {
            take("replyToReviewThread", async () => {
                throw new TransportError("no envelope");
            });
            await show(PullRequestScreen);
            await openFile();
            await press("Reply");
            await type("Your reply", "Because of that");

            const send = control("Send reply");

            await settle(() => {
                send?.click();
                send?.click();
            });
            expect(calls).toStrictEqual([{ args: { body: "Because of that", commentId: "c1", number: 7, repository: "octo/hello" }, name: "replyToReviewThread" }]);
            expect(container.textContent).toContain("Look there before you try again");
            expect(field("Your reply")?.value).toBe("Because of that");

            take("replyToReviewThread", async () => {
                return { commentId: "c2", status: "ok" };
            });
            harness.answers["getReviewThreads"] = async () => {
                throw new Error("read again");
            };
            await press("Send reply");
            expect(field("Your reply")).toBeNull();
            expect(container.textContent).toContain("Because of that");
        });

        it("resolves a conversation and offers to reopen it; a refusal shows the host's reason", async () => {
            take("setReviewThreadResolved", async () => {
                return { status: "ok" };
            });
            await show(PullRequestScreen);
            await openFile();
            await press("Resolve");
            expect(calls).toStrictEqual([{ args: { resolved: true, threadId: "t1" }, name: "setReviewThreadResolved" }]);

            take("setReviewThreadResolved", async () => {
                return { reason: "Locked by an owner", status: "rejected" };
            });
            await press("Reopen");
            expect(calls.at(-1)?.args).toStrictEqual({ resolved: false, threadId: "t1" });
            expect(container.textContent).toContain("Host did not accept this: Locked by an owner");
            expect(control("Reopen")).toBeDefined();
        });

        it("marks a file as viewed at the comparison on screen, and back", async () => {
            take("setFileViewed", async () => {
                return { status: "ok" };
            });
            await show(PullRequestScreen);
            await openFile();
            await press("☐ Viewed, but changed since");
            await press("☑ Viewed");

            expect(calls.map(({ args }) => args)).toStrictEqual([
                { expected: comparison, number: 7, path: "a.ts", repository: "octo/hello", viewed: true },
                { expected: comparison, number: 7, path: "a.ts", repository: "octo/hello", viewed: false },
            ]);
            expect(control("☐ Viewed")).toBeDefined();
        });

        it("keeps showing what was done when a read from before it lands later, until a newer read answers", async () => {
            vi.useFakeTimers({ now: 1000, toFake: ["Date"] });

            const threads = harness.answers["getReviewThreads"];
            const older = Promise.withResolvers<undefined>();

            take("setReviewThreadResolved", async () => {
                return { status: "ok" };
            });
            await show(PullRequestScreen);
            await openFile();
            harness.answers["getReviewThreads"] = async (args) => {
                await older.promise;

                return await threads?.(args);
            };
            await press("Refresh");
            vi.setSystemTime(2000);
            await press("Resolve");
            await settle(() => older.resolve(undefined));
            expect(control("Reopen")).toBeDefined();

            // Reopened on the web since: this read started after the change, so it is the one to believe.
            vi.setSystemTime(3000);
            await press("Refresh");
            expect(control("Resolve")).toBeDefined();
        });

        it("keeps a mark made while an older read of the marks was out, and reads them again on Refresh", async () => {
            vi.useFakeTimers({ now: 1000, toFake: ["Date"] });

            const marked = Promise.withResolvers<unknown>();

            take("setFileViewed", async () => await marked.promise);
            await show(PullRequestScreen);
            await openFile();
            await press("☐ Viewed, but changed since");
            await press("Refresh");
            vi.setSystemTime(2000);
            await settle(() => marked.resolve({ status: "ok" }));
            expect(control("☑ Viewed")).toBeDefined();

            vi.setSystemTime(3000);
            await press("Refresh");
            expect(control("☐ Viewed, but changed since")).toBeDefined();
        });

        const replyAndLeave = async (answer: Answer) => {
            const slow = Promise.withResolvers<undefined>();

            take("replyToReviewThread", async (args) => {
                await slow.promise;

                return await answer(args);
            });
            await show(PullRequestScreen);
            await openFile();
            await press("Reply");
            await type("Your reply", "Because of that");
            await press("Send reply");
            await show(() => null);

            return slow;
        };

        const reopenReply = async () => {
            await show(PullRequestScreen);
            await openFile();
            await press("Reply");
        };

        it("does not offer a posted reply again when the screen was left before the answer", async () => {
            const slow = await replyAndLeave(async () => {
                return { commentId: "c2", status: "ok" };
            });

            await settle(() => slow.resolve(undefined));
            await reopenReply();

            expect(field("Your reply")?.value).toBe("");
        });

        it("warns about a reply that may have been posted, before and after its answer failed to come", async () => {
            const slow = await replyAndLeave(async () => {
                throw new TransportError("no envelope");
            });

            await reopenReply();
            expect(field("Your reply")?.value).toBe("Because of that");
            expect(container.textContent).toContain("may have taken this. Look there");

            await show(() => null);
            await settle(() => slow.resolve(undefined));
            await reopenReply();
            expect(container.textContent).toContain("may have taken this. Look there");
        });

        it("offers none of these while offline", async () => {
            await show(PullRequestScreen);
            await openFile();
            await show(PullRequestScreen, "u1", 0, true);

            expect(["Reply", "Resolve", "☐ Viewed, but changed since"].map((name) => control(name)?.disabled)).toStrictEqual([true, true, true]);
        });
    });
});
