/** The queue's page: the "last one" screen belongs to the moment after the last pull request, and the lists are read again on the way back. */

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import DevelopPage from "./develop-page";

const { queue } = vi.hoisted(() => {
    return { queue: { refreshIfOld: vi.fn() } };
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
                facts: { retry: () => undefined, status: "ok" },
                failure: null,
                queue: { queue: [entry(1), entry(2)], skipped: [], unknown: [], wait: [], why: null },
                reads: [],
                refresh: () => undefined,
                refreshIfOld: queue.refreshIfOld,
                settled: true,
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
    return { default: () => <h2>The list</h2>, QUEUE_TITLE_ID: "review-queue-title" };
});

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
