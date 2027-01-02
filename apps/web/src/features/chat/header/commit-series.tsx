"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import type { PlannedFile, ProposedCommit } from "@neore/client-runtime";
import {
    addCommit,
    commitMessageFits,
    commitPathsOf,
    commitsFromAnswer,
    dropCommit,
    isCommittable,
    moveFile,
    outcomeOfFailedCommit,
    SERIES_COMMITS_MAX,
} from "@neore/client-runtime";
import { Button } from "@neore/ui/components/button";
import { Label } from "@neore/ui/components/label";
import { Textarea } from "@neore/ui/components/textarea";
import { CircleNotchIcon } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import type { FC } from "react";
import { useEffect, useId, useMemo, useRef } from "react";

import { useUserSettings } from "@/features/auth/hooks/use-user-settings";
import { useChatMessages } from "@/features/chat/core/context/chat-context";
import { prefillComposer, useComposerTakesPrefill } from "@/features/chat/thread/composer-prefill";
import useSmallJob, { SmallJobError } from "@/features/local-models/hooks/use-small-job";
import { GROUP_SYSTEM_PROMPT, groupPromptOf } from "@/features/local-models/lib/background-text";
import { describeLocalError } from "@/features/local-models/lib/local-errors";

import { buildSeriesPrompt, lastSeriesOf } from "./commit-draft";
import type { SeriesRun } from "./use-commit-series";
import type { HostCommitState } from "./use-host-commit";

const SELECT_CLASS = "border-input bg-background focus-visible:ring-ring h-8 shrink-0 rounded-md border px-2 text-xs outline-none focus-visible:ring-2";

/** Room for the messages and the file numbers of the most commits one answer may hold. */
const GROUP_TOKENS = 2000;

/** What the file is to the commit, in the person's words. */
const useFileState = (): ((file: PlannedFile) => string) => {
    const { t } = useLingui();

    return ({ alongside, from, fromState, state }) => {
        const others = alongside?.join(", ");
        const movedWith = others === undefined ? "" : `, ${t`together with ${others}`}`;

        switch (state) {
            case "added": {
                return t`new`;
            }
            case "deleted": {
                return t`deleted`;
            }
            case "partly_staged": {
                return t`staged in part, so no commit takes it`;
            }
            case "renamed": {
                const source = from ?? "";

                // A change at the old path goes in the same commit, so the row says so.
                return `${fromState === undefined ? t`renamed from ${source}` : t`moved or copied from ${source}, which also has changes of its own`}${movedWith}`;
            }
            default: {
                return t`changed`;
            }
        }
    };
};

interface FileRowProps {
    commits: ReadonlyArray<ProposedCommit>;
    file: PlannedFile;
    /** The commit the file is in; left out when it is in none. */
    inCommit?: number;
    onMove: (to: number | undefined) => void;
}

const FileRow: FC<FileRowProps> = ({ commits, file, inCommit, onMove }) => {
    const { t } = useLingui();
    const stateOf = useFileState();
    const { path } = file;

    return (
        <li className="flex items-center gap-2">
            <span className="min-w-0 flex-1 text-xs">
                <span className="font-mono break-all">{path}</span> <span className="text-muted-foreground">{stateOf(file)}</span>
            </span>
            {isCommittable(file) && (
                <select
                    aria-label={t`Commit of ${path}`}
                    className={SELECT_CLASS}
                    onChange={(event) => onMove(event.target.value === "" ? undefined : Number(event.target.value))}
                    value={inCommit ?? ""}
                >
                    <option value="">{t`Not committed`}</option>
                    {commits.map((commit, index) => {
                        const number = index + 1;

                        return (
                            <option key={commit.id} value={commit.id}>
                                {t`Commit ${number}`}
                            </option>
                        );
                    })}
                </select>
            )}
        </li>
    );
};

interface ProposeProps {
    commits: ProposedCommit[];
    files: PlannedFile[];
    onClose: () => void;
    onCommits: (commits: ProposedCommit[]) => void;
    threadId: string;
}

/** Asks for a grouping, from the chat's agent or the person's local model, the two ways that write a commit's text. Neither commits anything. */
const ProposeButtons: FC<ProposeProps> = ({ commits, files, onClose, onCommits, threadId }) => {
    const { i18n, t } = useLingui();
    const { messages } = useChatMessages();
    const { data: settings } = useUserSettings();
    const askModel = useSmallJob();
    const composerTakesPrompt = useComposerTakesPrefill(threadId);
    const model = settings?.backgroundModel;
    const prompt = useMemo(() => groupPromptOf(messages, files), [files, messages]);
    const agentCommits = useMemo(() => lastSeriesOf(messages, files), [files, messages]);
    const closed = useRef<AbortController | null>(null);
    /** The commits as they were when the model was asked. */
    const asked = useRef("");
    const latest = useRef(commits);
    const { data, error, isPending, mutate } = useMutation({
        mutationFn: async (ask: { model: string; prompt: string }) => {
            const answer = await askModel(ask.model, {
                maxTokens: GROUP_TOKENS,
                prompt: ask.prompt,
                signal: closed.current?.signal,
                system: GROUP_SYSTEM_PROMPT,
            });

            return commitsFromAnswer(answer, files) ?? null;
        },
        networkMode: "always",
        onSuccess: (proposed) => {
            // What the person changed while the model wrote is theirs.
            if (proposed && JSON.stringify(latest.current) === asked.current) {
                onCommits(proposed);
            }
        },
        retry: 0,
    });

    useEffect(() => {
        latest.current = commits;
    }, [commits]);

    useEffect(() => {
        const controller = new AbortController();

        closed.current = controller;

        return () => {
            controller.abort();
        };
    }, []);

    const problem = () => {
        if (error) {
            return error instanceof SmallJobError ? i18n._(describeLocalError(error.info)) : t`Could not reach the server. Try again.`;
        }

        if (model && prompt === undefined) {
            return t`There are too many files for your local model to group.`;
        }

        return data === null ? t`Your local model's answer could not be used, so the commits are as you had them.` : "";
    };

    return (
        <div className="flex flex-wrap gap-2">
            {composerTakesPrompt && (
                <Button
                    onClick={() => {
                        prefillComposer(threadId, buildSeriesPrompt(i18n, files));
                        onClose();
                    }}
                    size="sm"
                    variant="outline"
                >
                    <Trans>Ask the agent to group them</Trans>
                </Button>
            )}
            <Button disabled={agentCommits === undefined} onClick={() => agentCommits && onCommits(agentCommits)} size="sm" variant="outline">
                <Trans>Use the agent&apos;s grouping</Trans>
            </Button>
            {model && (
                <Button
                    aria-disabled={isPending}
                    disabled={prompt === undefined}
                    onClick={() => {
                        if (isPending || prompt === undefined) {
                            return;
                        }

                        asked.current = JSON.stringify(commits);
                        mutate({ model, prompt });
                    }}
                    size="sm"
                    variant="outline"
                >
                    {isPending && <CircleNotchIcon aria-hidden className="size-4 animate-spin" />}
                    {isPending ? t`Your local model is writing…` : t`Group with my local model`}
                </Button>
            )}
            <p className="text-destructive w-full text-sm empty:hidden" role="alert">
                {problem()}
            </p>
        </div>
    );
};

/** The commits as they will be made: each with its message and files, and the files that stay uncommitted. */
export const CommitSeriesEditor: FC<ProposeProps> = ({ commits, files, onClose, onCommits, threadId }) => {
    const { t } = useLingui();
    const prefix = useId();
    const byPath = new Map(files.map((file) => [file.path, file]));
    const taken = new Set(commits.flatMap((commit) => commit.files));
    const left = files.filter((file) => !taken.has(file.path));
    const move = (path: string) => (to: number | undefined) => onCommits(moveFile(commits, path, to));

    return (
        <>
            <ProposeButtons commits={commits} files={files} onClose={onClose} onCommits={onCommits} threadId={threadId} />
            <ol className="flex flex-col gap-3">
                {commits.map((commit, index) => {
                    const number = index + 1;
                    const id = `${prefix}-${commit.id}`;
                    const fits = commitMessageFits(commit.message);

                    return (
                        <li className="border-border flex flex-col gap-2 rounded-md border p-3" key={commit.id}>
                            <div className="flex items-center justify-between gap-2">
                                <Label className="text-sm font-medium" htmlFor={id}>
                                    <Trans>Message of commit {number}</Trans>
                                </Label>
                                <Button
                                    aria-label={t`Drop commit ${number}`}
                                    onClick={() => onCommits(dropCommit(commits, commit.id))}
                                    size="sm"
                                    variant="ghost"
                                >
                                    <Trans>Drop</Trans>
                                </Button>
                            </div>
                            <Textarea
                                aria-invalid={!fits}
                                id={id}
                                onChange={(event) =>
                                    onCommits(commits.map((other) => (other.id === commit.id ? { ...other, message: event.target.value } : other)))
                                }
                                required
                                rows={2}
                                value={commit.message}
                            />
                            {!fits && (
                                <p className="text-destructive text-sm" role="alert">
                                    <Trans>The commit message is over 4096 bytes or holds a character the computer refuses. Shorten it.</Trans>
                                </p>
                            )}
                            <ul className="flex flex-col gap-1">
                                {commit.files.flatMap((path) => {
                                    const file = byPath.get(path);

                                    return file ? [<FileRow commits={commits} file={file} inCommit={commit.id} key={path} onMove={move(path)} />] : [];
                                })}
                            </ul>
                        </li>
                    );
                })}
            </ol>
            {left.length > 0 && (
                <div>
                    <p className="text-sm font-medium">
                        <Trans>Not committed</Trans>
                    </p>
                    <ul className="flex flex-col gap-1">
                        {left.map((file) => (
                            <FileRow commits={commits} file={file} key={file.path} onMove={move(file.path)} />
                        ))}
                    </ul>
                </div>
            )}
            <Button
                className="self-start"
                disabled={commits.length >= SERIES_COMMITS_MAX}
                onClick={() => onCommits(addCommit(commits))}
                size="sm"
                variant="outline"
            >
                <Trans>Add a commit</Trans>
            </Button>
        </>
    );
};

/** What became of each commit of a run: made ones are named, and nothing is said to be unmade unless it certainly is. */
export const CommitSeriesRun: FC<{ isRunning: boolean; run: SeriesRun; state: HostCommitState }> = ({ isRunning, run, state }) => {
    const { t } = useLingui();

    const statusOf = (index: number): string => {
        const made = run.made[index];

        if (made) {
            const sha = made.commit.sha.slice(0, 8);

            return t`Committed as ${sha} and pushed`;
        }

        if (index > run.made.length) {
            return isRunning ? t`Waiting` : t`Not made`;
        }

        if (isRunning) {
            return t`Committing and pushing…`;
        }

        if (state.kind === "done" || state.kind === "refused") {
            return t`Not made`;
        }

        switch (outcomeOfFailedCommit(state.kind === "failed" ? state.reason : undefined)) {
            case "not_made": {
                return t`Not made`;
            }
            case "not_pushed": {
                return t`Made on the computer, not pushed`;
            }
            case "push_unknown": {
                return t`Made on the computer. It may or may not have been pushed.`;
            }
            default: {
                return t`May or may not have been made. Check the repository there.`;
            }
        }
    };

    return (
        <ol className="flex flex-col gap-2">
            {run.commits.map((commit, index) => (
                <li className="border-border rounded-md border p-3 text-sm" key={commit.id}>
                    <p className="font-medium break-words">{commit.message.split("\n", 1)[0]}</p>
                    <p className="text-muted-foreground font-mono text-xs break-all">{commitPathsOf(commit, run.files).join(", ")}</p>
                    <p>{statusOf(index)}</p>
                </li>
            ))}
        </ol>
    );
};
