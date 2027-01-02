/**
 * The queue's page: the "last one" screen belongs to the moment after the last pull request, the lists are read again on the way back, and a
 * visit holds the order it began with, also when it began before everything was read.
 */

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import DevelopPage from "./develop-page";

const { queue } = vi.hoisted(() => {
    return { queue: { factsStatus: "ok", isSettled: true, numbers: [1, 2], refreshIfOld: vi.fn() } };
});

vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray | { message: string }, ...values: unknown[]) =>
        "message" in strings ? strings.message : String.raw({ raw: strings }, ...values);

    return {
        Plural: ({ other, value }: { other: string; value: number }) => <>{other.replace("#", () => String(value))}</>,
        useLingui: () => {
            return { i18n: { _: String, locale: "en" }, t: text };
        },
    };
});

vi.mock("../lib/use-develop", () => {
    return {
        useDevelopHost: () => {
            return { data: { connected: true, host: { capabilities: {}, label: "Host", requestNoun: "pull request" } }, isError: false, isPending: false };
        },
    };
});

vi.mock("../lib/use-request-noun", () => {
    return { useRequestNoun: () => "pull request" };
});

const entry = (number: number) => {
    return {
        authorLogin: "alice",
        createdAt: 1,
        draft: false,
        files: null,
        group: "review",
        key: `octo/hello#${String(number)}`,
        number,
        reason: { kind: "asked", ms: 1 },
        repository: "octo/hello",
        title: `Change ${String(number)}`,
        url: "https://host.example/octo/hello",
    };
};

vi.mock("../lib/use-queue", () => {
    return {
        useReviewQueue: () => {
            return {
                facts: { retry: () => undefined, status: queue.factsStatus },
                failure: null,
                queue: { queue: queue.numbers.map((number) => entry(number)), skipped: [], unknown: [], wait: [], why: null },
                // More pages to read, so none is taken to have left the lists.
                reads: [{ hasNext: true, items: [], status: "ok" }],
                refresh: () => undefined,
                refreshIfOld: queue.refreshIfOld,
                settled: queue.isSettled,
                skip: async () => undefined,
                unskip: async () => true,
            };
        },
    };
});

vi.mock("./connect-host-card", () => {
    return { default: () => null };
});
vi.mock("./develop-header", () => {
    return { default: () => null };
});
vi.mock("./failure-notice", () => {
    return { default: () => null };
});
vi.mock("./unknown-server", () => {
    return { default: () => null };
});
vi.mock("./watched-repositories", () => {
    return { default: () => null };
});
vi.mock("./pull-request-view", () => {
    return { default: () => <h2 id="develop-pr-title">A pull request is open</h2> };
});
vi.mock("./review-queue", () => {
    return {
        default: ({ onStart }: { onStart: (first: unknown) => void }) => (
            <>
                <h2>The list</h2>
                <button onClick={() => onStart(entry(queue.numbers[0] ?? 0))} type="button">
                    Start
                </button>
            </>
        ),
        QUEUE_TITLE_ID: "review-queue-title",
    };
});

const NEXT_BUTTON = /^Next:/u;
const OPEN = { number: 2, repository: "octo/hello" };

const onSearchChange = vi.fn();
const page = (search: { number?: number; repository?: string }) => <DevelopPage onSearchChange={onSearchChange} search={search} />;

describe("DevelopPage: the end of the queue", () => {
    beforeEach(() => {
        onSearchChange.mockClear();
        queue.refreshIfOld.mockClear();
    });

    it("shows the last-one screen after the last pull request, and the list again once one is open and the reader comes back to the list", async () => {
        const user = userEvent.setup();
        const view = render(page(OPEN));

        await user.click(screen.getByRole("button", { name: "Finish" }));
        expect(onSearchChange).toHaveBeenCalledWith({});

        // The address moves on: the end screen stands in place of the list.
        view.rerender(page({}));
        expect(screen.getByRole("heading", { name: "That was the last one." })).toBeTruthy();

        // Browser Back opens the pull request again; Forward is the list address once more.
        view.rerender(page(OPEN));
        expect(screen.getByRole("heading", { name: "A pull request is open" })).toBeTruthy();
        view.rerender(page({}));

        expect(screen.getByRole("heading", { name: "The list" })).toBeTruthy();
        expect(screen.queryByRole("heading", { name: "That was the last one." })).toBeNull();
    });

    it("reads the lists again on the way back to them, however the reader comes back", () => {
        const view = render(page(OPEN));

        expect(queue.refreshIfOld).not.toHaveBeenCalled();
        view.rerender(page({}));

        expect(queue.refreshIfOld).toHaveBeenCalledTimes(1);
    });
});

describe("DevelopPage: the order of a visit", () => {
    beforeEach(() => {
        onSearchChange.mockClear();
        queue.factsStatus = "ok";
        queue.isSettled = true;
        queue.numbers = [1, 2];
    });

    it("counts those whose reasons came only after the visit had begun", () => {
        queue.factsStatus = "loading";

        const view = render(page({ number: 1, repository: "octo/hello" }));

        queue.factsStatus = "ok";
        queue.numbers = [1, 2, 3, 4];
        view.rerender(page({ number: 1, repository: "octo/hello" }));

        expect(screen.getByText("1 of 4")).toBeTruthy();
    });

    it("keeps the one started with at its place when the rest arrives, and leads to every other one", async () => {
        const user = userEvent.setup();

        queue.factsStatus = "loading";
        queue.numbers = [2, 1];

        const view = render(page({}));

        await user.click(screen.getByRole("button", { name: "Start" }));
        view.rerender(page(OPEN));
        queue.factsStatus = "ok";
        queue.numbers = [3, 1, 2];
        view.rerender(page(OPEN));

        expect(screen.getByText("1 of 3")).toBeTruthy();

        await user.click(screen.getByRole("button", { name: "Next: Change 1" }));
        expect(onSearchChange).toHaveBeenLastCalledWith({ number: 1, repository: "octo/hello" });
        view.rerender(page({ number: 1, repository: "octo/hello" }));

        expect(screen.getByText("2 of 3")).toBeTruthy();
        expect(screen.getByRole("button", { name: "Next: Change 3" })).toBeTruthy();
    });

    it("offers a pull request that joins the queue while another list is still being read", async () => {
        const user = userEvent.setup();

        queue.isSettled = false;
        queue.numbers = [1];

        const view = render(page({}));

        await user.click(screen.getByRole("button", { name: "Start" }));
        view.rerender(page({ number: 1, repository: "octo/hello" }));
        expect(screen.getByRole("button", { name: "Finish" })).toBeTruthy();

        queue.numbers = [1, 2];
        view.rerender(page({ number: 1, repository: "octo/hello" }));

        expect(screen.getByText("1 of 2")).toBeTruthy();
        expect(screen.getByRole("button", { name: "Next: Change 2" })).toBeTruthy();
    });

    it("does not offer the pull request a link opened again, while the reasons are still being read", async () => {
        const user = userEvent.setup();

        queue.factsStatus = "loading";

        const view = render(page({ number: 1, repository: "octo/hello" }));

        await user.click(screen.getByRole("button", { name: "Next: Change 2" }));
        expect(onSearchChange).toHaveBeenLastCalledWith({ number: 2, repository: "octo/hello" });
        view.rerender(page({ number: 2, repository: "octo/hello" }));

        expect(screen.queryByRole("button", { name: NEXT_BUTTON })).toBeNull();
        expect(screen.getByRole("button", { name: "Finish" })).toBeTruthy();
    });
});
