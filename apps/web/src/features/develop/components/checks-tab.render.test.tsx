/**
 * An incomplete check listing must not read "All required checks passed": the rollup only covers the checks shown.
 */

import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import ChecksTab from "./checks-tab";

const { checks } = vi.hoisted(() => {
    return { checks: { current: {} as { complete: boolean; list?: unknown[]; pending?: boolean } } };
});

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("./held-runs", () => {
    return { default: () => null };
});

vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { t: text };
        },
    };
});

vi.mock("@lingui/core/macro", () => {
    return { plural: (count: number, forms: { one: string; other: string }) => (count === 1 ? forms.one : forms.other) };
});

vi.mock("@neore/backend/source-control/capabilities", () => {
    return { isHostCapabilityAvailable: () => true };
});

vi.mock("../lib/use-develop", () => {
    return {
        usePullRequestChecks: () => {
            return {
                data: {
                    checks: checks.current.list ?? [{ conclusion: "success", id: "1", name: "build", required: true, state: "success", url: null }],
                    rollup: { complete: checks.current.complete, failing: 0, optionalFailing: 0, pending: 0, state: "passing", waiting: [] },
                    status: "ok",
                    total: checks.current.list?.length ?? 1,
                },
                isError: false,
                isPending: checks.current.pending === true,
            };
        },
    };
});

vi.mock("../lib/use-merge", () => {
    return {
        useChecksAndMergeActions: () => {
            return { rerun: { mutateAsync: vi.fn() } };
        },
    };
});

vi.mock("../lib/use-review-messages", () => {
    return {
        useReviewMessages: () => {
            return { edit: String, write: String };
        },
    };
});

const RUN_NULL = /null/;

const renderTab = () =>
    render(
        <ChecksTab
            address={{ number: 7, repository: "octo/hello" }}
            capabilities={{} as never}
            headSha={"a".repeat(40)}
            hostLabel="GitHub"
            pullUrl="https://github.com/octo/hello/pull/7"
        />,
    );

describe("ChecksTab summary", () => {
    it("says all required checks passed when the listing is complete", () => {
        checks.current = { complete: true };

        renderTab();

        expect(screen.getByText("All required checks passed.")).toBeTruthy();
    });

    it("does not claim that when the listing is incomplete", () => {
        checks.current = { complete: false };

        renderTab();

        expect(screen.getByText("No failures in the checks shown.")).toBeTruthy();
        expect(screen.queryByText("All required checks passed.")).toBeNull();
    });
});

describe("ChecksTab refresh", () => {
    const run = (id: string, name: string) => {
        return { conclusion: "success", id, name, required: true, state: "success", url: null };
    };
    const tab = () => (
        <ChecksTab
            address={{ number: 7, repository: "octo/hello" }}
            capabilities={{} as never}
            headSha={"a".repeat(40)}
            hostLabel="GitHub"
            pullUrl="https://github.com/octo/hello/pull/7"
        />
    );

    it("lists only the checks of the refreshed listing", () => {
        checks.current = { complete: true, list: [run("1", "build"), run("2", "lint")] };

        const view = render(tab());

        expect(screen.getAllByRole("listitem")).toHaveLength(2);

        checks.current = { complete: true, list: [run("1", "build")] };
        view.rerender(tab());

        expect(screen.getAllByRole("listitem")).toHaveLength(1);
        expect(screen.queryByText("lint")).toBeNull();
    });
});

describe("ChecksTab copy link", () => {
    beforeEach(() => {
        // The copy result is set two animation frames after the write; this test is not about frames, so they pass at once.
        vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
            callback();

            return 0;
        });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    const run = (id: string, name: string) => {
        return { conclusion: "success", id, name, required: true, state: "success", url: `https://github.com/octo/hello/actions/runs/${id}` };
    };

    it("keeps a copy announcement with the check run it was for when the list reorders", async () => {
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn(async () => {}) } });
        checks.current = { complete: true, list: [run("1", "build"), run("2", "build")] };

        const view = renderTab();

        fireEvent.click(screen.getByRole("button", { name: "Copy link to build (run 1)" }));
        await act(async () => {
            await Promise.resolve();
        });

        // The run that was copied moves to second place: its row, with its announcement, goes with it.
        checks.current = { complete: true, list: [run("2", "build"), run("1", "build")] };
        view.rerender(
            <ChecksTab
                address={{ number: 7, repository: "octo/hello" }}
                capabilities={{} as never}
                headSha={"a".repeat(40)}
                hostLabel="GitHub"
                pullUrl="https://github.com/octo/hello/pull/7"
            />,
        );

        const [first, second] = screen.getAllByRole("listitem");

        expect(within(first as HTMLElement).getByRole("status").textContent).toBe("");
        expect(within(second as HTMLElement).getByRole("status").textContent).toBe("Link copied");
    });

    it("hands keyboard focus to the checks panel when a refresh replaces the list that held it", () => {
        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn(async () => {}) } });
        checks.current = { complete: true, list: [run("1", "build")] };

        const view = renderTab();
        const copy = screen.getByRole("button", { name: "Copy link to build (run 1)" });

        copy.focus();

        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(copy);

        // The new head's checks are loading: a placeholder replaces the list, and the control that held focus goes with it.
        checks.current = { complete: true, list: [], pending: true } as never;
        view.rerender(
            <ChecksTab
                address={{ number: 7, repository: "octo/hello" }}
                capabilities={{} as never}
                headSha={"b".repeat(40)}
                hostLabel="GitHub"
                pullUrl="https://github.com/octo/hello/pull/7"
            />,
        );

        expect(screen.queryByRole("button", { name: "Copy link to build (run 1)" })).toBeNull();
        // The panel around the list took focus: not the page.
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).not.toBe(document.body);
        expect(document.activeElement?.getAttribute("tabindex")).toBe("-1");
    });

    it('names the check alone, never "run null", when its run has no id but the host gave a link', async () => {
        const writeText = vi.fn(async () => {});

        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
        checks.current = { complete: true, list: [{ ...run("1", "build"), id: null, url: "https://github.com/octo/hello/runs/9" }] };

        renderTab();

        expect(screen.queryByRole("button", { name: RUN_NULL })).toBeNull();

        fireEvent.click(screen.getByRole("button", { name: "Copy link to build" }));
        await act(async () => {
            await Promise.resolve();
        });

        expect(writeText).toHaveBeenCalledWith("https://github.com/octo/hello/runs/9");
    });

    it("offers no copy button for a check when the pull request address is not a supported pull page", () => {
        checks.current = { complete: true, list: [run("1", "build")] };

        render(
            <ChecksTab
                address={{ number: 7, repository: "octo/hello" }}
                capabilities={{} as never}
                headSha={"a".repeat(40)}
                hostLabel="GitHub"
                pullUrl="https://github.com/octo/hello/pull/7?tab=files"
            />,
        );

        expect(screen.getByText("build")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Copy link to build (run 1)" })).toBeNull();
    });
});
