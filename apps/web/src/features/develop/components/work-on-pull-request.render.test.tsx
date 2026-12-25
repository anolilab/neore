/** A thread list that is still loading or failed is not "no thread has worked on this yet". */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import WorkOnPullRequest from "./work-on-pull-request";

const { threads } = vi.hoisted(() => {
    return { threads: { current: {} as { data?: unknown[]; isError?: boolean; isPending?: boolean } } };
});

const { session } = vi.hoisted(() => {
    return { session: { current: true } };
});

vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { t: text };
        },
    };
});

vi.mock("@tanstack/react-router", () => {
    return {
        Link: ({ children }: { children: unknown }) => <a href="/x">{children as never}</a>,
        useNavigate: () => vi.fn(),
    };
});

const { startThread } = vi.hoisted(() => {
    return { startThread: vi.fn() };
});

vi.mock("../lib/session-live", () => {
    return { isSessionUnder: () => session.current };
});

vi.mock("../lib/use-develop", () => {
    return {
        useDevelopGrant: () => 3,
        useDevelopUser: () => "user-a",
        usePullRequestThreads: () => threads.current,
        useStartWorkOnPullRequest: () => {
            return { isPending: false, mutateAsync: startThread };
        },
    };
});

const NONE = /No thread has worked/u;
const STARTING_WAITS = /Starting work waits/u;
const address = { number: 1, repository: "o/r" } as never;

describe("WorkOnPullRequest thread list", () => {
    beforeEach(() => {
        threads.current = {};
        session.current = true;
        startThread.mockReset();
    });

    it("says it is loading, not that nothing worked on it", () => {
        threads.current = { isPending: true };
        render(
            <WorkOnPullRequest address={address} baseBranch="main" baseSha="base1" canStart headBranch="feature" headSha="head1" requestNoun="pull request" />,
        );

        expect(screen.getByText("Loading threads…")).toBeTruthy();
        expect(screen.queryByText(NONE)).toBeNull();
    });

    it("says it failed to load", () => {
        threads.current = { isError: true };
        render(
            <WorkOnPullRequest address={address} baseBranch="main" baseSha="base1" canStart headBranch="feature" headSha="head1" requestNoun="pull request" />,
        );

        expect(screen.getByRole("alert").textContent).toContain("Could not load the threads");
        expect(screen.queryByText(NONE)).toBeNull();
    });

    it("says nothing worked on it only when the list is empty", () => {
        threads.current = { data: [], isError: false, isPending: false };
        render(
            <WorkOnPullRequest address={address} baseBranch="main" baseSha="base1" canStart headBranch="feature" headSha="head1" requestNoun="pull request" />,
        );

        expect(screen.getByText(NONE)).toBeTruthy();
    });

    it("keeps a closed pull request's threads listed, without offering to start work", () => {
        threads.current = { data: [{ kind: "attached", threadId: "t1", title: "Work on o/r#1" }], isError: false, isPending: false };
        render(
            <WorkOnPullRequest
                address={address}
                baseBranch="main"
                baseSha="base1"
                canStart={false}
                headBranch="feature"
                headSha="head1"
                requestNoun="pull request"
            />,
        );

        expect(screen.getByText("Work on o/r#1")).toBeTruthy();
        expect(screen.queryByRole("button")).toBeNull();
    });

    it("holds starting a thread back, and says why, while the page its branches come from is not confirmed current", () => {
        threads.current = { data: [], isError: false, isPending: false };
        render(
            <WorkOnPullRequest
                address={address}
                baseBranch="main"
                baseSha="base1"
                canStart
                headBranch="feature"
                headSha="head1"
                requestNoun="pull request"
                stale
            />,
        );

        const button = screen.getByRole("button", { name: "Work on this pull request" });
        const line = screen.getByText("Starting work waits for the latest state of this pull request.");

        expect(button.getAttribute("aria-disabled")).toBe("true");
        expect(button.getAttribute("aria-describedby")).toBe(line.id);
        fireEvent.click(button);
        expect(startThread).not.toHaveBeenCalled();
    });

    it("offers starting a thread, with no waiting line, once the page is confirmed current", () => {
        threads.current = { data: [], isError: false, isPending: false };
        render(
            <WorkOnPullRequest address={address} baseBranch="main" baseSha="base1" canStart headBranch="feature" headSha="head1" requestNoun="pull request" />,
        );

        expect(screen.getByRole("button", { name: "Work on this pull request" }).getAttribute("aria-disabled")).not.toBe("true");
        expect(screen.queryByText(STARTING_WAITS)).toBeNull();
    });

    it("says what the host refused when the check of the pull request was denied, not only to try again", async () => {
        threads.current = { data: [], isError: false, isPending: false };
        startThread.mockRejectedValue({ data: { code: "host_needs_reconnect" } });
        render(
            <WorkOnPullRequest
                address={address}
                baseBranch="main"
                baseSha="base1"
                canStart
                headBranch="feature"
                headSha="head1"
                hostLabel="GitHub"
                requestNoun="pull request"
            />,
        );

        fireEvent.click(screen.getByRole("button", { name: "Work on this pull request" }));

        expect(await screen.findByText("Your GitHub sign-in has expired. Connect it again.")).toBeTruthy();
    });

    it("carries the comparison it was confirmed against, so a start that waited is held to it", async () => {
        threads.current = { data: [], isError: false, isPending: false };
        startThread.mockResolvedValue({ created: true, threadId: "t1" });
        render(
            <WorkOnPullRequest address={address} baseBranch="main" baseSha="base1" canStart headBranch="feature" headSha="head1" requestNoun="pull request" />,
        );

        fireEvent.click(screen.getByRole("button", { name: "Work on this pull request" }));

        await waitFor(() => expect(startThread).toHaveBeenCalledTimes(1));
        expect(startThread).toHaveBeenCalledWith({
            confirmedBy: "user-a",
            expected: { baseBranch: "main", baseSha: "base1", headSha: "head1" },
            headBranch: "feature",
            stillUnder: expect.any(Function),
        });
    });
});
