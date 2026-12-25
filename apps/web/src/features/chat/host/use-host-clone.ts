"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { useCRPC } from "@/lib/lunora/crpc";
import { notifyNative } from "@/lib/native/bridge";

import { cloneMemoryGeneration, forgetClone, recallClone, rememberClone } from "./host-clone-memory";

/** Why the backend refused to send the clone (`acp.remote.cloneRepository`). */
export type CloneRefusal = "busy" | "ended" | "invalid" | "locked" | "moving" | "offline" | "outdated" | "rate_limited" | "unpaired";

/** How long a cancel counts as on its way: a little over the backend's claim window for a command (`ACP_CLAIM_WINDOW_MS`, 60 s), after which it can be asked again. */
export const CANCEL_RETRY_MS = 65_000;

/** How often a running clone is asked about. */
export const CLONE_POLL_MS = 2000;

/**
 * How long the page waits for a clone's answer. The computer ends a clone before its call expires (five minutes on the backend), so
 * a clone still running after this is one the page lost track of, not one still working.
 */
export const CLONE_WAIT_MS = 5 * 60_000 + 15_000;

export type HostCloneState =
    | { kind: "idle" }
    | { kind: "sending" }
    /** The backend did not send it. No reason: the backend gave none this page knows. */
    | { kind: "refused"; reason?: CloneRefusal }
    /** The request never reached the backend. */
    | { kind: "unreachable" }
    | { callId: string; kind: "running" }
    | { directory?: string; kind: "done" }
    /** The computer's own reason, as the backend reports it, when it gave one. */
    | { kind: "failed"; reason?: string }
    /** The computer never answered, or the backend no longer knows the call. */
    | { kind: "unknown" };

interface Started {
    callId: string;
    directory?: string;
}

/**
 * What a mutation error says: a refusal the backend raised (`LunoraError`, as `code` or as a domain `data.code`), which a retry will not
 * change, or `undefined` for a failure that never got an answer (a dropped connection, a timeout).
 */
const refusalOf = (error: unknown): { reason?: CloneRefusal } | undefined => {
    const { code, data } = (typeof error === "object" && error !== null ? error : {}) as { code?: unknown; data?: { code?: unknown } };
    const codes = [code, data?.code];

    if (codes.includes("FORBIDDEN")) {
        // The one forbidden answer of `cloneRepository`: a locked chat.
        return { reason: "locked" };
    }

    if (codes.includes("MOVING")) {
        return { reason: "moving" };
    }

    if (codes.includes("TOO_MANY_REQUESTS")) {
        return { reason: "rate_limited" };
    }

    return codes.some((candidate) => candidate === "BAD_REQUEST" || candidate === "NOT_FOUND") ? {} : undefined;
};

/**
 * One clone request from a host thread and the answer to it: the mutation that queues it, then the status read, which is asked again
 * only while the clone is running. One clone at a time per computer, so this keeps just the latest request.
 */
const useHostClone = (
    threadId: string,
    sessionId: string,
): { cancel: () => void; cancelFailed: boolean; cancelling: boolean; reset: () => void; start: (repo: string) => void; state: HostCloneState } => {
    const crpc = useCRPC();
    const { t } = useLingui();
    // Offline, the default network mode would pause the call before the Lunora client sees it, and the client is what queues a write.
    const send = useMutation({
        ...crpc.acp.remote.cloneRepository.mutationOptions(),
        networkMode: "always",
        // Here, not in the per-call callbacks of `mutate`: those are dropped when the person leaves the chat before the answer arrives, and
        // the call would then be lost to the page even though the computer is cloning.
        // The session the request was made in: an answer that arrives after it ended (another account signed in) is not remembered.
        onMutate: () => {
            return { generation: cloneMemoryGeneration() };
        },
        onSuccess: (result, _variables, context) => {
            if (result.sent && result.callId !== undefined && context?.generation === cloneMemoryGeneration()) {
                rememberClone(threadId, sessionId, { callId: result.callId, ...(result.directory !== undefined && { directory: result.directory }) });
            }
        },
    });
    const stop = useMutation({ ...crpc.acp.remote.cancelHostClone.mutationOptions(), networkMode: "always" });
    // The clone a cancel was asked for (from the press until the computer has had time to take it), and the one whose cancel could not be
    // sent: both are about that call alone, so a late answer for an earlier clone says nothing about the next.
    const [cancelAsked, setCancelAsked] = useState<string | undefined>(undefined);
    // The clone whose cancel the backend has queued: the computer's claim window runs from then, not from the press.
    const [cancelQueued, setCancelQueued] = useState<string | undefined>(undefined);
    const [cancelFailedFor, setCancelFailedFor] = useState<string | undefined>(undefined);
    // A clone asked for a moment ago in this session, before the person left this chat, is read again: its answer is still on the backend.
    const [started, setStarted] = useState<Started | undefined>(() => recallClone(threadId, sessionId));
    const [refused, setRefused] = useState<{ reason?: CloneRefusal } | undefined>(undefined);
    const [unreachable, setUnreachable] = useState(false);
    const [timedOut, setTimedOut] = useState<string | undefined>(undefined);

    const { data: status, isError: statusFailed } = useQuery({
        // A one-shot read asked again on a timer: the answer is a call's result, read for seconds at most.
        ...crpc.acp.remote.getHostClone.queryOptions(started === undefined ? skipToken : { callId: started.callId, threadId: threadId as Id<"threads"> }, {
            live: false,
        }),
        // Stops once the page has given up on the call, or a read failed (it then reads as no answer), so a clone it no longer tracks is not
        // asked about every two seconds.
        refetchInterval: (query) =>
            query.state.data?.state === "running" && query.state.status !== "error" && timedOut !== started?.callId ? CLONE_POLL_MS : false,
    });

    const startedCallId = started?.callId;
    // The wait starts when the call is queued, not when a read first answers: a first read that never returns must still end.
    const waiting = startedCallId !== undefined && (status === undefined || status.state === "running");

    useEffect(() => {
        if (!waiting) {
            return undefined;
        }

        const timer = setTimeout(setTimedOut, CLONE_WAIT_MS, startedCallId);

        return () => clearTimeout(timer);
    }, [waiting, startedCallId]);

    const clear = () => {
        // Only a result this page has shown is the person's to dismiss: a call remembered while this page was away is still unseen.
        if (started !== undefined) {
            forgetClone(threadId, sessionId);
        }

        setStarted(undefined);
        setRefused(undefined);
        setUnreachable(false);
        setTimedOut(undefined);
    };

    const start = (repo: string) => {
        if (send.isPending) {
            return;
        }

        clear();
        send.mutate(
            { repo, threadId: threadId as Id<"threads"> },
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
                    if (!result.sent) {
                        setRefused({ reason: result.reason });

                        return;
                    }

                    if (result.callId === undefined) {
                        setRefused({});

                        return;
                    }

                    setStarted({ callId: result.callId, directory: result.directory });
                },
            },
        );
    };

    const reset = () => {
        clear();
        send.reset();
    };

    // Asks the computer to stop the clone. Nothing here says the clone stopped: the computer's own answer, read above, does. A computer
    // that cannot stop it finishes it, and that is what is shown.
    const cancel = () => {
        if (started === undefined || cancelAsked === started.callId) {
            return;
        }

        const { callId: cancelled } = started;
        const settle = (failed: boolean) => {
            // Asked about this clone no more, and only if it is still the one asked about: a later press for another clone is not undone.
            setCancelAsked((asked) => (asked === cancelled ? undefined : asked));

            if (failed) {
                setCancelFailedFor(cancelled);
            }
        };

        setCancelFailedFor(undefined);
        setCancelAsked(cancelled);
        stop.mutate(
            { callId: cancelled, threadId: threadId as Id<"threads"> },
            {
                onError: () => settle(true),
                // `done`: the clone ended meanwhile, and the next read of its status shows how. A cancel that was queued stays asked.
                onSuccess: (result) => {
                    if (result.sent) {
                        setCancelQueued(cancelled);
                    } else {
                        settle(result.reason !== "done");
                    }
                },
            },
        );
    };

    // A cancel the computer has not taken within its claim window (it was away) is asked about no more, so the person can press again.
    useEffect(() => {
        if (cancelAsked === undefined || cancelQueued !== cancelAsked) {
            return undefined;
        }

        const timer = setTimeout(() => {
            setCancelAsked(undefined);
            setCancelQueued(undefined);
        }, CANCEL_RETRY_MS);

        return () => clearTimeout(timer);
    }, [cancelAsked, cancelQueued]);

    let state: HostCloneState = { kind: "idle" };

    if (send.isPending) {
        state = { kind: "sending" };
    } else if (unreachable) {
        state = { kind: "unreachable" };
    } else if (refused !== undefined) {
        state = refused.reason === undefined ? { kind: "refused" } : { kind: "refused", reason: refused.reason };
    } else if (started !== undefined) {
        if (status?.state === "done") {
            state = started.directory === undefined ? { kind: "done" } : { directory: started.directory, kind: "done" };
        } else if (status?.state === "failed") {
            state = status.reason === undefined ? { kind: "failed" } : { kind: "failed", reason: status.reason };
        } else if (statusFailed || status?.state === "unknown" || timedOut === started.callId) {
            // A failed read is lost contact even when an earlier read said running: the query keeps that older answer.
            state = { kind: "unknown" };
        } else {
            // Until the first read answers, the clone is running as far as this page can tell.
            state = { callId: started.callId, kind: "running" };
        }
    }

    // The desktop shell tells the person when a clone they watched run has ended, once per call; it drops the notice while its window is
    // focused, and the web build has no shell.
    const announceable = useRef<string | undefined>(undefined);
    const callId = started?.callId;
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
            void notifyNative({ title: kind === "done" ? t`Clone finished` : t`Clone did not finish` });
        }
    }, [callId, kind, t]);

    return {
        cancel,
        cancelFailed: started !== undefined && cancelFailedFor === started.callId,
        cancelling: started !== undefined && cancelAsked === started.callId,
        reset,
        start,
        state,
    };
};

export default useHostClone;
