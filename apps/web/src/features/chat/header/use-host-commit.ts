"use client";

import { useLingui } from "@lingui/react/macro";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { useAction, useCRPC } from "@/lib/lunora/crpc";
import { notifyNative } from "@/lib/native/bridge";

/** Why the backend did not send the commit (`acp.commit.commitAndPush`). */
export type CommitRefusal =
    | "busy"
    | "ended"
    | "invalid"
    | "locked"
    | "moving"
    | "offline"
    | "out_of_scope"
    | "outdated"
    | "rate_limited"
    | "running"
    | "unpaired";

/** How often a running commit is asked about, and how long the page waits: the computer ends it before its call expires (five minutes). */
export const COMMIT_POLL_MS = 2000;
export const COMMIT_WAIT_MS = 5 * 60_000 + 15_000;

export interface MadeCommit {
    branch: string;
    canOpenPullRequest: boolean;
    /** The server to connect before a pull request can be opened there. */
    connectHost?: string;
    repository: string;
    sha: string;
}

export type HostCommitState =
    | { kind: "idle" }
    | { kind: "sending" }
    | { kind: "refused"; reason?: CommitRefusal }
    | { kind: "unreachable" }
    | { callId: string; kind: "running" }
    | { commit: MadeCommit; kind: "done" }
    /** The computer's own phrase, as the backend reports it. */
    | { kind: "failed"; reason?: string }
    /** The computer never answered, or the backend no longer knows the call. */
    | { kind: "unknown" };

/** Why the backend has no sign-in to open the pull request with, and on which host. */
export interface SignInProblem {
    host: string;
    problem: "expired" | "not_connected" | "unavailable";
}

export type PullRequestState =
    | { kind: "idle" }
    | { kind: "opening" }
    | { kind: "opened"; url: string }
    /** `message` is the backend's own words, or none; `signIn` what is wrong with the sign-in on a host; `rateLimited` the hourly limit. */
    | { kind: "error"; message: string; rateLimited?: boolean; signIn?: SignInProblem };

const refusedPullRequest = ({ error, host, problem }: Partial<SignInProblem> & { error: string }): PullRequestState => {
    return { kind: "error", message: error, ...(host !== undefined && problem !== undefined && { signIn: { host, problem } }) };
};

/** What a mutation error says: a refusal the backend raised, which a retry will not change, or `undefined` for a failure with no answer. */
const refusalOf = (error: unknown): { reason?: CommitRefusal } | undefined => {
    const { code, data } = (typeof error === "object" && error !== null ? error : {}) as { code?: unknown; data?: { code?: unknown } };
    const codes = [code, data?.code];

    if (codes.includes("FORBIDDEN")) {
        return { reason: "locked" };
    }

    if (codes.includes("MOVING")) {
        return { reason: "moving" };
    }

    if (codes.includes("TOO_MANY_REQUESTS")) {
        return { reason: "rate_limited" };
    }

    // The computer is limited to other projects than this chat's: not a fault in the message or the files.
    if (codes.includes("HOST_START_OUT_OF_SCOPE")) {
        return { reason: "out_of_scope" };
    }

    return codes.some((candidate) => candidate === "BAD_REQUEST" || candidate === "NOT_FOUND") ? { reason: "invalid" } : undefined;
};

/**
 * One commit-and-push of a host chat's files, and the pull request after it: the mutation that queues the commit, the status read (asked
 * again only while it runs), a stop, and the action that opens the pull request. The computer's own answer says what was done; this never
 * says a commit or push happened because a call was sent.
 */
const useHostCommit = (threadId: string) => {
    const crpc = useCRPC();
    const send = useMutation({ ...crpc.acp.commit.commitAndPush.mutationOptions(), networkMode: "always" });
    const stop = useMutation({ ...crpc.acp.commit.cancelHostCommit.mutationOptions(), networkMode: "always" });
    const openPullRequest = useAction(api.acp.commit.openCommitPullRequest);
    const [callId, setCallId] = useState<string | undefined>(undefined);
    const [refused, setRefused] = useState<{ reason?: CommitRefusal } | undefined>(undefined);
    const [unreachable, setUnreachable] = useState(false);
    const [timedOut, setTimedOut] = useState<string | undefined>(undefined);
    const [pullRequest, setPullRequest] = useState<PullRequestState>({ kind: "idle" });
    const [stopFailed, setStopFailed] = useState(false);
    // Which commit the page is on: an answer of the pull-request action for an earlier one is dropped.
    const generation = useRef(0);

    const { data: status, isError: statusFailed } = useQuery({
        ...crpc.acp.commit.getHostCommit.queryOptions(callId === undefined ? skipToken : { callId, threadId: threadId as Id<"threads"> }, { live: false }),
        // A hidden tab keeps asking: a push that finishes meanwhile is told when the person is back.
        refetchIntervalInBackground: true,
        // The person may have connected the server it named in another tab.
        refetchOnWindowFocus: (query) => (query.state.data?.connectHost === undefined ? false : "always"),
        refetchInterval: (query) => (query.state.data?.state === "running" && query.state.status !== "error" && timedOut !== callId ? COMMIT_POLL_MS : false),
    });

    const waiting = callId !== undefined && (status === undefined || status.state === "running");

    useEffect(() => {
        if (!waiting) {
            return undefined;
        }

        const timer = setTimeout(setTimedOut, COMMIT_WAIT_MS, callId);

        return () => clearTimeout(timer);
    }, [waiting, callId]);

    const start = (input: { message: string; paths: string[] }) => {
        if (send.isPending) {
            return;
        }

        generation.current += 1;
        setCallId(undefined);
        setRefused(undefined);
        setUnreachable(false);
        setTimedOut(undefined);
        setStopFailed(false);
        setPullRequest({ kind: "idle" });
        send.mutate(
            { ...input, threadId: threadId as Id<"threads"> },
            {
                onError: (error) => {
                    const refusal = refusalOf(error);

                    if (refusal === undefined) {
                        setUnreachable(true);
                    } else {
                        setRefused(refusal);
                    }
                },
                onSuccess: (result) => {
                    if (!result.sent || result.callId === undefined) {
                        setRefused({ reason: result.reason });

                        return;
                    }

                    setCallId(result.callId);
                },
            },
        );
    };

    const cancel = () => {
        if (callId === undefined) {
            return;
        }

        const mine = generation.current;

        // An answer for a stop asked on an earlier commit says nothing about this one.
        const report = (failed: boolean) => {
            if (generation.current === mine) {
                setStopFailed(failed);
            }
        };

        setStopFailed(false);
        stop.mutate(
            { callId, threadId: threadId as Id<"threads"> },
            {
                onError: () => report(true),
                // A resolved refusal queued no stop: "done" means the commit is over and the status read says so.
                onSuccess: (result) => report(!result.sent && result.reason !== "done"),
            },
        );
    };

    const reset = () => {
        generation.current += 1;
        setCallId(undefined);
        setRefused(undefined);
        setUnreachable(false);
        setTimedOut(undefined);
        setStopFailed(false);
        setPullRequest({ kind: "idle" });
        send.reset();
    };

    const open = async (input: { body: string; title: string }) => {
        if (callId === undefined || pullRequest.kind === "opening") {
            return;
        }

        const mine = generation.current;

        setPullRequest({ kind: "opening" });

        try {
            const result = await openPullRequest({ ...input, callId, threadId: threadId as Id<"threads"> });

            if (generation.current === mine) {
                setPullRequest("url" in result ? { kind: "opened", url: result.url } : refusedPullRequest(result));
            }
        } catch (error) {
            if (generation.current === mine) {
                setPullRequest({ kind: "error", message: "", ...(refusalOf(error)?.reason === "rate_limited" && { rateLimited: true }) });
            }
        }
    };

    let state: HostCommitState = { kind: "idle" };

    if (send.isPending) {
        state = { kind: "sending" };
    } else if (unreachable) {
        state = { kind: "unreachable" };
    } else if (refused !== undefined) {
        state = { kind: "refused", ...(refused.reason !== undefined && { reason: refused.reason }) };
    } else if (callId !== undefined) {
        if (status?.state === "done" && status.branch !== undefined && status.sha !== undefined && status.repository !== undefined) {
            state = {
                commit: {
                    branch: status.branch,
                    canOpenPullRequest: status.canOpenPullRequest === true,
                    ...(status.connectHost !== undefined && { connectHost: status.connectHost }),
                    repository: status.repository,
                    sha: status.sha,
                },
                kind: "done",
            };
        } else if (status?.state === "failed") {
            state = { kind: "failed", ...(status.reason !== undefined && { reason: status.reason }) };
        } else if (status?.state === "unknown" || statusFailed || timedOut === callId) {
            state = { kind: "unknown" };
        } else {
            state = { callId, kind: "running" };
        }
    }

    // The desktop shell tells the person when a commit they watched run has ended, once per call; it drops the notice while its window is
    // focused, and the web build has no shell.
    const { t } = useLingui();
    const announceable = useRef<string | undefined>(undefined);
    const { kind } = state;

    useEffect(() => {
        if (callId === undefined) {
            return;
        }

        if (kind === "running") {
            announceable.current = callId;

            return;
        }

        if (announceable.current === callId && ["done", "failed", "unknown"].includes(kind)) {
            announceable.current = undefined;
            // An outcome the page could not read is not told as a failure.
            let title = t`Commit did not finish`;

            if (kind === "done") {
                title = t`Commit finished`;
            } else if (kind === "unknown") {
                title = t`Commit outcome not known`;
            }

            void notifyNative({ title });
        }
    }, [callId, kind, t]);

    return { cancel, open, pullRequest, reset, start, state, stopFailed };
};

export default useHostCommit;
