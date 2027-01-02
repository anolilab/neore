"use client";

import type { Id } from "@neore/backend/dataModel";
import type { CommitRefusal, MadeCommit, PlannedFile, ProposedCommit } from "@neore/client-runtime";
import { COMMIT_POLL_MS, commitPathsOf, oneCommitOf, outcomeOfFailedCommit, plannedFilesOf, refusalOf } from "@neore/client-runtime";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

import type useHostCommit from "./use-host-commit";
import { useCommitNotice } from "./use-host-commit";

/** What was sent to the computer to plan, and what came of sending it. */
interface Asked {
    callId?: string;
    /** The single commit's message as it was, which the one commit starts with. */
    message: string;
    paths: string[];
    refused?: { reason?: CommitRefusal };
    unreachable?: boolean;
}

export type Proposal =
    | { commits: ProposedCommit[]; files: PlannedFile[]; kind: "ready"; token: string }
    | { kind: "failed"; reason?: string; refused?: { reason?: CommitRefusal } }
    | { kind: "reading" }
    | { kind: "unreachable" };

/** The commits as they were when the button was pressed, and how far they got. */
export interface SeriesRun {
    commits: ProposedCommit[];
    files: PlannedFile[];
    /** Set by Stop while the commit under way had no call id yet: it is asked to stop when the id arrives. */
    isCancelWanted: boolean;
    /** Set by Stop: the commit under way is asked to stop, and no later one is started. */
    isHalted: boolean;
    /** Set once a commit did not succeed, or nothing said whether it did: nothing more is started, whatever is heard afterwards. */
    isOver: boolean;
    /** The commits that were made and pushed, in the order of {@link SeriesRun.commits}. */
    made: { callId: string; commit: MadeCommit }[];
    token: string;
}

const STOPPED: ReadonlySet<string> = new Set(["failed", "refused", "unknown", "unreachable"]);

/**
 * Several commits from one set of changes: the computer's plan of the chat's files, the commits the person edits, and then each of them through
 * the same commit as a single one ({@link useHostCommit}), one after the other. The first that does not succeed ends it for good: only a press of
 * the button starts a commit again.
 */
const useCommitSeries = (threadId: string, commit: ReturnType<typeof useHostCommit>) => {
    const crpc = useCRPC();
    const send = useMutation({ ...crpc.acp.commit.planCommit.mutationOptions(), networkMode: "always" });
    const [asked, setAsked] = useState<Asked | undefined>(undefined);
    const [edited, setEdited] = useState<{ commits: ProposedCommit[]; token: string } | undefined>(undefined);
    const [run, setRun] = useState<SeriesRun | undefined>(undefined);
    // An answer for an earlier read says nothing about this one.
    const generation = useRef(0);

    const { data: status, isError: statusFailed } = useQuery({
        ...crpc.acp.commit.getCommitPlan.queryOptions(asked?.callId === undefined ? skipToken : { callId: asked.callId, threadId: threadId as Id<"threads"> }, {
            live: false,
        }),
        refetchIntervalInBackground: true,
        refetchInterval: (query) => (query.state.data?.state === "running" && query.state.status !== "error" ? COMMIT_POLL_MS : false),
    });

    const proposalOf = (): Proposal | undefined => {
        if (asked === undefined) {
            return undefined;
        }

        if (asked.unreachable === true || statusFailed) {
            return { kind: "unreachable" };
        }

        if (asked.refused !== undefined) {
            return { kind: "failed", refused: asked.refused };
        }

        if (status === undefined || status.state === "running") {
            return { kind: "reading" };
        }

        const files = status.states === undefined ? undefined : plannedFilesOf(asked.paths, status.states);

        if (status.state !== "done" || status.token === undefined || files === undefined) {
            return { kind: "failed", ...(status.reason !== undefined && { reason: status.reason }) };
        }

        const commits = edited?.token === status.token ? edited.commits : oneCommitOf(files, asked.message);

        return { commits, files, kind: "ready", token: status.token };
    };
    const proposal = proposalOf();

    /** Asks the computer how these files stand. Whatever was proposed or run before is gone. */
    const read = (paths: string[], message: string) => {
        generation.current += 1;

        const mine = generation.current;
        const answer = (rest: Partial<Asked>) => {
            if (generation.current === mine) {
                setAsked({ message, paths, ...rest });
            }
        };

        commit.reset();
        setRun(undefined);
        setEdited(undefined);
        setAsked({ message, paths });
        send.mutate(
            { paths, threadId: threadId as Id<"threads"> },
            {
                onError: (error) => {
                    const refusal = refusalOf(error);

                    answer(refusal === undefined ? { unreachable: true } : { refused: refusal });
                },
                onSuccess: (result) => {
                    answer(result.sent && result.callId !== undefined ? { callId: result.callId } : { refused: { reason: result.reason } });
                },
            },
        );
    };

    const leave = () => {
        generation.current += 1;
        commit.reset();
        setAsked(undefined);
        setEdited(undefined);
        setRun(undefined);
    };

    const edit = (commits: ProposedCommit[]) => {
        if (proposal?.kind === "ready") {
            setEdited({ commits, token: proposal.token });
        }
    };

    const startOne = (series: SeriesRun, index: number) => {
        const next = series.commits[index];

        if (next) {
            commit.start({ message: next.message, paths: commitPathsOf(next, series.files), planToken: series.token }, { isQuiet: true });
        }
    };

    /** Makes the commits as they are shown now. */
    const start = () => {
        if (proposal?.kind !== "ready" || run !== undefined) {
            return;
        }

        const series: SeriesRun = {
            commits: proposal.commits,
            files: proposal.files,
            isCancelWanted: false,
            isHalted: false,
            isOver: false,
            made: [],
            token: proposal.token,
        };

        setRun(series);
        startOne(series, 0);
    };

    const { callId, state } = commit;

    const halt = () => {
        setRun((series) => series && { ...series, isCancelWanted: callId === undefined, isHalted: true });
        // Does nothing while there is no call id.
        commit.cancel();
    };

    // The next commit starts only once the computer says the one before it was made and pushed.
    const follow = useEffectEvent(() => {
        if (run === undefined) {
            return;
        }

        if (STOPPED.has(state.kind)) {
            setRun({ ...run, isCancelWanted: false, isOver: true });

            return;
        }

        if (run.isCancelWanted && state.kind === "running") {
            setRun({ ...run, isCancelWanted: false });
            commit.cancel();

            return;
        }

        if (state.kind !== "done" || callId === undefined || run.made.some((made) => made.callId === callId)) {
            return;
        }

        const series = { ...run, isCancelWanted: false, made: [...run.made, { callId, commit: state.commit }] };

        setRun(series);

        if (!series.isHalted && !series.isOver) {
            startOne(series, series.made.length);
        }
    });

    useEffect(() => {
        follow();
    }, [callId, state.kind]);

    const isRecorded = run?.made.some((made) => made.callId === callId) === true;
    const isRunning =
        run !== undefined &&
        !run.isOver &&
        !STOPPED.has(state.kind) &&
        run.made.length < run.commits.length &&
        !(run.isHalted && state.kind === "done" && isRecorded);

    // One notice for the whole run, when no more of it is coming.
    const notice = useCommitNotice();
    const announced = useRef<string | undefined>(undefined);
    const announce = useEffectEvent(() => {
        if (run === undefined || isRunning || announced.current === run.token) {
            return;
        }

        announced.current = run.token;

        const outcome = state.kind === "failed" ? outcomeOfFailedCommit(state.reason) : undefined;
        const isUnknown = state.kind === "unknown" || state.kind === "unreachable" || outcome === "unknown" || outcome === "push_unknown";

        if (run.made.length === run.commits.length) {
            notice("done");
        } else {
            notice(isUnknown ? "unknown" : "failed");
        }
    });

    useEffect(() => {
        announce();
    }, [isRunning, run?.token]);

    // What was stored with a commit is the access as it was then: a host may have been connected since, so the last one made is asked again.
    const last = run?.made.at(-1);
    const { data: access } = useQuery({
        ...crpc.acp.commit.getHostCommit.queryOptions(
            !isRunning && last?.commit.connectHost !== undefined ? { callId: last.callId, threadId: threadId as Id<"threads"> } : skipToken,
            { live: false },
        ),
        refetchOnWindowFocus: "always",
    });
    const lastMade =
        last && access?.state === "done"
            ? { ...last, commit: { ...last.commit, canOpenPullRequest: access.canOpenPullRequest === true, connectHost: access.connectHost } }
            : last;

    return { edit, halt, isOn: asked !== undefined, isRunning, lastMade, leave, proposal, read, run, start, state };
};

export default useCommitSeries;
