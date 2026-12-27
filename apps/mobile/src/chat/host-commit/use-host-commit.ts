import type { CommitRefusal, HostCommitState, HostCommitStatus, PullRequestState } from "@neore/client-runtime";
import { COMMIT_POLL_MS, COMMIT_WAIT_MS, commitStateOf, pullRequestStateOf, refusalOf } from "@neore/client-runtime";
import { useEffect, useRef, useState } from "react";

import { withCatch } from "@/lib/guarded";
import { settleQuietly } from "@/offline/quietly";

import type { CommitClient } from "./api";
import { openPullRequest, readCommitStatus, sendCommit, stopCommit } from "./api";

/** Reads of the status that fail one after the other before the commit is called unknown: one dropped connection is not the end of the wait. */
export const STATUS_FAILURES_MAX = 3;

/** What the pull request step becomes: the action's answer, or the failure of the call (the hourly limit is told apart, nothing else is). */
const openOutcome = async (client: CommitClient, input: { body: string; callId: string; threadId: string; title: string }): Promise<PullRequestState> => {
    try {
        return pullRequestStateOf(await openPullRequest(client, input));
    } catch (error) {
        return { kind: "error", message: "", ...refusalOf(error)?.reason === "rate_limited" && { rateLimited: true } };
    }
};

export interface HostCommit {
    cancel: () => void;
    open: (input: { body: string; title: string }) => void;
    pullRequest: PullRequestState;
    reset: () => void;
    start: (input: { message: string; paths: string[] }) => void;
    state: HostCommitState;
    /** Why the stop was not sent, once it was asked for and not queued; none otherwise. */
    stopProblem: "refused" | "unreachable" | undefined;
}

/**
 * One commit-and-push of a computer chat's files, and the pull request after it: the call that queues the commit, the status read (every `COMMIT_POLL_MS` while
 * it runs, until `COMMIT_WAIT_MS` have passed), a stop, and the action that opens the pull request. The computer's own answer says what was done; this never
 * says a commit or push happened because a call was sent. An answer that comes for an earlier commit (the person started again, or left) is dropped.
 */
export const useHostCommit = (client: () => CommitClient, threadId: string): HostCommit => {
    const [callId, setCallId] = useState<string>();
    const [isSending, setIsSending] = useState(false);
    const [refused, setRefused] = useState<{ reason?: CommitRefusal }>();
    const [unreachable, setUnreachable] = useState(false);
    const [read, setRead] = useState<{ callId: string; status: HostCommitStatus }>();
    const [failedFor, setFailedFor] = useState<string>();
    const [timedOut, setTimedOut] = useState<string>();
    const [pullRequest, setPullRequest] = useState<PullRequestState>({ kind: "idle" });
    const [stopProblem, setStopProblem] = useState<"refused" | "unreachable">();
    // Which commit the screen is on: an answer for an earlier one says nothing about this one.
    const generation = useRef(0);
    const isOpening = useRef(false);
    // Set at once, not with the state: two presses in one render must send one commit.
    const isStarting = useRef(false);

    // The screen was left: nothing that is still out changes it.
    useEffect(() => () => {
        generation.current += 1;
    }, []);

    useEffect(() => {
        if (callId === undefined) {
            return undefined;
        }

        let isActive = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let failures = 0;
        const startedAt = Date.now();

        const poll = async () => {
            const status = await withCatch(
                async () => await readCommitStatus(client(), { callId, threadId }),
                () => undefined,
            );

            if (!isActive) {
                return;
            }

            if (status === undefined) {
                failures += 1;

                if (failures >= STATUS_FAILURES_MAX) {
                    setFailedFor(callId);

                    return;
                }
            } else {
                failures = 0;
                setRead({ callId, status });

                if (status.state !== "running") {
                    return;
                }
            }

            // Judged after the read: a phone that was away for longer than the wait still hears what the computer answered meanwhile.
            if (Date.now() - startedAt >= COMMIT_WAIT_MS) {
                setTimedOut(callId);

                return;
            }

            timer = setTimeout(() => settleQuietly(poll()), COMMIT_POLL_MS);
        };

        settleQuietly(poll());

        return () => {
            isActive = false;
            clearTimeout(timer);
        };
        // `client` answers the one client of the app.
    }, [callId, threadId]);

    const forget = () => {
        generation.current += 1;
        isOpening.current = false;
        isStarting.current = false;
        setCallId(undefined);
        setIsSending(false);
        setRefused(undefined);
        setUnreachable(false);
        setRead(undefined);
        setFailedFor(undefined);
        setTimedOut(undefined);
        setStopProblem(undefined);
        setPullRequest({ kind: "idle" });
    };

    const start = (input: { message: string; paths: string[] }) => {
        if (isStarting.current) {
            return;
        }

        forget();
        isStarting.current = true;

        const mine = generation.current;

        const run = async () => {
            const outcome = await sendCommit(client(), { ...input, threadId });

            if (generation.current !== mine) {
                return;
            }

            isStarting.current = false;
            setIsSending(false);

            if (outcome.kind === "started") {
                setCallId(outcome.callId);
            } else if (outcome.kind === "refused") {
                setRefused(outcome.reason === undefined ? {} : { reason: outcome.reason });
            } else {
                setUnreachable(true);
            }
        };

        setIsSending(true);
        settleQuietly(run());
    };

    const cancel = () => {
        if (callId === undefined) {
            return;
        }

        const mine = generation.current;

        const run = async () => {
            const outcome = await stopCommit(client(), { callId, threadId });

            if (generation.current === mine) {
                setStopProblem(outcome === "refused" || outcome === "unreachable" ? outcome : undefined);
            }
        };

        setStopProblem(undefined);
        settleQuietly(run());
    };

    const open = (input: { body: string; title: string }) => {
        if (callId === undefined || isOpening.current) {
            return;
        }

        const mine = generation.current;

        const run = async () => {
            const outcome = await openOutcome(client(), { ...input, callId, threadId });

            if (generation.current === mine) {
                isOpening.current = false;
                setPullRequest(outcome);
            }
        };

        isOpening.current = true;
        setPullRequest({ kind: "opening" });
        settleQuietly(run());
    };

    const state = commitStateOf({
        callId,
        isSending,
        refused,
        status: read?.callId === callId ? read?.status : undefined,
        statusFailed: failedFor === callId,
        timedOut,
        unreachable,
    });

    return { cancel, open, pullRequest, reset: forget, start, state, stopProblem };
};
