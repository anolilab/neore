/** A failed refresh keeps the page a write was made on; only a page that never loaded is replaced by the failure notice. */

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import PullRequestView from "./pull-request-view";

const { account, capability, denials, filesStores, grant, pull } = vi.hoisted(() => {
    return {
        account: { current: "user" },
        capability: { on: false },
        denials: new Map<string, { at: number; status: string }>(),
        filesStores: { seen: [] as unknown[] },
        grant: { by: {} as Record<string, number>, current: 0 },
        pull: { current: {} as Record<string, unknown> },
    };
});

vi.mock("@lingui/core/macro", () => {
    return { plural: (_count: number, forms: { other: string }) => forms.other };
});

vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { i18n: { _: String, locale: "en" }, t: text };
        },
    };
});

vi.mock("@neore/backend/source-control/capabilities", () => {
    return { isHostCapabilityAvailable: () => capability.on };
});

vi.mock("../lib/use-develop", () => {
    return {
        codedDenial: (thrown: unknown) => ((thrown as { code?: string } | undefined)?.code === "UNAUTHORIZED" ? "signed_out" : undefined),
        useDevelopGrant: (forAccount?: string) => grant.current + (grant.by[forAccount ?? ""] ?? 0),
        useDevelopUser: () => account.current,
        pullDenialOf: (owner: string, at: number) => {
            const denial = denials.get(owner);

            return denial !== undefined && at <= denial.at ? denial.status : undefined;
        },
        rememberPullDenial: (owner: string, at: number, status: string) => {
            denials.set(owner, { at, status });
        },
        usePullRequest: () => {
            const current = { dataUpdatedAt: 1, ...pull.current } as { dataUpdatedAt: number };

            // The count of reads answered, which follows the test's own marks of "a newer response".
            return { ...current, response: { count: current.dataUpdatedAt, query: undefined } };
        },
    };
});

vi.mock("../lib/use-request-noun", () => {
    return { useRequestNoun: () => "pull request" };
});

vi.mock("./failure-notice", () => {
    return { default: () => <p>Failure notice</p> };
});

vi.mock("./ask-about-file", () => {
    return { default: ({ children }: { children: unknown }) => children };
});
vi.mock("./checks-tab", () => {
    return { default: () => null };
});

vi.mock("./conversation", () => {
    return { default: () => null };
});

vi.mock("./commits-tab", () => {
    return { default: () => null };
});

vi.mock("./files-tab", () => {
    return {
        default: ({ stores }: { stores: unknown }) => {
            filesStores.seen.push(stores);

            // A box with text typed in it that only a remount of the tab would empty.
            return <textarea aria-label="Draft comment" />;
        },
    };
});

vi.mock("../lib/findings-context", () => {
    return { FindingsProvider: ({ children }: { children: unknown }) => children };
});

vi.mock("./findings-tab", () => {
    return {
        default: ({ onOpenGuide }: { onOpenGuide: () => void }) => (
            <button onClick={onOpenGuide} type="button">
                Go to the guide
            </button>
        ),
        FindingsLabel: () => <>Findings</>,
    };
});

vi.mock("./guide-tab", () => {
    return { default: () => null };
});

vi.mock("./turn-card", () => {
    return {
        default: ({
            onOpenTab,
            stale,
            summary,
        }: {
            onOpenTab: (tab: "checks") => (() => void) | undefined;
            stale?: boolean;
            summary?: readonly [string | null, (next: string | null) => void];
        }) => (
            <>
                <p>{stale ? "Merge disabled" : "Merge enabled"}</p>
                <p>{stale ? "Review disabled" : "Review enabled"}</p>
                <p>{stale ? "Start disabled" : "Start enabled"}</p>
                <textarea aria-label="Review summary" onChange={(event) => summary?.[1](event.target.value)} value={summary?.[0] ?? ""} />
                <button onClick={onOpenTab("checks")} type="button">
                    Open checks
                </button>
            </>
        ),
    };
});

vi.mock("./pull-request-actions-panel", () => {
    return {
        hasPullRequestActions: () => true,
        default: ({ pull: target }: { pull: { editing?: readonly [{ title: string } | null, (next: unknown) => void]; stale?: boolean } }) => (
            <>
                <p>{target.stale ? "Edit disabled" : "Edit enabled"}</p>
                {/* The edit held by the page, shown the way the dialog shows it. */}
                <input
                    aria-label="Edit title"
                    onChange={(event) =>
                        target.editing?.[1]({ body: "", original: { body: "", title: "Saved title" }, title: event.target.value, truncated: false })
                    }
                    value={target.editing?.[0]?.title ?? ""}
                />
            </>
        ),
    };
});

const detail = {
    additions: 1,
    authorLogin: "alice",
    baseBranch: "main",
    baseSha: "base1",
    body: "",
    bodyTruncated: false,
    changedFiles: 1,
    commitCount: 1,
    deletions: 0,
    draft: false,
    headBranch: "feature",
    headSha: "abc",
    number: 7,
    repository: "octo/hello",
    state: "open",
    title: "Saved title",
    url: "https://github.com/octo/hello/pull/7",
};

/** The tabs measure themselves with a ResizeObserver, which jsdom lacks. */
const stubResizeObserver = () => {
    vi.stubGlobal(
        "ResizeObserver",
        /* eslint-disable class-methods-use-this, @stylistic/lines-between-class-members -- the stub only has to be constructible; its methods do nothing and need no receiver */
        class {
            disconnect() {}
            observe() {}
            unobserve() {}
        },
        /* eslint-enable class-methods-use-this, @stylistic/lines-between-class-members */
    );
};

const renderView = () =>
    render(
        <PullRequestView
            host={{ capabilities: {}, label: "GitHub", limits: { commits: 250, files: 3000, reviewers: 15 }, requestNoun: "pull request" } as never}
            number={7}
            onTabChange={() => {}}
            repository="octo/hello"
            tab={undefined}
        />,
    );

const renderAgain = (view: ReturnType<typeof renderView>, tab?: "checks" | "findings" | "guide") =>
    view.rerender(
        <PullRequestView
            host={{ capabilities: {}, label: "GitHub", limits: { commits: 250, files: 3000, reviewers: 15 }, requestNoun: "pull request" } as never}
            number={7}
            onTabChange={() => {}}
            repository="octo/hello"
            tab={tab}
        />,
    );

const renderOnTab = (view: ReturnType<typeof renderView> | undefined, tab: "commits" | "files", head = "abc") => {
    const element = (
        <PullRequestView
            host={{ capabilities: {}, label: "GitHub", limits: { commits: 250, files: 3000, reviewers: 15 }, requestNoun: "pull request" } as never}
            number={7}
            onTabChange={() => {}}
            repository="octo/hello"
            tab={tab}
        />
    );

    pull.current = { data: { detail: { ...detail, headSha: head }, leftOut: [], status: "ok" }, isError: false };

    return view === undefined ? render(element) : (view.rerender(element), view);
};

const lastStores = () => filesStores.seen.at(-1);

describe("PullRequestView: analytics capture", () => {
    it("leaves out the whole page, whose titles, branches, paths and code are a repository's", () => {
        stubResizeObserver();
        pull.current = { data: { detail, leftOut: [], status: "ok" }, isError: false };
        renderView();

        const page = screen.getByRole("article", { name: "Saved title" });

        expect(page.className).toContain("ph-no-capture");
        expect(page.textContent).toContain("feature");
    });
});

describe("PullRequestView: the text in progress in the Files tab", () => {
    beforeEach(() => {
        denials.clear();
        account.current = "user";
        grant.current = 0;
        grant.by = {};
        capability.on = true;
        filesStores.seen = [];
        stubResizeObserver();
    });

    it("keeps the stores across a visit to another tab and a new revision", () => {
        const view = renderOnTab(undefined, "files");
        const first = lastStores();

        expect(first).toBeDefined();

        renderOnTab(view, "commits");
        renderOnTab(view, "files", "def");

        expect(lastStores()).toBe(first);
    });

    it("reads the header again from Try again beside the out-of-date note, and keeps the text typed in the tab", async () => {
        const user = userEvent.setup();

        const refetch = vi.fn();
        const element = () => (
            <PullRequestView
                host={{ capabilities: {}, label: "GitHub", limits: { commits: 250, files: 3000, reviewers: 15 }, requestNoun: "pull request" } as never}
                number={7}
                onTabChange={() => {}}
                repository="octo/hello"
                tab="files"
            />
        );

        pull.current = { data: { detail, leftOut: [], status: "ok" }, isError: true, isFetching: false, refetch };

        const view = render(element());
        const draft = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Draft comment" });

        await user.clear(draft);
        await user.type(draft, "unsaved text");
        await user.click(screen.getByRole("button", { name: "Try again" }));

        expect(refetch).toHaveBeenCalledTimes(1);

        // The read worked: the note and its button go, and the very same box is still there with its text.
        pull.current = { data: { detail, leftOut: [], status: "ok" }, isError: false, isFetching: false, refetch };
        view.rerender(element());

        expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
        expect(screen.getByRole("textbox", { name: "Draft comment" })).toBe(draft);
        expect(draft.value).toBe("unsaved text");
    });

    it("says a retry is running while the header is read again, so the notice that stays on screen is not taken for the old failure", () => {
        pull.current = { data: { detail, leftOut: [], status: "ok" }, isError: true, isFetching: true, refetch: vi.fn() };

        render(
            <PullRequestView
                host={{ capabilities: {}, label: "GitHub", limits: { commits: 250, files: 3000, reviewers: 15 }, requestNoun: "pull request" } as never}
                number={7}
                onTabChange={() => {}}
                repository="octo/hello"
                tab="files"
            />,
        );

        expect(screen.getByText("Retrying…").getAttribute("aria-live")).toBe("polite");
    });

    it("moves focus to the header when a successful refresh takes the focused Try again button away, and leaves it where the reader put it", async () => {
        const user = userEvent.setup();

        const refetch = vi.fn();
        const element = () => (
            <PullRequestView
                host={{ capabilities: {}, label: "GitHub", limits: { commits: 250, files: 3000, reviewers: 15 }, requestNoun: "pull request" } as never}
                number={7}
                onTabChange={() => {}}
                repository="octo/hello"
                tab="description"
            />
        );
        const failed = { data: { detail, leftOut: [], status: "ok" }, isError: true, isFetching: false, refetch };
        const worked = { ...failed, isError: false };

        pull.current = failed;

        const view = render(element());
        const retry = screen.getByRole("button", { name: "Try again" });

        retry.focus();
        await user.click(retry);
        pull.current = worked;
        view.rerender(element());

        expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
        const { activeElement } = document;

        expect(activeElement).not.toBe(document.body);
        // eslint-disable-next-line testing-library/no-node-access -- the header has no role to query it by
        expect(activeElement).toBe(screen.getByRole("heading", { name: "Saved title" }).closest("header"));

        // Focus the reader moved on to before the refresh ended stays there.
        pull.current = failed;
        view.rerender(element());
        screen.getByRole("button", { name: "Try again" }).focus();
        screen.getByRole("tab", { name: "Description" }).focus();
        pull.current = worked;
        view.rerender(element());

        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(screen.getByRole("tab", { name: "Description" }));
    });

    it("starts with fresh stores for another account", () => {
        const view = renderOnTab(undefined, "files");
        const first = lastStores();

        account.current = "other";
        renderOnTab(view, "files");

        expect(lastStores()).not.toBe(first);
    });

    it("starts with fresh stores after the access grant ended", () => {
        const view = renderOnTab(undefined, "files");
        const first = lastStores();

        grant.current = 1;
        renderOnTab(view, "files");

        expect(lastStores()).not.toBe(first);
    });

    it("keeps the stores, and the text in them, when the grant ended for another account", () => {
        const view = renderOnTab(undefined, "files");
        const first = lastStores();

        grant.by["someone-else"] = 1;
        renderOnTab(view, "files");

        expect(lastStores()).toBe(first);

        grant.by.user = 1;
        renderOnTab(view, "files");

        expect(lastStores()).not.toBe(first);
    });

    it("keeps the stores and the unsaved text through a denial for the same account and grant, hiding the page meanwhile", () => {
        const view = renderOnTab(undefined, "files");
        const first = lastStores();

        const { draftEdits } = first as { draftEdits: { get: (key: string) => { text: string } | undefined; open: (key: string, text: string) => void } };

        draftEdits.open("c1", "unsaved text");
        pull.current = { data: { status: "forbidden" }, isError: false };
        view.rerender(
            <PullRequestView
                host={{ capabilities: {}, label: "GitHub", limits: { commits: 250, files: 3000, reviewers: 15 }, requestNoun: "pull request" } as never}
                number={7}
                onTabChange={() => {}}
                repository="octo/hello"
                tab="files"
            />,
        );

        // The protected page and its actions are gone while access is denied.
        expect(screen.getByText("Failure notice")).toBeTruthy();
        expect(screen.queryByText("Saved title")).toBeNull();
        expect(screen.queryByRole("textbox", { name: "Draft comment" })).toBeNull();

        renderOnTab(view, "files");

        expect(lastStores()).toBe(first);
        expect(draftEdits.get("c1")?.text).toBe("unsaved text");
    });

    it("keeps the title edit and the review summary through a denial for the same account and grant, and drops them for another account or grant", async () => {
        const user = userEvent.setup();

        const view = renderOnTab(undefined, "files");

        // The part is shut until asked for, and mounted all the same.
        await user.click(screen.getByRole("button", { name: "Edit, labels, reviewers" }));
        await user.clear(screen.getByRole("textbox", { name: "Edit title" }));
        await user.type(screen.getByRole("textbox", { name: "Edit title" }), "My new title");
        await user.clear(screen.getByRole("textbox", { name: "Review summary" }));
        await user.type(screen.getByRole("textbox", { name: "Review summary" }), "My summary");

        pull.current = { data: { status: "forbidden" }, isError: false };
        renderAgain(view);

        // The panels are replaced by the notice, so the text is not on screen.
        expect(screen.getByText("Failure notice")).toBeTruthy();
        expect(screen.queryByRole("textbox", { name: "Edit title" })).toBeNull();

        renderOnTab(view, "files");

        expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Edit title" }).value).toBe("My new title");
        expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Review summary" }).value).toBe("My summary");

        // The grant ended: nothing typed under it comes back.
        grant.current = 1;
        renderOnTab(view, "files");

        expect(screen.getByRole<HTMLInputElement>("textbox", { name: "Edit title" }).value).toBe("");
        expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Review summary" }).value).toBe("");
    });
});

describe("PullRequestView refresh failure", () => {
    beforeEach(() => {
        capability.on = false;
        denials.clear();
    });

    it("keeps the page, says it may be out of date, and disables merging, when a refetch fails with an error that is not a refusal", () => {
        pull.current = { data: { detail, leftOut: [], status: "ok" }, isError: true };
        renderView();

        expect(screen.getByText("Saved title")).toBeTruthy();
        expect(screen.queryByText("Failure notice")).toBeNull();
        expect(screen.getByRole("status").textContent).toContain("out of date");
        expect(screen.getByText("Merge disabled")).toBeTruthy();
    });

    it("shows the failure notice when the page never loaded", () => {
        pull.current = { data: undefined, isError: true };
        renderView();

        expect(screen.getByText("Failure notice")).toBeTruthy();
    });

    it("keeps the page, and so what is typed in its tabs, when a refresh is answered as rate limited", () => {
        pull.current = { data: { detail, leftOut: [], status: "ok" }, isError: false };

        const view = renderView();

        pull.current = { data: { status: "rate_limited" }, isError: false };
        view.rerender(
            <PullRequestView
                host={{ capabilities: {}, label: "GitHub", limits: { commits: 250, files: 3000, reviewers: 15 }, requestNoun: "pull request" } as never}
                number={7}
                onTabChange={() => {}}
                repository="octo/hello"
                tab={undefined}
            />,
        );

        expect(screen.getByText("Saved title")).toBeTruthy();
        expect(screen.queryByText("Failure notice")).toBeNull();
        expect(screen.getByRole("status").textContent).toContain("out of date");
    });

    it("replaces the page when a refresh says access is gone", () => {
        pull.current = { data: { detail, leftOut: [], status: "ok" }, isError: false };

        const view = renderView();

        pull.current = { data: { status: "forbidden" }, isError: false };
        view.rerender(
            <PullRequestView
                host={{ capabilities: {}, label: "GitHub", limits: { commits: 250, files: 3000, reviewers: 15 }, requestNoun: "pull request" } as never}
                number={7}
                onTabChange={() => {}}
                repository="octo/hello"
                tab={undefined}
            />,
        );

        expect(screen.getByText("Failure notice")).toBeTruthy();
        expect(screen.queryByText("Saved title")).toBeNull();
    });

    it("disables merging while the page on screen is the last confirmed one and a refresh was refused, since it may have been retargeted", () => {
        pull.current = { data: { detail, leftOut: [], status: "ok" }, isError: false };

        const view = renderView();

        expect(screen.getByText("Merge enabled")).toBeTruthy();

        pull.current = { data: { status: "rate_limited" }, isError: false };
        view.rerender(
            <PullRequestView
                host={{ capabilities: {}, label: "GitHub", limits: { commits: 250, files: 3000, reviewers: 15 }, requestNoun: "pull request" } as never}
                number={7}
                onTabChange={() => {}}
                repository="octo/hello"
                tab={undefined}
            />,
        );

        expect(screen.getByText("Merge disabled")).toBeTruthy();
    });

    it("does not bring the kept page back when a passing refusal follows a refusal that said access is gone", () => {
        pull.current = { data: { detail, leftOut: [], status: "ok" }, isError: false };

        const view = renderView();
        const again = () => renderAgain(view);

        pull.current = { data: { status: "forbidden" }, isError: false };
        again();
        pull.current = { data: { status: "rate_limited" }, isError: false };
        again();

        expect(screen.queryByText("Saved title")).toBeNull();
        expect(screen.getByText("Failure notice")).toBeTruthy();
    });

    it("shows nothing of the page, and keeps none, when a read throws because access is gone", () => {
        pull.current = { data: { detail, leftOut: [], status: "ok" }, isError: false };

        const view = renderView();
        const again = () => renderAgain(view);

        // The cached response is still ok, but the refetch threw a denial.
        pull.current = { data: { detail, leftOut: [], status: "ok" }, error: { code: "UNAUTHORIZED" }, isError: true };
        again();

        expect(screen.queryByText("Saved title")).toBeNull();
        expect(screen.getByText("Failure notice")).toBeTruthy();

        // A later passing refusal does not bring the page back.
        pull.current = { data: { status: "rate_limited" }, isError: false };
        again();

        expect(screen.queryByText("Saved title")).toBeNull();
    });

    it("offers Try again on the denial notice, so the header can be read again in place once access is back", async () => {
        const user = userEvent.setup();

        const refetch = vi.fn();

        // A thrown denial, a remembered one, and a refusal that left no page: each leaves only the notice, which carries the button.
        pull.current = { data: { detail, leftOut: [], status: "ok" }, error: { code: "UNAUTHORIZED" }, isError: true, isFetching: false, refetch };

        const view = renderView();

        expect(screen.getByText("Failure notice")).toBeTruthy();
        await user.click(screen.getByRole("button", { name: "Try again" }));

        expect(refetch).toHaveBeenCalledTimes(1);

        pull.current = { data: { status: "forbidden" }, isError: false, isFetching: false, refetch };
        renderAgain(view);

        expect(screen.getByText("Failure notice")).toBeTruthy();
        await user.click(screen.getByRole("button", { name: "Try again" }));

        expect(refetch).toHaveBeenCalledTimes(2);

        // While the read runs the button stays focusable (aria-disabled, not disabled) so focus is not dropped.
        pull.current = { data: { status: "forbidden" }, isError: false, isFetching: true, refetch };
        renderAgain(view);

        const retry = screen.getByRole("button", { name: "Try again" });

        retry.focus();
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(retry);
        await user.click(retry);

        expect(refetch).toHaveBeenCalledTimes(2);

        // The read brings the page back: the notice and its button go.
        pull.current = { dataUpdatedAt: 2, data: { detail, leftOut: [], status: "ok" }, isError: false, isFetching: false, refetch };
        renderAgain(view);

        expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
        expect(screen.getByText("Saved title")).toBeTruthy();
    });

    it("moves focus to Try again on the denial notice when a denial replaces the page that held focus", () => {
        const refetch = vi.fn();

        pull.current = { data: { detail, leftOut: [], status: "ok" }, isError: false, isFetching: false, refetch };

        const view = renderView();
        // eslint-disable-next-line testing-library/no-node-access -- the header is the focus target, reached from its title
        const header = screen.getByRole("heading", { name: "Saved title" }).parentElement as HTMLElement;

        header.focus();
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(header);

        pull.current = { data: { detail, leftOut: [], status: "ok" }, error: { code: "UNAUTHORIZED" }, isError: true, isFetching: false, refetch };
        renderAgain(view);

        expect(screen.getByText("Failure notice")).toBeTruthy();
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Try again" }));
    });

    it("offers Try again on the notice of a refusal that left no page, as the cached header marked refused is, with no denial remembered before", async () => {
        const user = userEvent.setup();

        const refetch = vi.fn();

        pull.current = { data: { status: "forbidden" }, isError: false, isFetching: false, refetch };
        renderView();

        expect(screen.getByText("Failure notice")).toBeTruthy();
        await user.click(screen.getByRole("button", { name: "Try again" }));

        expect(refetch).toHaveBeenCalledTimes(1);
    });

    it("does not show the page another account loaded when a passing refusal answers the new account's read", () => {
        account.current = "user";
        pull.current = { data: { detail, leftOut: [], status: "ok" }, isError: false };

        const view = renderView();

        account.current = "other";
        pull.current = { data: { status: "rate_limited" }, isError: false };
        view.rerender(
            <PullRequestView
                host={{ capabilities: {}, label: "GitHub", limits: { commits: 250, files: 3000, reviewers: 15 }, requestNoun: "pull request" } as never}
                number={7}
                onTabChange={() => {}}
                repository="octo/hello"
                tab={undefined}
            />,
        );

        expect(screen.queryByText("Saved title")).toBeNull();
        expect(screen.getByText("Failure notice")).toBeTruthy();
        account.current = "user";
    });

    it("does not show, nor keep, a response that was read under another account than the session's", () => {
        account.current = "new";
        pull.current = { data: { detail, leftOut: [], readAs: "old", status: "ok" }, isError: false };
        renderView();

        expect(screen.queryByText("Saved title")).toBeNull();
        expect(screen.getByText("Failure notice")).toBeTruthy();
        account.current = "user";
    });

    it("does not show the kept page after the grant it was read under ended", () => {
        grant.current = 0;
        pull.current = { data: { detail, leftOut: [], status: "ok" }, isError: false };

        const view = renderView();

        // A connector that backs Develop was disconnected, and the next refresh is refused for a passing reason.
        grant.current = 1;
        pull.current = { data: { status: "rate_limited" }, isError: false };
        renderAgain(view);

        expect(screen.queryByText("Saved title")).toBeNull();
        expect(screen.getByText("Failure notice")).toBeTruthy();
        grant.current = 0;
    });

    it("does not bring the denied page back when a later read fails some other way and the query still holds the old response", () => {
        const held = { detail, leftOut: [], status: "ok" };

        pull.current = { data: held, isError: false };

        const view = renderView();

        pull.current = { data: held, error: { code: "UNAUTHORIZED" }, isError: true };
        renderAgain(view);
        // The next read fails with a plain error; the query keeps the response it had from before the denial.
        pull.current = { data: held, error: new Error("offline"), isError: true };
        renderAgain(view);

        expect(screen.queryByText("Saved title")).toBeNull();
        expect(screen.getByText("Failure notice")).toBeTruthy();

        // A read that brings a newer response shows it again.
        pull.current = { dataUpdatedAt: 2, data: { detail, leftOut: [], status: "ok" }, isError: false };
        renderAgain(view);

        expect(screen.getByText("Saved title")).toBeTruthy();
    });

    it("still shows the denial when the view is opened again and the query holds the response from before it", () => {
        const held = { detail, leftOut: [], status: "ok" };

        pull.current = { data: held, error: { code: "UNAUTHORIZED" }, isError: true };

        const { unmount } = renderView();

        unmount();
        // Reopened: no thrown error now, but the query still holds the response read before the denial.
        pull.current = { data: held, isError: false };
        renderView();

        expect(screen.queryByText("Saved title")).toBeNull();
        expect(screen.getByText("Failure notice")).toBeTruthy();
    });

    it("keeps the denial when the query returns a new object that is not a newer read", () => {
        pull.current = { data: { detail, leftOut: [], status: "ok" }, error: { code: "UNAUTHORIZED" }, isError: true };

        const view = renderView();

        // Same read (same time), another object: not a read that succeeded.
        pull.current = { data: { detail, leftOut: [], status: "ok" }, isError: false };
        renderAgain(view);

        expect(screen.queryByText("Saved title")).toBeNull();
    });

    it("keeps merging off while a refresh of the header is under way, as after a retarget the Files tab saw", () => {
        pull.current = { data: { detail, leftOut: [], status: "ok" }, isError: false, isFetching: false };

        const view = renderView();

        expect(screen.getByText("Merge enabled")).toBeTruthy();

        pull.current = { data: { detail, leftOut: [], status: "ok" }, isError: false, isFetching: true };
        renderAgain(view);

        expect(screen.getByText("Merge disabled")).toBeTruthy();
    });

    it("keeps merging off while the header refresh is paused, as when the browser is offline", () => {
        pull.current = { data: { detail, leftOut: [], status: "ok" }, fetchStatus: "idle", isError: false };

        const view = renderView();

        expect(screen.getByText("Merge enabled")).toBeTruthy();

        // A refresh was asked for, and the browser went offline: it waits instead of running.
        pull.current = { data: { detail, leftOut: [], status: "ok" }, fetchStatus: "paused", isError: false, isFetching: false };
        renderAgain(view);

        expect(screen.getByText("Merge disabled")).toBeTruthy();
    });

    it("does not keep merging off for another pull request after a stale one", () => {
        pull.current = { data: { detail, leftOut: [], status: "ok" }, isError: true };

        const view = renderView();

        expect(screen.getByText("Merge disabled")).toBeTruthy();

        // Another pull request, read fresh.
        pull.current = { data: { detail: { ...detail, number: 8 }, leftOut: [], status: "ok" }, dataUpdatedAt: 5, isError: false };
        view.rerender(
            <PullRequestView
                host={{ capabilities: {}, label: "GitHub", limits: { commits: 250, files: 3000, reviewers: 15 }, requestNoun: "pull request" } as never}
                number={8}
                onTabChange={() => {}}
                repository="octo/hello"
                tab={undefined}
            />,
        );

        expect(screen.getByText("Merge enabled")).toBeTruthy();
    });

    it("holds the title and description edit back while the page on screen is the last confirmed one and a refresh was refused, failed or is under way", () => {
        pull.current = { data: { detail, leftOut: [], status: "ok" }, isError: false, isFetching: false };

        const view = renderView();

        expect(screen.getByText("Edit enabled")).toBeTruthy();

        expect(screen.getByText("Review enabled")).toBeTruthy();

        pull.current = { data: { status: "rate_limited" }, isError: false };
        renderAgain(view);

        expect(screen.getByText("Edit disabled")).toBeTruthy();
        // The review written on the retained page is held back by the same guard.
        expect(screen.getByText("Review disabled")).toBeTruthy();

        pull.current = { data: { detail, leftOut: [], status: "ok" }, isError: true };
        renderAgain(view);

        expect(screen.getByText("Edit disabled")).toBeTruthy();

        pull.current = { data: { detail, leftOut: [], status: "ok" }, isError: false, isFetching: true };
        renderAgain(view);

        expect(screen.getByText("Edit disabled")).toBeTruthy();
    });

    it("holds starting a thread back while the page on screen is the last confirmed one and a refresh was refused, since it may name an old base branch", () => {
        pull.current = { data: { detail, leftOut: [], status: "ok" }, isError: false, isFetching: false };

        const view = renderView();

        expect(screen.getByText("Start enabled")).toBeTruthy();

        pull.current = { data: { status: "rate_limited" }, isError: false };
        renderAgain(view);

        expect(screen.getByText("Start disabled")).toBeTruthy();
    });
});

describe("PullRequestView: a host that names no base commit", () => {
    beforeEach(() => {
        denials.clear();
        account.current = "user";
        grant.current = 0;
        grant.by = {};
        capability.on = true;
        stubResizeObserver();
    });

    it.each([
        ["leaves it out", undefined],
        ["names an empty one", ""],
    ])("holds merge, auto-merge and Submit review back, and not editing, when the pull request %s", (_name, baseSha) => {
        pull.current = { data: { detail: { ...detail, baseSha }, leftOut: [], status: "ok" }, isError: false, isFetching: false };
        renderView();

        expect(screen.getByText("Merge disabled")).toBeTruthy();
        expect(screen.getByText("Review disabled")).toBeTruthy();
        // The edit needs no comparison: it is held only by the header's own freshness.
        expect(screen.getByText("Edit enabled")).toBeTruthy();
    });

    it("lets them through once the base commit is named", () => {
        pull.current = { data: { detail, leftOut: [], status: "ok" }, isError: false, isFetching: false };
        renderView();

        expect(screen.getByText("Merge enabled")).toBeTruthy();
        expect(screen.getByText("Review enabled")).toBeTruthy();
    });
});

describe("PullRequestView: a readiness row that leads to a tab", () => {
    it("moves the keyboard and the page to the panel of the tab, with its ring showing", async () => {
        const user = userEvent.setup();

        capability.on = true;
        stubResizeObserver();
        Element.prototype.scrollIntoView = vi.fn();

        const focus = vi.spyOn(HTMLElement.prototype, "focus");

        pull.current = { data: { detail, leftOut: [], status: "ok" }, isError: false, isFetching: false };

        const view = renderView();

        await user.click(screen.getByRole("button", { name: "Open checks" }));
        // The page answers with the tab: only then is its panel there to go to.
        renderAgain(view, "checks");

        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        const focused = document.activeElement as HTMLElement;

        expect(focused).toBe(screen.getByRole("tabpanel", { name: "Checks" }));
        expect(focus).toHaveBeenLastCalledWith({ focusVisible: true, preventScroll: true });
        focus.mockRestore();
        expect(Element.prototype.scrollIntoView).toHaveBeenCalled();
    });

    it("takes the reader to the guide from the findings, the way a row of the card does", async () => {
        const user = userEvent.setup();
        const onTabChange = vi.fn();

        capability.on = true;
        stubResizeObserver();
        Element.prototype.scrollIntoView = vi.fn();
        pull.current = { data: { detail, leftOut: [], status: "ok" }, isError: false, isFetching: false };

        const element = (tab: "findings" | "guide") => (
            <PullRequestView
                host={{ capabilities: {}, label: "GitHub", limits: { commits: 250, files: 3000, reviewers: 15 }, requestNoun: "pull request" } as never}
                number={7}
                onTabChange={onTabChange}
                repository="octo/hello"
                tab={tab}
            />
        );
        const view = render(element("findings"));

        await user.click(screen.getByRole("button", { name: "Go to the guide" }));
        expect(onTabChange).toHaveBeenCalledWith("guide");
        // The page answers with the tab: focus follows into its panel.
        view.rerender(element("guide"));

        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(screen.getByRole("tabpanel", { name: "Guide" }));
    });
});
