"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { changedPathsOf, commitMessageFits, isSeriesReady, PULL_REQUEST_BODY_MAX, PULL_REQUEST_TITLE_MAX } from "@neore/client-runtime";
import { Button } from "@neore/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@neore/ui/components/dialog";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import { Textarea } from "@neore/ui/components/textarea";
import { CheckIcon, CircleNotchIcon, GitPullRequestIcon, WarningIcon } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import type { FC } from "react";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import { useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { useChatMessages } from "@/features/chat/core/context/chat-context";
import useHostSendErrorMessages from "@/features/chat/host/host-send-errors";
import { prefillComposer } from "@/features/chat/thread/composer-prefill";
import { useRequestWords } from "@/features/develop/lib/use-request-noun";
import useSmallJob, { SmallJobError } from "@/features/local-models/hooks/use-small-job";
import { COMMIT_SYSTEM_PROMPT, commitDraftOf, commitPromptOf } from "@/features/local-models/lib/background-text";
import { describeLocalError } from "@/features/local-models/lib/local-errors";
import { useFeatureFlagEnabled } from "@/lib/analytics/posthog-client";

import type { CommitDraft } from "./commit-draft";
import { buildDraftPrompt, lastDraftOf } from "./commit-draft";
import { commitReasonText, pullRequestMessageText } from "./commit-reasons";
import { CommitSeriesEditor, CommitSeriesRun } from "./commit-series";
import useCommitSeries from "./use-commit-series";
import type { CommitRefusal, HostCommitState, PullRequestState, SignInProblem } from "./use-host-commit";
import useHostCommit from "./use-host-commit";

/** The states in which the person can start again. */
const RETRYABLE: ReadonlySet<HostCommitState["kind"]> = new Set(["failed", "refused", "unknown", "unreachable"]);

/** The PostHog flag that shows the direct action. Off unless it is turned on. */
export const DIRECT_COMMIT_FLAG = "direct-commit-pr";

const EMPTY: CommitDraft = { body: "", commit: "", title: "" };

/** What each refusal says: most reuse the words of a refused send; two are this action's own. */
const useRefusalTexts = (): Record<CommitRefusal, string> => {
    const { t } = useLingui();
    const send = useHostSendErrorMessages();

    return {
        busy: send.busy,
        ended: send.session_ended,
        invalid: t`The message or the file names are not ones the computer will take.`,
        locked: send.locked,
        moving: send.moving,
        offline: send.offline,
        out_of_scope: t`That computer may only be used in some projects, and this chat is not in one of them. Change this in the computer's settings.`,
        outdated: send.outdated,
        rate_limited: send.rate_limited,
        running: send.turn_running,
        unpaired: t`That computer is no longer paired.`,
    };
};

interface Status {
    text: string;
    tone: "failed" | "ok" | "working";
}

/** What to say about the commit as it stands: nothing while it has not been asked for. */
const useStatusOf = (state: HostCommitState): Status | undefined => {
    const { i18n, t } = useLingui();
    const refusals = useRefusalTexts();

    switch (state.kind) {
        case "done": {
            return { text: t`Pushed ${state.commit.branch} as ${state.commit.sha.slice(0, 8)}.`, tone: "ok" };
        }
        case "failed": {
            return { text: state.reason === undefined ? t`The commit could not be made.` : commitReasonText(i18n, state.reason), tone: "failed" };
        }
        case "refused": {
            return { text: state.reason === undefined ? t`The commit could not be started.` : refusals[state.reason], tone: "failed" };
        }
        case "running":
        case "sending": {
            return { text: t`Committing and pushing…`, tone: "working" };
        }
        case "unknown": {
            return { text: t`The computer did not answer. Check the repository there before trying again.`, tone: "failed" };
        }
        case "unreachable": {
            return { text: t`Could not reach the server. Try again.`, tone: "failed" };
        }
        default: {
            return undefined;
        }
    }
};

/** The state of reading the changes for several commits, told in the words a commit in that state is. */
const useSeriesStatusOf = (series: ReturnType<typeof useCommitSeries>): Status | undefined => {
    const { t } = useLingui();
    const { proposal, run } = series;
    const isReading = run === undefined && proposal?.kind === "reading";
    let shown: HostCommitState = series.state;

    if (run === undefined && proposal?.kind === "failed") {
        shown = proposal.refused
            ? { kind: "refused", ...proposal.refused }
            : { kind: "failed", ...(proposal.reason !== undefined && { reason: proposal.reason }) };
    } else if (run === undefined && proposal?.kind === "unreachable") {
        shown = { kind: "unreachable" };
    }

    const status = useStatusOf(shown);

    return isReading ? { text: t`Reading the changes on the computer…`, tone: "working" } : status;
};

/** What is wrong with the sign-in on the host the branch was pushed to, and what to do about it. */
const useSignInText = (): ((signIn: SignInProblem) => string) => {
    const { t } = useLingui();
    const { requestNoun } = useRequestWords();

    return ({ host, problem }) => {
        switch (problem) {
            case "expired": {
                return t`${host} needs to be connected again to open the ${requestNoun}. The branch is pushed.`;
            }
            case "not_connected": {
                return t`Connect ${host} in Settings to open the ${requestNoun}. The branch is pushed.`;
            }
            default: {
                return t`${host} could not be reached to open the ${requestNoun}. The branch is pushed.`;
            }
        }
    };
};

/** What to say when the pull request could not be opened: the limit, the sign-in, the backend's own words, or a general line; nothing otherwise. */
const usePullRequestError = (pullRequest: PullRequestState): string => {
    const { i18n, t } = useLingui();
    const { requestNoun, requestNouns } = useRequestWords();
    const signInText = useSignInText();

    if (pullRequest.kind !== "error") {
        return "";
    }

    if (pullRequest.rateLimited === true) {
        return t`Too many ${requestNouns} were opened lately. The branch is pushed; try again in a while.`;
    }

    if (pullRequest.signIn !== undefined) {
        return signInText(pullRequest.signIn);
    }

    return pullRequest.message === ""
        ? t`The ${requestNoun} could not be opened.`
        : pullRequestMessageText(i18n, pullRequest.message, { requestNoun, requestNouns });
};

/** Room for a commit message and a description of several paragraphs. */
const LOCAL_DRAFT_TOKENS = 1500;

/** Writes the text from the chat's changes, by the model the person chose for small texts. Offered only when they chose one. */
const LocalDraftButton: FC<{ draft: CommitDraft; isDisabled: boolean; onDraft: (draft: CommitDraft) => void }> = ({ draft, isDisabled, onDraft }) => {
    const { i18n, t } = useLingui();
    const { messages } = useChatMessages();
    const { data: settings } = useUserSettings();
    const askModel = useSmallJob();
    const model = settings?.backgroundModel;
    const closed = useRef<AbortController | null>(null);
    /** The form as it was when the model was asked. */
    const asked = useRef(draft);
    const { data, error, isPending, mutate } = useMutation({
        mutationFn: async (chosen: string) => {
            const answer = await askModel(chosen, {
                maxTokens: LOCAL_DRAFT_TOKENS,
                prompt: commitPromptOf(messages),
                signal: closed.current?.signal,
                system: COMMIT_SYSTEM_PROMPT,
            });

            return commitDraftOf(answer) ?? null;
        },
        networkMode: "always",
        onSuccess: (written) => {
            if (written) {
                // What the person typed while the model wrote is theirs.
                onDraft({
                    body: draft.body === asked.current.body ? written.body : draft.body,
                    commit: draft.commit === asked.current.commit ? written.commit : draft.commit,
                    title: draft.title === asked.current.title ? written.title : draft.title,
                });
            }
        },
        retry: 0,
    });

    // Nobody reads the text once the dialog is closed: the model may stop.
    useEffect(() => {
        const controller = new AbortController();

        closed.current = controller;

        return () => {
            controller.abort();
        };
    }, []);

    if (!model) {
        return null;
    }

    const problem = () => {
        if (error) {
            return error instanceof SmallJobError ? i18n._(describeLocalError(error.info)) : t`Could not reach the server. Try again.`;
        }

        return data === null ? t`Your local model's answer could not be used as a commit text. Try again, or pick a larger model in the settings.` : "";
    };

    return (
        <>
            {/* Focusable while it works: a disabled button would drop the focus it was pressed with. */}
            <Button
                aria-disabled={isPending}
                disabled={isDisabled}
                onClick={() => {
                    if (isPending) {
                        return;
                    }

                    asked.current = draft;
                    mutate(model);
                }}
                size="sm"
                variant="outline"
            >
                {isPending && <CircleNotchIcon aria-hidden className="size-4 animate-spin" />}
                {isPending ? t`Your local model is writing…` : t`Write with my local model`}
            </Button>
            <p className="text-destructive w-full text-sm empty:hidden" role="alert">
                {problem()}
            </p>
        </>
    );
};

interface DirectCommitDialogProps {
    commit: ReturnType<typeof useHostCommit>;
    draft: CommitDraft;
    onClose: () => void;
    onDraft: (draft: CommitDraft) => void;
    series: ReturnType<typeof useCommitSeries>;
    threadId: string;
}

/** The dialog's body: read only while it is open, since it reads the chat's messages. */
const DirectCommitDialog: FC<DirectCommitDialogProps> = ({ commit, draft, onClose, onDraft, series, threadId }) => {
    const { i18n, t } = useLingui();
    const { requestNoun, requestNouns } = useRequestWords();
    const { messages, messagesStatus } = useChatMessages();
    const { cancel, open, pullRequest, reset, start, state, stopFailed } = commit;
    // The older messages load as the chat is scrolled: the files their turns changed are not listed until they are.
    const olderUnloaded = messagesStatus === "CanLoadMore" || messagesStatus === "LoadingMore";
    const paths = useMemo(() => changedPathsOf(messages), [messages]);
    const agentDraft = useMemo(() => lastDraftOf(messages), [messages]);
    const closeButton = useRef<HTMLButtonElement>(null);
    // These buttons go away when the state is reset: focus moves to a button that stays.
    const startAgain = () => {
        reset();
        closeButton.current?.focus();
    };
    const ids = { body: useId(), commit: useId(), commitHint: useId(), title: useId(), titleHint: useId() };
    const inSeries = series.isOn;
    const proposal = inSeries && series.run === undefined ? series.proposal : undefined;
    const ready = proposal?.kind === "ready" ? proposal : undefined;
    const busy = state.kind === "sending" || state.kind === "running" || series.isRunning;
    // Of several commits the pull request opens from the last one made and pushed, once no more is coming.
    const last = series.isRunning ? undefined : series.run?.made.at(-1);
    const single = state.kind === "done" ? state.commit : undefined;
    const madeCommit = inSeries ? last?.commit : single;
    const made = madeCommit !== undefined;
    const commitFits = commitMessageFits(draft.commit);
    const canStart = !busy && !made && paths.length > 0 && draft.commit.trim() !== "" && commitFits;
    const canOpenPullRequest =
        madeCommit?.canOpenPullRequest === true && draft.title.trim() !== "" && pullRequest.kind !== "opening" && pullRequest.kind !== "opened";
    // With several commits the pull request's text is asked for once there is a branch to open it for.
    const showsPullRequestText = !inSeries || made;

    // Once the commit runs its message is shown as it was sent: only the pull request's fields are filled.
    const fill = (text: CommitDraft) => onDraft(made || busy ? { ...text, commit: draft.commit } : text);
    const pullRequestError = usePullRequestError(pullRequest);

    // The commit is made and the title is blank: the pull request cannot be opened until it is filled.
    const titleBlocks = madeCommit?.canOpenPullRequest === true && draft.title.trim() === "" && pullRequest.kind !== "opened";

    const signInText = useSignInText();
    const singleStatus = useStatusOf(state);
    const seriesStatus = useSeriesStatusOf(series);
    const status = inSeries ? seriesStatus : singleStatus;
    // The button pressed goes away with what it read: focus moves to a button that stays.
    const readSeries = () => {
        series.read(paths, draft.commit);
        closeButton.current?.focus();
    };

    return (
        <>
            <DialogHeader>
                <DialogTitle>
                    <Trans>Commit and open a {requestNoun}</Trans>
                </DialogTitle>
                <DialogDescription>
                    {inSeries ? (
                        <Trans>
                            The commits below are made in this order on the computer this chat runs on, and the branch is pushed after each. A file in no commit
                            stays uncommitted. Keep this chat open until the last one is made.
                        </Trans>
                    ) : (
                        <Trans>
                            The files below are committed on the computer this chat runs on and the branch is pushed. Nothing else is staged. Read the text
                            first.
                        </Trans>
                    )}
                </DialogDescription>
            </DialogHeader>
            <DialogPanel className="flex flex-col gap-3">
                {!inSeries && (
                    <>
                        <p className="text-sm font-medium">
                            {paths.length === 0 ? t`No file was changed in this chat.` : t`Files changed in this chat: ${paths.length}`}
                        </p>
                        {olderUnloaded && (
                            <p className="text-muted-foreground text-xs">
                                <Trans>Older messages are not loaded, so the files their turns changed are not listed.</Trans>
                            </p>
                        )}
                        {paths.length > 0 && (
                            <ul className="text-muted-foreground font-mono text-xs">
                                {paths.map((path) => (
                                    <li key={path}>{path}</li>
                                ))}
                            </ul>
                        )}
                        {paths.length > 1 && !made && (
                            <Button className="self-start px-0" disabled={busy} onClick={readSeries} size="sm" variant="link">
                                <Trans>Split into several commits</Trans>
                            </Button>
                        )}
                    </>
                )}
                {olderUnloaded && inSeries && (
                    <p className="text-muted-foreground text-xs">
                        <Trans>Older messages are not loaded, so the files their turns changed are not listed.</Trans>
                    </p>
                )}
                {ready && (
                    <CommitSeriesEditor
                        commits={ready.commits}
                        files={ready.files}
                        key={ready.token}
                        onClose={onClose}
                        onCommits={series.edit}
                        threadId={threadId}
                    />
                )}
                {series.run && <CommitSeriesRun isRunning={series.isRunning} run={series.run} state={state} />}
                {inSeries && !series.isRunning && (
                    <Button
                        className="self-start px-0"
                        onClick={() => {
                            // After commits were made, the single message that stood before them is not one for what is left.
                            if (series.run?.made.length) {
                                onDraft({ ...draft, commit: "" });
                            }

                            series.leave();
                            closeButton.current?.focus();
                        }}
                        size="sm"
                        variant="link"
                    >
                        <Trans>Back to one commit</Trans>
                    </Button>
                )}
                {showsPullRequestText && (
                    <>
                        <div className="flex flex-wrap gap-2">
                            <Button
                                onClick={() => {
                                    prefillComposer(threadId, buildDraftPrompt(i18n, requestNoun));
                                    onClose();
                                }}
                                size="sm"
                                variant="outline"
                            >
                                <Trans>Ask the agent to write the text</Trans>
                            </Button>
                            <Button
                                disabled={agentDraft === undefined || busy || pullRequest.kind === "opening" || pullRequest.kind === "opened"}
                                onClick={() => agentDraft && fill(agentDraft)}
                                size="sm"
                                variant="outline"
                            >
                                <Trans>Use the agent&apos;s text</Trans>
                            </Button>
                            <LocalDraftButton
                                draft={draft}
                                isDisabled={paths.length === 0 || busy || pullRequest.kind === "opening" || pullRequest.kind === "opened"}
                                onDraft={fill}
                            />
                        </div>
                        {!inSeries && (
                            <>
                                <Label className="text-sm font-medium" htmlFor={ids.commit}>
                                    <Trans>Commit message</Trans>
                                </Label>
                                <Textarea
                                    aria-describedby={commitFits ? undefined : ids.commitHint}
                                    aria-invalid={!commitFits}
                                    disabled={busy || made}
                                    id={ids.commit}
                                    onChange={(event) => onDraft({ ...draft, commit: event.target.value })}
                                    required
                                    rows={4}
                                    value={draft.commit}
                                />
                                {!commitFits && (
                                    <p className="text-destructive text-sm" id={ids.commitHint} role="alert">
                                        <Trans>The commit message is over 4096 bytes or holds a character the computer refuses. Shorten it.</Trans>
                                    </p>
                                )}
                            </>
                        )}
                        <Label className="text-sm font-medium" htmlFor={ids.title}>
                            <Trans>Title of the {requestNoun}</Trans>
                        </Label>
                        <Input
                            aria-describedby={titleBlocks ? ids.titleHint : undefined}
                            aria-invalid={titleBlocks}
                            disabled={pullRequest.kind === "opened" || pullRequest.kind === "opening"}
                            id={ids.title}
                            maxLength={PULL_REQUEST_TITLE_MAX}
                            onChange={(event) => onDraft({ ...draft, title: event.target.value })}
                            required={madeCommit?.canOpenPullRequest === true}
                            value={draft.title}
                        />
                        {titleBlocks && (
                            <p className="text-destructive text-sm" id={ids.titleHint} role="alert">
                                <Trans>Enter a title for the {requestNoun}.</Trans>
                            </p>
                        )}
                        <Label className="text-sm font-medium" htmlFor={ids.body}>
                            <Trans>Description of the {requestNoun}</Trans>
                        </Label>
                        <Textarea
                            disabled={pullRequest.kind === "opened" || pullRequest.kind === "opening"}
                            id={ids.body}
                            maxLength={PULL_REQUEST_BODY_MAX}
                            onChange={(event) => onDraft({ ...draft, body: event.target.value })}
                            rows={5}
                            value={draft.body}
                        />
                    </>
                )}
                <div aria-live="polite" role="status">
                    {status && (
                        <p className={status.tone === "failed" ? "text-destructive flex items-center gap-1 text-sm" : "flex items-center gap-1 text-sm"}>
                            {status.tone === "working" && <CircleNotchIcon aria-hidden className="size-4 animate-spin" />}
                            {status.tone === "ok" && <CheckIcon aria-hidden className="size-4" />}
                            {status.tone === "failed" && <WarningIcon aria-hidden className="size-4" />}
                            {status.text}
                        </p>
                    )}
                    {pullRequest.kind === "opening" && (
                        <p className="text-sm">
                            <Trans>Opening {requestNoun}…</Trans>
                        </p>
                    )}
                    {stopFailed && state.kind === "running" && (
                        <p className="text-destructive text-sm">
                            <Trans>Could not reach the server. Try again.</Trans>
                        </p>
                    )}
                    {madeCommit && !madeCommit.canOpenPullRequest && (
                        <p className="text-muted-foreground text-sm">
                            {madeCommit.connectHost === undefined
                                ? t`This host's ${requestNouns} cannot be opened from here. The branch is pushed.`
                                : signInText({ host: madeCommit.connectHost, problem: "not_connected" })}
                        </p>
                    )}
                    {pullRequest.kind === "opened" && (
                        <p className="text-sm">
                            <a className="underline" href={pullRequest.url} rel="noreferrer" target="_blank">
                                <Trans>View the {requestNoun}</Trans>
                            </a>
                        </p>
                    )}
                    {pullRequest.kind === "error" && <p className="text-destructive text-sm">{pullRequestError}</p>}
                </div>
            </DialogPanel>
            <DialogFooter>
                {(series.isRunning || state.kind === "running") && (
                    <Button
                        onClick={() => {
                            // Of several commits, Stop also keeps the later ones from starting.
                            if (series.isRunning) {
                                series.halt();
                            } else {
                                cancel();
                            }

                            // The Stop button goes away when the call ends: focus moves to a button that stays.
                            closeButton.current?.focus();
                        }}
                        variant="outline"
                    >
                        <Trans>Stop</Trans>
                    </Button>
                )}
                {!inSeries && RETRYABLE.has(state.kind) && (
                    <Button onClick={startAgain} variant="outline">
                        <Trans>Try again</Trans>
                    </Button>
                )}
                {inSeries && !series.isRunning && (
                    <Button disabled={series.proposal?.kind === "reading"} onClick={readSeries} variant="outline">
                        <Trans>Read the changes again</Trans>
                    </Button>
                )}
                <Button onClick={onClose} ref={closeButton} variant="outline">
                    <Trans>Close</Trans>
                </Button>
                {!inSeries && made && (
                    <Button
                        disabled={pullRequest.kind === "opening"}
                        onClick={() => {
                            // The next commit is a new one: the message of the last is not carried into it. The pull request's text stays.
                            onDraft({ ...draft, commit: "" });
                            startAgain();
                        }}
                        variant="outline"
                    >
                        <Trans>Commit more changes</Trans>
                    </Button>
                )}
                {inSeries && series.run === undefined && (
                    <Button
                        disabled={ready === undefined || !isSeriesReady(ready.commits)}
                        onClick={() => {
                            series.start();
                            // This button goes away with the editor: focus moves to a button that stays.
                            closeButton.current?.focus();
                        }}
                    >
                        <Trans>Commit and push in order ({ready?.commits.length ?? 0})</Trans>
                    </Button>
                )}
                {made && (
                    <Button
                        disabled={!canOpenPullRequest}
                        onClick={() => {
                            void open({ body: draft.body, title: draft.title }, last?.callId);
                            // This button is disabled while the request runs: focus moves to a button that stays.
                            closeButton.current?.focus();
                        }}
                    >
                        {pullRequest.kind === "opening" ? (
                            <CircleNotchIcon aria-hidden className="size-4 animate-spin" />
                        ) : (
                            <GitPullRequestIcon aria-hidden className="size-4" />
                        )}
                        <Trans>Open the {requestNoun}</Trans>
                    </Button>
                )}
                {!inSeries && !made && (
                    <Button
                        disabled={!canStart}
                        onClick={() => {
                            start({ message: draft.commit, paths });
                            // This button is disabled while the request runs: focus moves to a button that stays.
                            closeButton.current?.focus();
                        }}
                    >
                        <Trans>Commit and push</Trans>
                    </Button>
                )}
            </DialogFooter>
        </>
    );
};

/**
 * The direct way to "Commit and open a pull request" for a chat on a computer: the person reads (or asks the agent for) the text, then the
 * computer commits this chat's files and pushes the branch, and the backend opens the pull request. The prompt route beside it stays.
 */
const DirectCommit: FC<{ threadId: string }> = ({ threadId }) => {
    const { t } = useLingui();
    const { requestNoun } = useRequestWords();
    // Off until the flag is on: the prompt route beside it is the way until then.
    const isEnabled = useFeatureFlagEnabled(DIRECT_COMMIT_FLAG) === true;
    const [isOpen, setIsOpen] = useState(false);
    // Here, not in the dialog: the commit made and its pull request step outlive the dialog being closed.
    const commit = useHostCommit(threadId);
    const series = useCommitSeries(threadId, commit);
    // Kept here, not in the dialog: it survives the dialog being closed to send the agent's request.
    const [draft, setDraft] = useState<CommitDraft>(EMPTY);

    if (!isEnabled) {
        return null;
    }

    return (
        <>
            <Button
                aria-label={t`Commit and open a ${requestNoun} directly`}
                className="text-muted-foreground h-7 px-2 text-xs"
                onClick={() => setIsOpen(true)}
                size="sm"
                variant="ghost"
            >
                <GitPullRequestIcon aria-hidden className="size-3.5" />
            </Button>
            <Dialog onOpenChange={setIsOpen} open={isOpen}>
                <DialogContent>
                    {isOpen && (
                        <DirectCommitDialog
                            commit={commit}
                            draft={draft}
                            onClose={() => setIsOpen(false)}
                            onDraft={setDraft}
                            series={series}
                            threadId={threadId}
                        />
                    )}
                </DialogContent>
            </Dialog>
        </>
    );
};

export default DirectCommit;
