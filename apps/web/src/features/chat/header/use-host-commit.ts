"use client";

import { useLingui } from "@lingui/react/macro";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import type { CommitRefusal, HostCommitState, PullRequestState } from "@neore/client-runtime";
import { COMMIT_POLL_MS, COMMIT_WAIT_MS, commitStateOf, pullRequestStateOf, refusalOf } from "@neore/client-runtime";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { useAction, useCRPC } from "@/lib/lunora/crpc";
import { notifyNative } from "@/lib/native/bridge";

export type { CommitRefusal, HostCommitState, PullRequestState, SignInProblem } from "@neore/client-runtime";
export { COMMIT_POLL_MS } from "@neore/client-runtime";

type Outcome = "done" | "failed" | "unknown";

const OUTCOMES: ReadonlySet<string> = new Set<Outcome>(["done", "failed", "unknown"]);
const isOutcome = (kind: string): kind is Outcome => OUTCOMES.has(kind);

/** What became of a commit that failed when it may have been made, or pushed, or nothing says: told as not known. A failure with no word on it is that too. */
const UNSURE_OUTCOMES: ReadonlySet<string | undefined> = new Set(["push_unknown", undefined, "unknown"]);

/** Tells the person how what they asked for ended; the desktop shell drops it while its window is focused, and the web build has no shell. */
export const useCommitNotice = () => {
    const { t } = useLingui();

    return (outcome: Outcome) => {
        // An outcome the page could not read is not told as a failure.
        let title = t`Commit did not finish`;

        if (outcome === "done") {
            title = t`Commit finished`;
        } else if (outcome === "unknown") {
            title = t`Commit outcome not known`;
        }

        void notifyNative({ title });
    };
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
    // A commit of a series: the series tells how it ended, once for all of them.
    const [isQuiet, setIsQuiet] = useState(false);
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

    const start = (input: { message: string; paths: string[]; planToken?: string }, options: { isQuiet?: boolean } = {}) => {
        if (send.isPending) {
            return;
        }

        generation.current += 1;
        setIsQuiet(options.isQuiet === true);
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

    // `from` names an earlier commit of this chat to open it for: of several commits, the last one made where a later one failed.
    const open = async (input: { body: string; title: string }, from: string | undefined = callId) => {
        if (from === undefined || pullRequest.kind === "opening") {
            return;
        }

        const mine = generation.current;

        setPullRequest({ kind: "opening" });

        try {
            const result = await openPullRequest({ ...input, callId: from, threadId: threadId as Id<"threads"> });

            if (generation.current === mine) {
                setPullRequest(pullRequestStateOf(result));
            }
        } catch (error) {
            if (generation.current === mine) {
                setPullRequest({ kind: "error", message: "", ...(refusalOf(error)?.reason === "rate_limited" && { rateLimited: true }) });
            }
        }
    };

    const state: HostCommitState = commitStateOf({ callId, isSending: send.isPending, refused, status, statusFailed, timedOut, unreachable });

    // Once per call, for a commit the person watched run.
    const notice = useCommitNotice();
    const announceable = useRef<string | undefined>(undefined);
    const { kind } = state;
    const announce = useEffectEvent(() => {
        if (callId === undefined || isQuiet) {
            return;
        }

        if (kind === "running") {
            announceable.current = callId;

            return;
        }

        if (announceable.current === callId && isOutcome(kind)) {
            announceable.current = undefined;
            // A commit that may have been made, or pushed, is told as not known, as a series tells it.
            notice(state.kind === "failed" && UNSURE_OUTCOMES.has(state.outcome) ? "unknown" : kind);
        }
    });

    useEffect(() => {
        announce();
    }, [callId, kind]);

    return { callId, cancel, open, pullRequest, reset, start, state, stopFailed };
};

export default useHostCommit;
