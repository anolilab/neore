/**
 * Each commit row offers a copy-link action that puts the host's own commit page on the clipboard.
 */

import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import CommitsTab from "./commits-tab";

const SHA = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const COPY_LINK = /Copy link/;

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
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

vi.mock("../lib/use-develop", () => {
    return {
        usePullRequestCommits: () => {
            return {
                data: { pages: [{ commits: [{ authorName: "Ada", committedAt: 0, message: "Fix it\n\nBody", sha: SHA }], status: "ok" }] },
                hasNextPage: false,
                isError: false,
                isPending: false,
            };
        },
    };
});

const COPY_COMMIT = { name: "Copy link to commit a1b2c3d" };

const renderTab = () =>
    render(
        <CommitsTab
            address={{ number: 7, repository: "octo/hello" }}
            baseBranch="main"
            commitLimit={250}
            headSha={"a".repeat(40)}
            hostLabel="GitHub"
            leftOut={0}
            pullUrl="https://github.com/octo/hello/pull/7"
        />,
    );

const clickCopy = async () => {
    fireEvent.click(screen.getByRole("button", COPY_COMMIT));
    // The clipboard write settles after a few microtasks; let the state it sets land.
    await act(async () => {
        await Promise.resolve();
    });
};

describe("CommitsTab copy link", () => {
    beforeEach(() => {
        // The copy result is set two animation frames after the write; this test is not about frames, so they pass at once.
        vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
            callback();

            return 0;
        });
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it("copies the commit page on the pull request's own host", async () => {
        const writeText = vi.fn(async () => {});

        Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });

        renderTab();
        await clickCopy();

        expect(writeText).toHaveBeenCalledWith(`https://github.com/octo/hello/commit/${SHA}`);
        expect(screen.getByRole("status").textContent).toBe("Link copied");
    });

    it("offers no copy action when the pull request address has no known shape", () => {
        render(
            <CommitsTab
                address={{ number: 7, repository: "octo/hello" }}
                baseBranch="main"
                commitLimit={250}
                headSha={"a".repeat(40)}
                hostLabel="GitHub"
                leftOut={0}
                pullUrl="https://example.test/x"
            />,
        );

        expect(screen.queryByRole("button", { name: COPY_LINK })).toBeNull();
    });
});
