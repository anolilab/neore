// @vitest-environment jsdom

/**
 * One commit on the phone, as the person sees it: what each answer of the server makes of it, how often and how long it asks, what Stop does, and that an answer for
 * an earlier commit changes nothing. Checked with a fake client and fake timers; nothing says a commit happened but the computer's own answer.
 */
import { COMMIT_POLL_MS, COMMIT_WAIT_MS } from "@neore/client-runtime";
import { act, createElement } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CommitClient } from "./api";
import type { HostCommit } from "./use-host-commit";
import { STATUS_FAILURES_MAX, useHostCommit } from "./use-host-commit";

type Status = { branch?: string; canOpenPullRequest?: boolean; connectHost?: string; reason?: string; repository?: string; sha?: string; state: string };

const DONE: Status = { branch: "feat/x", canOpenPullRequest: true, repository: "https://github.com/a/b", sha: "0123456789abcdef", state: "done" };

describe(useHostCommit, () => {
    const mounted: { container: HTMLElement; root: Root } = {} as never;
    const seen = vi.fn<(commit: HostCommit) => void>();
    let mutation: ReturnType<typeof vi.fn>;
    let query: ReturnType<typeof vi.fn>;
    let action: ReturnType<typeof vi.fn>;

    const Probe = () => {
        seen(useHostCommit(() => ({ action, mutation, query }) as unknown as CommitClient, "t1"));

        return null;
    };

    /** The hook as it was returned by the last render. */
    const current = (): HostCommit => {
        const [commit] = seen.mock.lastCall ?? [];

        if (commit === undefined) {
            throw new Error("The hook has not rendered.");
        }

        return commit;
    };

    const settle = async (ms = 0) => {
        await act(async () => {
            await vi.advanceTimersByTimeAsync(ms);
        });
    };

    const kickOff = async () => {
        act(() => {
            current().start({ message: "fix: a thing", paths: ["a.ts"] });
        });
        await settle();
    };

    beforeEach(() => {
        vi.useFakeTimers();
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        mutation = vi.fn(async (_ref: unknown, args: { callId?: string }) => {
            if (args.callId === undefined) {
                return { callId: "c1", sent: true };
            }

            return { sent: true };
        });
        query = vi.fn(async () => ({ state: "running" }) as Status);
        action = vi.fn().mockResolvedValue({ url: "https://github.com/a/b/pull/7" });
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
        act(() => {
            mounted.root.render(createElement(Probe));
        });
    });

    afterEach(() => {
        act(() => {
            mounted.root.unmount();
        });
        vi.useRealTimers();
    });

    it("is idle until a commit is asked for, and sends nothing by itself", async () => {
        await settle(COMMIT_POLL_MS * 3);

        expect(current().state).toStrictEqual({ kind: "idle" });
        expect(mutation).not.toHaveBeenCalled();
        expect(query).not.toHaveBeenCalled();
    });

    it("runs once the call is queued, and is not made until the computer says so", async () => {
        await kickOff();

        expect(current().state).toStrictEqual({ callId: "c1", kind: "running" });
        expect(mutation.mock.calls[0]?.[1]).toStrictEqual({ message: "fix: a thing", paths: ["a.ts"], threadId: "t1" });
        expect(mutation.mock.calls[0]?.[2]).toStrictEqual({ onlineOnly: true });

        query.mockResolvedValue(DONE);
        await settle(COMMIT_POLL_MS);

        expect(current().state).toStrictEqual({
            commit: { branch: "feat/x", canOpenPullRequest: true, repository: "https://github.com/a/b", sha: "0123456789abcdef" },
            kind: "done",
        });
    });

    it("asks how it stands every two seconds while it runs, and stops asking once the computer answered", async () => {
        await kickOff();

        expect(query).toHaveBeenCalledTimes(1);

        await settle(COMMIT_POLL_MS);

        expect(query).toHaveBeenCalledTimes(2);

        query.mockResolvedValue(DONE);
        await settle(COMMIT_POLL_MS);

        const reads = query.mock.calls.length;

        await settle(COMMIT_POLL_MS * 5);

        expect(query).toHaveBeenCalledTimes(reads);
    });

    it("is refused with the server's reason, and never asks about a call that was not made", async () => {
        mutation.mockResolvedValue({ reason: "running", sent: false });
        await kickOff();

        expect(current().state).toStrictEqual({ kind: "refused", reason: "running" });

        await settle(COMMIT_POLL_MS * 2);

        expect(query).not.toHaveBeenCalled();
    });

    it("maps a refusal the server raised, and a failure with no answer is unreachable", async () => {
        mutation.mockRejectedValue({ code: "FORBIDDEN" });
        await kickOff();

        expect(current().state).toStrictEqual({ kind: "refused", reason: "locked" });

        act(() => {
            current().reset();
        });
        mutation.mockRejectedValue(new Error("Network request failed"));
        await kickOff();

        expect(current().state).toStrictEqual({ kind: "unreachable" });
    });

    it("carries the computer's own phrase when it failed", async () => {
        query.mockResolvedValue({ reason: "Git is not installed on this computer.", state: "failed" });
        await kickOff();

        expect(current().state).toStrictEqual({ kind: "failed", reason: "Git is not installed on this computer." });
    });

    it("is unknown when the backend no longer knows the call", async () => {
        query.mockResolvedValue({ state: "unknown" });
        await kickOff();

        expect(current().state).toStrictEqual({ kind: "unknown" });
    });

    it("keeps asking through a dropped read, and calls it unknown only after several in a row", async () => {
        query.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline"));
        await kickOff();

        expect(current().state).toStrictEqual({ callId: "c1", kind: "running" });

        await settle(COMMIT_POLL_MS);
        await settle(COMMIT_POLL_MS);

        // Two failures, then an answer: the count starts over.
        expect(current().state).toStrictEqual({ callId: "c1", kind: "running" });

        query.mockRejectedValue(new Error("offline"));
        await settle(COMMIT_POLL_MS * STATUS_FAILURES_MAX);

        expect(current().state).toStrictEqual({ kind: "unknown" });
    });

    it("gives up after the wait of the web, and tells it as unknown, not as failed", async () => {
        await kickOff();
        await settle(COMMIT_WAIT_MS - COMMIT_POLL_MS * 2);

        expect(current().state).toStrictEqual({ callId: "c1", kind: "running" });

        await settle(COMMIT_POLL_MS * 3);

        expect(current().state).toStrictEqual({ kind: "unknown" });

        const reads = query.mock.calls.length;

        await settle(COMMIT_POLL_MS * 5);

        expect(query).toHaveBeenCalledTimes(reads);
    });

    it("still hears the computer's answer when the phone was away longer than the wait", async () => {
        await kickOff();
        query.mockResolvedValue(DONE);
        // Timers do not run in the background: the next read comes long after the wait.
        vi.setSystemTime(Date.now() + COMMIT_WAIT_MS * 2);
        await settle(COMMIT_POLL_MS);

        expect(current().state.kind).toBe("done");
    });

    it("stops the commit with its call id, and names why only when the stop was not queued", async () => {
        await kickOff();
        act(() => {
            current().cancel();
        });
        await settle();

        expect(mutation).toHaveBeenLastCalledWith(expect.anything(), { callId: "c1", threadId: "t1" }, { onlineOnly: true });
        expect(current().stopProblem).toBeUndefined();

        mutation.mockResolvedValue({ reason: "busy", sent: false });
        act(() => {
            current().cancel();
        });
        await settle();

        expect(current().stopProblem).toBe("refused");

        mutation.mockResolvedValue({ reason: "unpaired", sent: false });
        act(() => {
            current().cancel();
        });
        await settle();

        expect(current().stopProblem).toBe("unpaired");

        mutation.mockRejectedValue(new Error("offline"));
        act(() => {
            current().cancel();
        });
        await settle();

        expect(current().stopProblem).toBe("unreachable");

        mutation.mockResolvedValue({ reason: "done", sent: false });
        act(() => {
            current().cancel();
        });
        await settle();

        expect(current().stopProblem).toBeUndefined();
    });

    it("drops the answer of an earlier commit: a send that comes back after the person started again changes nothing", async () => {
        const first = Promise.withResolvers<{ callId: string; sent: boolean }>();

        mutation.mockImplementationOnce(async () => await first.promise);
        act(() => {
            current().start({ message: "first", paths: ["a.ts"] });
        });
        act(() => {
            current().reset();
        });
        await kickOff();

        expect(current().state).toStrictEqual({ callId: "c1", kind: "running" });

        await act(async () => {
            first.resolve({ callId: "old", sent: true });
            await Promise.resolve();
        });
        await settle(COMMIT_POLL_MS);

        expect(current().state).toStrictEqual({ callId: "c1", kind: "running" });
        expect(query.mock.calls.every((call) => (call[1] as { callId: string }).callId === "c1")).toBe(true);
    });

    it("drops a send that comes back after the person left it, so nothing is polled for", async () => {
        const first = Promise.withResolvers<{ callId: string; sent: boolean }>();

        mutation.mockImplementationOnce(async () => await first.promise);
        act(() => {
            current().start({ message: "first", paths: ["a.ts"] });
        });

        expect(current().state).toStrictEqual({ kind: "sending" });

        act(() => {
            current().reset();
        });
        await act(async () => {
            first.resolve({ callId: "old", sent: true });
            await Promise.resolve();
        });
        await settle(COMMIT_POLL_MS * 2);

        expect(current().state).toStrictEqual({ kind: "idle" });
        expect(query).not.toHaveBeenCalled();
    });

    it("sends one commit when the button is pressed twice in one breath", async () => {
        act(() => {
            current().start({ message: "fix: a thing", paths: ["a.ts"] });
            current().start({ message: "fix: a thing", paths: ["a.ts"] });
        });
        await settle();

        expect(mutation).toHaveBeenCalledTimes(1);
        expect(current().state).toStrictEqual({ callId: "c1", kind: "running" });
    });

    it("sends one commit at a time", async () => {
        const first = Promise.withResolvers<{ callId: string; sent: boolean }>();

        mutation.mockImplementationOnce(async () => await first.promise);
        act(() => {
            current().start({ message: "first", paths: ["a.ts"] });
        });
        act(() => {
            current().start({ message: "second", paths: ["b.ts"] });
        });

        expect(mutation).toHaveBeenCalledTimes(1);
    });

    describe("the pull request", () => {
        const made = async () => {
            query.mockResolvedValue(DONE);
            await kickOff();
        };

        it("is opened with the title and text, and says where it is", async () => {
            await made();
            act(() => {
                current().open({ body: "Why.", title: "Fix a thing" });
            });

            expect(current().pullRequest).toStrictEqual({ kind: "opening" });

            await settle();

            expect(action).toHaveBeenCalledTimes(1);
            expect(action.mock.calls[0]?.[1]).toStrictEqual({ body: "Why.", callId: "c1", threadId: "t1", title: "Fix a thing" });
            expect(current().pullRequest).toStrictEqual({ kind: "opened", url: "https://github.com/a/b/pull/7" });
        });

        it("is asked for once while it is out", async () => {
            await made();
            act(() => {
                current().open({ body: "", title: "Fix" });
            });
            act(() => {
                current().open({ body: "", title: "Fix" });
            });
            await settle();

            expect(action).toHaveBeenCalledTimes(1);
        });

        it("is not asked for before a commit was started", async () => {
            act(() => {
                current().open({ body: "", title: "Fix" });
            });
            await settle();

            expect(action).not.toHaveBeenCalled();
            expect(current().pullRequest).toStrictEqual({ kind: "idle" });
        });

        it("tells a sign-in problem with its host, the backend's words, and the hourly limit", async () => {
            await made();
            action.mockResolvedValue({ error: "No sign-in.", host: "github.com", problem: "not_connected" });
            act(() => {
                current().open({ body: "", title: "Fix" });
            });
            await settle();

            expect(current().pullRequest).toStrictEqual({ kind: "error", message: "No sign-in.", signIn: { host: "github.com", problem: "not_connected" } });

            action.mockResolvedValue({ error: "A pull request needs a title." });
            act(() => {
                current().open({ body: "", title: "Fix" });
            });
            await settle();

            expect(current().pullRequest).toStrictEqual({ kind: "error", message: "A pull request needs a title." });

            action.mockRejectedValue({ code: "TOO_MANY_REQUESTS" });
            act(() => {
                current().open({ body: "", title: "Fix" });
            });
            await settle();

            expect(current().pullRequest).toStrictEqual({ kind: "error", message: "", rateLimited: true });

            action.mockRejectedValue(new Error("offline"));
            act(() => {
                current().open({ body: "", title: "Fix" });
            });
            await settle();

            expect(current().pullRequest).toStrictEqual({ kind: "error", message: "" });
        });

        it("drops the answer for an earlier commit", async () => {
            await made();

            const slow = Promise.withResolvers<{ url: string }>();

            action.mockImplementationOnce(async () => await slow.promise);
            act(() => {
                current().open({ body: "", title: "Fix" });
            });
            act(() => {
                current().reset();
            });
            await act(async () => {
                slow.resolve({ url: "https://github.com/a/b/pull/1" });
                await Promise.resolve();
            });

            expect(current().pullRequest).toStrictEqual({ kind: "idle" });
        });
    });
});
