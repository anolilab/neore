"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import type { MadeCommit } from "@neore/client-runtime";
import { changedPathsOf, commitMessageFits, isSeriesReady, PULL_REQUEST_BODY_MAX, PULL_REQUEST_TITLE_MAX } from "@neore/client-runtime";
import { Button } from "@neore/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "@neore/ui/components/dialog";
import { Input } from "@neore/ui/components/input";
import { Label } from "@neore/ui/components/label";
import { Textarea } from "@neore/ui/components/textarea";
import { CheckIcon, CircleNotchIcon, GitPullRequestIcon, WarningIcon } from "@phosphor-icons/react";
import type { FC, ReactNode } from "react";
import { useId, useMemo, useRef, useState } from "react";

import { useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { useChatMessages } from "@/features/chat/core/context/chat-context";
import useHostSendErrorMessages from "@/features/chat/host/host-send-errors";
import { prefillComposer } from "@/features/chat/thread/composer-prefill";
import { useRequestWords } from "@/features/develop/lib/use-request-noun";
import LocalModelButton from "@/features/local-models/components/local-model-button";
import useLocalModelAnswer from "@/features/local-models/hooks/use-local-model-answer";
import { COMMIT_SYSTEM_PROMPT, commitDraftOf, commitPromptOf } from "@/features/local-models/lib/background-text";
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
    const { t } = useLingui();
    const { messages } = useChatMessages();
    const { data: settings } = useUserSettings();
    const model = settings?.backgroundModel;
    /** The form as it was when the model was asked. */
    const asked = useRef(draft);
    const { ask, failure, isPending, isUnusable } = useLocalModelAnswer({
        maxTokens: LOCAL_DRAFT_TOKENS,
        read: commitDraftOf,
        // What the person typed while the model wrote is theirs.
        onAnswer: (written) => {
            onDraft({
                body: draft.body === asked.current.body ? written.body : draft.body,
                commit: draft.commit === asked.current.commit ? written.commit : draft.commit,
                title: draft.title === asked.current.title ? written.title : draft.title,
            });
        },
        system: COMMIT_SYSTEM_PROMPT,
    });

    if (!model) {
        return null;
    }

    return (
        <LocalModelButton
            idleLabel={t`Write with my local model`}
            isDisabled={isDisabled}
            isPending={isPending}
            onAsk={() => {
                asked.current = draft;
                ask({ model, prompt: commitPromptOf(messages) });
            }}
            problem={
                failure ||
                (isUnusable ? t`Your local model's answer could not be used as a commit text. Try again, or pick a larger model in the settings.` : "")
            }
        />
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

/** What both ways of committing (one commit, or several) are drawn from: the chat's changes, and where the commit and its pull request stand. */
interface Facts {
    agentDraft: CommitDraft | undefined;
    busy: boolean;
    commit: ReturnType<typeof useHostCommit>;
    draft: CommitDraft;
    /** Moves the focus to the Close button: the button pressed goes away with what it did, and focus moves to one that stays. */
    focusClose: () => void;
    /** Of several commits, the last one made once no more is coming: the pull request opens from it. */
    last: { callId: string; commit: MadeCommit } | undefined;
    /** The commit the pull request opens from: the one made, or the last of several. */
    madeCommit: MadeCommit | undefined;
    olderUnloaded: boolean;
    onClose: () => void;
    onDraft: (draft: CommitDraft) => void;
    paths: string[];
    series: ReturnType<typeof useCommitSeries>;
    /** What to say about the commit as it stands, or about the reading of the changes for several. */
    status: Status | undefined;
    threadId: string;
}

/** What a way of committing puts in the dialog: the sentence under the title, the panel, and the buttons before and after Close. */
interface View {
    description: ReactNode;
    footerEnd: ReactNode;
    footerStart: ReactNode;
    panel: ReactNode;
}

const OlderNote: FC = () => (
    <p className="text-muted-foreground text-xs">
        <Trans>Older messages are not loaded, so the files their turns changed are not listed.</Trans>
    </p>
);

/** The commit message of one commit: a field of its own, with what is wrong with it. */
const CommitMessageField: FC<{ draft: CommitDraft; isDisabled: boolean; onDraft: (draft: CommitDraft) => void }> = ({ draft, isDisabled, onDraft }) => {
    const ids = { commit: useId(), commitHint: useId() };
    const commitFits = commitMessageFits(draft.commit);

    return (
        <>
            <Label className="text-sm font-medium" htmlFor={ids.commit}>
                <Trans>Commit message</Trans>
            </Label>
            <Textarea
                aria-describedby={commitFits ? undefined : ids.commitHint}
                aria-invalid={!commitFits}
                disabled={isDisabled}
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
    );
};

/** The text of the pull request, asked of the agent or a local model or typed: shown once there is a commit, or a commit to be made, to open it for. */
const PullRequestFields: FC<{ commitField?: ReactNode; facts: Facts }> = ({ commitField, facts }) => {
    const { requestNoun } = useRequestWords();
    const { agentDraft, busy, commit, draft, madeCommit, onClose, onDraft, paths, threadId } = facts;
    const { i18n } = useLingui();
    const { pullRequest } = commit;
    const ids = { body: useId(), title: useId(), titleHint: useId() };
    const made = madeCommit !== undefined;
    const isOpeningOrOpened = pullRequest.kind === "opening" || pullRequest.kind === "opened";
    // The commit is made and the title is blank: the pull request cannot be opened until it is filled.
    const titleBlocks = madeCommit?.canOpenPullRequest === true && draft.title.trim() === "" && pullRequest.kind !== "opened";
    // Once the commit runs its message is shown as it was sent: only the pull request's fields are filled.
    const fill = (text: CommitDraft) => onDraft(made || busy ? { ...text, commit: draft.commit } : text);

    return (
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
                    disabled={agentDraft === undefined || busy || isOpeningOrOpened}
                    onClick={() => agentDraft && fill(agentDraft)}
                    size="sm"
                    variant="outline"
                >
                    <Trans>Use the agent&apos;s text</Trans>
                </Button>
                <LocalDraftButton draft={draft} isDisabled={paths.length === 0 || busy || isOpeningOrOpened} onDraft={fill} />
            </div>
            {commitField}
            <Label className="text-sm font-medium" htmlFor={ids.title}>
                <Trans>Title of the {requestNoun}</Trans>
            </Label>
            <Input
                aria-describedby={titleBlocks ? ids.titleHint : undefined}
                aria-invalid={titleBlocks}
                disabled={isOpeningOrOpened}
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
                disabled={isOpeningOrOpened}
                id={ids.body}
                maxLength={PULL_REQUEST_BODY_MAX}
                onChange={(event) => onDraft({ ...draft, body: event.target.value })}
                rows={5}
                value={draft.body}
            />
        </>
    );
};

/** How the commit stands and what became of its pull request, read out politely. */
const StatusLines: FC<{ facts: Facts; status: Status | undefined }> = ({ facts, status }) => {
    const { t } = useLingui();
    const { requestNoun, requestNouns } = useRequestWords();
    const { commit, madeCommit } = facts;
    const { pullRequest, state, stopFailed } = commit;
    const pullRequestError = usePullRequestError(pullRequest);
    const signInText = useSignInText();

    return (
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
    );
};

/** Stops the commit under way, and of several also the ones that have not started. */
const StopButton: FC<{ facts: Facts }> = ({ facts }) => {
    const { commit, focusClose, series } = facts;

    if (!series.isRunning && commit.state.kind !== "running") {
        return null;
    }

    return (
        <Button
            onClick={() => {
                // Of several commits, Stop also keeps the later ones from starting.
                if (series.isRunning) {
                    series.halt();
                } else {
                    commit.cancel();
                }

                // The Stop button goes away when the call ends: focus moves to a button that stays.
                focusClose();
            }}
            variant="outline"
        >
            <Trans>Stop</Trans>
        </Button>
    );
};

/** Opens the pull request from the commit that was made, once it has a title. */
const OpenRequestButton: FC<{ facts: Facts }> = ({ facts }) => {
    const { requestNoun } = useRequestWords();
    const { commit, draft, focusClose, last, madeCommit } = facts;
    const { open, pullRequest } = commit;

    if (madeCommit === undefined) {
        return null;
    }

    const canOpen = madeCommit.canOpenPullRequest && draft.title.trim() !== "" && pullRequest.kind !== "opening" && pullRequest.kind !== "opened";

    return (
        <Button
            disabled={!canOpen}
            onClick={() => {
                void open({ body: draft.body, title: draft.title }, last?.callId);
                // This button is disabled while the request runs: focus moves to a button that stays.
                focusClose();
            }}
        >
            {pullRequest.kind === "opening" ? (
                <CircleNotchIcon aria-hidden className="size-4 animate-spin" />
            ) : (
                <GitPullRequestIcon aria-hidden className="size-4" />
            )}
            <Trans>Open the {requestNoun}</Trans>
        </Button>
    );
};

/** One commit: the files, the message, and the pull request's text, all read before anything is done. */
const singleView = (facts: Facts): View => {
    const { busy, commit, draft, focusClose, madeCommit, olderUnloaded, onDraft, paths, series } = facts;
    const { pullRequest, reset, start, state } = commit;
    const made = madeCommit !== undefined;
    const canStart = !busy && !made && paths.length > 0 && draft.commit.trim() !== "" && commitMessageFits(draft.commit);
    // These buttons go away when the state is reset: focus moves to a button that stays.
    const startAgain = () => {
        reset();
        focusClose();
    };

    return {
        description: (
            <Trans>
                The files below are committed on the computer this chat runs on and the branch is pushed. Nothing else is staged. Read the text first.
            </Trans>
        ),
        footerEnd: (
            <>
                {made && (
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
                <OpenRequestButton facts={facts} />
                {!made && (
                    <Button
                        disabled={!canStart}
                        onClick={() => {
                            start({ message: draft.commit, paths });
                            // This button is disabled while the request runs: focus moves to a button that stays.
                            focusClose();
                        }}
                    >
                        <Trans>Commit and push</Trans>
                    </Button>
                )}
            </>
        ),
        footerStart: (
            <>
                <StopButton facts={facts} />
                {RETRYABLE.has(state.kind) && (
                    <Button onClick={startAgain} variant="outline">
                        <Trans>Try again</Trans>
                    </Button>
                )}
            </>
        ),
        panel: (
            <>
                <p className="text-sm font-medium">
                    {paths.length === 0 ? <Trans>No file was changed in this chat.</Trans> : <Trans>Files changed in this chat: {paths.length}</Trans>}
                </p>
                {olderUnloaded && <OlderNote />}
                {paths.length > 0 && (
                    <ul className="text-muted-foreground font-mono text-xs">
                        {paths.map((path) => (
                            <li key={path}>{path}</li>
                        ))}
                    </ul>
                )}
                {paths.length > 1 && !made && (
                    <Button
                        className="self-start px-0"
                        disabled={busy}
                        onClick={() => {
                            // The button pressed goes away with what it read: focus moves to a button that stays.
                            series.read(paths, draft.commit);
                            focusClose();
                        }}
                        size="sm"
                        variant="link"
                    >
                        <Trans>Split into several commits</Trans>
                    </Button>
                )}
                <PullRequestFields commitField={<CommitMessageField draft={draft} isDisabled={busy || made} onDraft={onDraft} />} facts={facts} />
            </>
        ),
    };
};

/** Several commits: the person edits them, they are made one after the other, and the pull request opens from the last. */
const seriesView = (facts: Facts): View => {
    const { draft, focusClose, madeCommit, olderUnloaded, onClose, onDraft, series, threadId } = facts;
    const proposal = series.run === undefined ? series.proposal : undefined;
    const ready = proposal?.kind === "ready" ? proposal : undefined;

    return {
        description: (
            <Trans>
                The commits below are made in this order on the computer this chat runs on, and the branch is pushed after each. A file in no commit stays
                uncommitted. Keep this chat open until the last one is made.
            </Trans>
        ),
        footerEnd: (
            <>
                {series.run === undefined && (
                    <Button
                        disabled={ready === undefined || !isSeriesReady(ready.commits)}
                        onClick={() => {
                            series.start();
                            // This button goes away with the editor: focus moves to a button that stays.
                            focusClose();
                        }}
                    >
                        <Trans>Commit and push in order ({ready?.commits.length ?? 0})</Trans>
                    </Button>
                )}
                <OpenRequestButton facts={facts} />
            </>
        ),
        footerStart: (
            <>
                <StopButton facts={facts} />
                {!series.isRunning && (
                    <Button
                        disabled={series.proposal?.kind === "reading"}
                        onClick={() => {
                            // The button pressed goes away with what it read: focus moves to a button that stays.
                            series.read(facts.paths, draft.commit);
                            focusClose();
                        }}
                        variant="outline"
                    >
                        <Trans>Read the changes again</Trans>
                    </Button>
                )}
            </>
        ),
        panel: (
            <>
                {olderUnloaded && <OlderNote />}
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
                {series.run && <CommitSeriesRun isRunning={series.isRunning} run={series.run} state={facts.commit.state} />}
                {!series.isRunning && (
                    <Button
                        className="self-start px-0"
                        onClick={() => {
                            // After commits were made, the single message that stood before them is not one for what is left.
                            if (series.run?.made.length) {
                                onDraft({ ...draft, commit: "" });
                            }

                            series.leave();
                            focusClose();
                        }}
                        size="sm"
                        variant="link"
                    >
                        <Trans>Back to one commit</Trans>
                    </Button>
                )}
                {/* With several commits the pull request's text is asked for once there is a branch to open it for. */}
                {madeCommit !== undefined && <PullRequestFields facts={facts} />}
            </>
        ),
    };
};

/** The dialog's body: read only while it is open, since it reads the chat's messages. One commit or several is decided here, once. */
const DirectCommitDialog: FC<DirectCommitDialogProps> = ({ commit, draft, onClose, onDraft, series, threadId }) => {
    const { requestNoun } = useRequestWords();
    const { messages, messagesStatus } = useChatMessages();
    const { state } = commit;
    // The older messages load as the chat is scrolled: the files their turns changed are not listed until they are.
    const olderUnloaded = messagesStatus === "CanLoadMore" || messagesStatus === "LoadingMore";
    const paths = useMemo(() => changedPathsOf(messages), [messages]);
    const agentDraft = useMemo(() => lastDraftOf(messages), [messages]);
    // The node itself, not a ref: a function that reads it when called is no read during render.
    const [closeButton, setCloseButton] = useState<HTMLButtonElement | null>(null);
    const isSeries = series.isOn;
    const singleStatus = useStatusOf(state);
    const seriesStatus = useSeriesStatusOf(series);
    // Of several commits the pull request opens from the last one made and pushed, once no more is coming.
    const last = series.isRunning ? undefined : series.lastMade;
    const single = state.kind === "done" ? state.commit : undefined;
    const facts: Facts = {
        agentDraft,
        busy: state.kind === "sending" || state.kind === "running" || series.isRunning,
        commit,
        draft,
        focusClose: () => closeButton?.focus(),
        last,
        madeCommit: isSeries ? last?.commit : single,
        olderUnloaded,
        onClose,
        onDraft,
        paths,
        series,
        status: isSeries ? seriesStatus : singleStatus,
        threadId,
    };
    const view = isSeries ? seriesView(facts) : singleView(facts);

    return (
        <>
            <DialogHeader>
                <DialogTitle>
                    <Trans>Commit and open a {requestNoun}</Trans>
                </DialogTitle>
                <DialogDescription>{view.description}</DialogDescription>
            </DialogHeader>
            <DialogPanel className="flex flex-col gap-3">
                {view.panel}
                <StatusLines facts={facts} status={facts.status} />
            </DialogPanel>
            {/* The Close button stays put between the two ways, so focus kept on it survives a switch. */}
            <DialogFooter>
                {view.footerStart}
                <Button onClick={onClose} ref={setCloseButton} variant="outline">
                    <Trans>Close</Trans>
                </Button>
                {view.footerEnd}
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
