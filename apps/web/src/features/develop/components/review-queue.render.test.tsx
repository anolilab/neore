/** The list says what is known, and only that: a list with pages left, or reasons that are not known, never reads as "nothing waits for you". */

import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import ReviewQueue from "./review-queue";

vi.mock("@lingui/core/macro", () => {
    return { plural: (count: number, forms: { one: string; other: string }) => (count === 1 ? forms.one : forms.other).replace("#", () => String(count)) };
});

vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray | { message: string }, ...values: unknown[]) =>
        "message" in strings ? strings.message : String.raw({ raw: strings }, ...values);

    return {
        Plural: ({ one, other, value }: { one: string; other: string; value: number }) => <>{(value === 1 ? one : other).replace("#", () => String(value))}</>,
        useLingui: () => {
            return { i18n: { _: String, locale: "en" }, t: text };
        },
    };
});

vi.mock("@neore/backend/source-control/capabilities", () => {
    return {
        hostCapabilityOf: () => {
            return { degradation: "none", supported: false };
        },
    };
});

vi.mock("@/features/hiding/lib/use-shown-login", () => {
    return { useShownLogin: () => (login: string) => login };
});

vi.mock("../lib/use-request-noun", () => {
    return {
        useRequestWords: () => {
            return { englishNoun: "pull request", requestNoun: "pull request", requestNouns: "pull requests", requestTitles: "Pull requests" };
        },
    };
});

vi.mock("./failure-notice", () => {
    return { default: () => <p>Failure notice</p> };
});

const entry = (number: number, group: string, kind = "ownOpen") => {
    return {
        authorLogin: "alice",
        createdAt: 1,
        draft: false,
        files: null,
        group,
        key: `octo/hello#${String(number)}`,
        number,
        reason: { kind, ms: 1 },
        repository: "octo/hello",
        title: `Change ${String(number)}`,
        url: "https://host.example/octo/hello",
    };
};

const read = (section: string, more: { hasNext?: boolean; items?: unknown[] } = {}) => {
    return {
        failure: undefined,
        fetchNext: vi.fn(),
        hasNext: false,
        isFetching: false,
        isFetchingNext: false,
        items: [],
        retry: vi.fn(),
        section,
        status: "ok",
        total: 0,
        ...more,
    };
};

const review = (more: Record<string, unknown> = {}, queue: Record<string, unknown> = {}) => {
    return {
        facts: { retry: vi.fn(), status: "ok" },
        failure: null,
        queue: { queue: [], skipped: [], unknown: [], wait: [], why: null, ...queue },
        reads: [read("needsMyReview"), read("mine")],
        refresh: vi.fn(),
        refreshIfOld: vi.fn(),
        settled: true,
        skip: vi.fn(),
        unskip: vi.fn(async () => true),
        ...more,
    };
};

const show = (state: ReturnType<typeof review>) =>
    render(<ReviewQueue host={{ capabilities: {}, label: "Host", requestNoun: "pull request" } as never} onStart={vi.fn()} review={state as never} />);

const ONLY_THE_FIRST = /Only the first pull request was looked at/u;
const WAIT_FOR_OTHERS = /wait for others/u;

describe("ReviewQueue: what is known", () => {
    it("says that nothing waits for the reader only when every list was read in full and every reason is known", () => {
        show(review());

        expect(screen.getByRole("heading", { name: "Nothing waits for you" })).toBeTruthy();
    });

    it("says how many were looked at while a list has more pages", () => {
        const items = [{ number: 1, repository: "octo/hello" }];

        show(review({ reads: [read("needsMyReview", { hasNext: true, items }), read("mine")] }));

        expect(screen.getByRole("heading", { name: "Nothing waits for you among the first 1" })).toBeTruthy();
        expect(screen.getByText(ONLY_THE_FIRST)).toBeTruthy();
        expect(screen.queryByRole("heading", { name: "Nothing waits for you" })).toBeNull();
    });

    it.each([
        ["none", "Host does not say what your pull requests wait for."],
        ["loading", "Reading what your pull requests wait for…"],
        ["failed", "What your pull requests wait for could not be read."],
    ])("says it is not known what their own wait for where the reasons are %s", (status, text) => {
        show(review({ facts: { retry: vi.fn(), status } }, { unknown: [entry(5, "unknown")] }));

        expect(screen.getByRole("heading", { name: "Not known whether something waits for you" })).toBeTruthy();
        expect(screen.getByText(text)).toBeTruthy();
        expect(screen.getByText("Yours, and what they wait for is not known")).toBeTruthy();
        expect(screen.queryByText(WAIT_FOR_OTHERS)).toBeNull();
    });

    it("says a failed read of the reasons once, with Try again", async () => {
        const user = userEvent.setup();
        const state = review({ facts: { retry: vi.fn(), status: "failed" } }, { queue: [entry(1, "review", "asked")] });

        show(state);
        await user.click(screen.getByRole("button", { name: "Try again" }));

        expect(state.facts.retry).toHaveBeenCalledTimes(1);
    });

    it("takes focus to the list's heading when a skipped one is brought back, as its button goes with it", async () => {
        const user = userEvent.setup();
        const state = review({}, { skipped: [entry(3, "review", "asked")] });

        show(state);
        await user.click(screen.getByRole("button", { name: "Show them" }));
        await user.click(screen.getByRole("button", { name: "Bring back: Change 3" }));

        expect(state.unskip).toHaveBeenCalledTimes(1);
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Pull requests" }));
    });

    it("reads the lists again from a quiet button", async () => {
        const user = userEvent.setup();
        const state = review();

        show(state);
        await user.click(screen.getByRole("button", { name: "Read the lists again" }));

        expect(state.refresh).toHaveBeenCalledTimes(1);
    });
});
