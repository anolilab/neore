"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Button } from "@neore/ui/components/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@neore/ui/components/collapsible";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogPanel, DialogTitle } from "@neore/ui/components/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@neore/ui/components/table";
import { formatTime } from "@neore/ui/utils/locale-format";
import { ArrowLeftIcon, ArrowsClockwiseIcon, CaretDownIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { ComponentProps, FC } from "react";
import { useState } from "react";

import { agentName } from "@/features/chat/host/agent-name";
import { useOpenChatLinkProps } from "@/features/chat/split/use-open-chat-link-props";
import HostDiffViewer from "@/features/chat/thread/host-diff-viewer";
import ReviewPath from "@/features/chat/thread/review-path";
import { useCRPC } from "@/lib/lunora/crpc";
import { revealHidden } from "@/lib/reveal-hidden";

import type { ComparedFile, FileOfAgent, FileTurn, RunChanges } from "./compare-run";
import { compareRun, patchOfFile } from "./compare-run";

/** A file can have been written in dozens of turns, by three agents: this many of the latest of each are read at once, the others when they are opened. */
const OPEN_TURNS = 3;

/** The focus goes where the reading goes on when the file and the list change places. */
const takeFocus = (element: HTMLElement | null): void => {
    element?.focus();
};

const Counts: FC<Pick<FileOfAgent, "added" | "removed">> = ({ added, removed }) => (
    <span className="font-mono whitespace-nowrap" dir="ltr">
        <span className="text-green-700 dark:text-green-400">+{added}</span> <span className="text-red-700 dark:text-red-400">−{removed}</span>
    </span>
);

/** The file in the patch of one reply, as that turn left it. */
const TurnDiff: FC<{ messageId: string; path: string; threadId: string }> = ({ messageId, path, threadId }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const { data, isError, isPending, refetch } = useQuery({
        ...crpc.chat.agent_patch.getAgentPatch.queryOptions({ messageId: messageId as Id<"messages">, threadId: threadId as Id<"threads"> }, { live: false }),
        // Frozen when its turn ended.
        staleTime: Infinity,
    });

    if (isError) {
        return (
            <p className="flex flex-wrap items-center gap-2 text-sm" role="alert">
                {t`The diff could not be loaded.`}
                <Button
                    onClick={() => {
                        void refetch();
                    }}
                    size="sm"
                    variant="outline"
                >
                    {t`Try again`}
                </Button>
            </p>
        );
    }

    const patch = data?.patch === undefined ? undefined : patchOfFile(data.patch, path);

    if (patch !== undefined) {
        return <HostDiffViewer isPart patch={patch} />;
    }

    return <p className="text-muted-foreground text-sm">{isPending ? t`Loading the diff…` : t`The diff of this turn was too large to keep.`}</p>;
};

/** What the turns of one agent did to the file, in their order. */
const Turns: FC<{ path: string; threadId: string; turns: FileTurn[] }> = ({ path, threadId, turns }) => {
    const { t } = useLingui();
    const total = turns.length;

    return turns.map(({ added, hasPatch, messageId, removed }, index) => {
        const diff = hasPatch ? (
            <TurnDiff messageId={messageId} path={path} threadId={threadId} />
        ) : (
            <p className="text-muted-foreground text-sm">{t`The diff of this turn was too large to keep.`}</p>
        );

        return total === 1 ? (
            <div key={messageId}>{diff}</div>
        ) : (
            <Collapsible defaultOpen={index >= total - OPEN_TURNS} key={messageId}>
                <div className="flex flex-wrap items-center gap-2 text-xs">
                    <h5>
                        <CollapsibleTrigger render={<Button className="group -ms-2 pointer-coarse:min-h-11" size="sm" variant="ghost" />}>
                            {t`Change ${index + 1} of ${total}`}
                            <CaretDownIcon aria-hidden="true" className="size-3 group-data-[panel-open]:rotate-180" />
                        </CollapsibleTrigger>
                    </h5>
                    <Counts added={added} removed={removed} />
                </div>
                <CollapsibleContent>{diff}</CollapsibleContent>
            </Collapsible>
        );
    });
};

/** What each agent made of one file, next to each other where there is room. */
const FileCompared: FC<{ chats: RunChanges; file: ComparedFile; onBack: () => void; onLeave: () => void; threadId: string }> = ({
    chats,
    file,
    onBack,
    onLeave,
    threadId,
}) => {
    const { t } = useLingui();
    const linkProps = useOpenChatLinkProps();

    return (
        <>
            <div className="mb-4 flex min-w-0 items-center gap-2">
                <Button onClick={onBack} ref={takeFocus} size="sm" variant="ghost">
                    <ArrowLeftIcon aria-hidden="true" className="size-4 rtl:rotate-180" />
                    {t`All files`}
                </Button>
                <h3 className="min-w-0 text-sm font-medium">
                    <ReviewPath path={file.path} />
                </h3>
            </div>
            <div className="grid gap-4 lg:auto-cols-fr lg:grid-flow-col">
                {chats.map(({ agentLabel, modelName, threadId: id }, index) => {
                    const agent = file.agents[index];
                    const name = agentName(agentLabel, modelName);

                    return (
                        <section aria-label={name} className="min-w-0 space-y-2" key={id}>
                            <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
                                <h4 className="min-w-0 font-medium break-words">
                                    <Link
                                        className="underline-offset-4 hover:underline"
                                        params={{ threadId: id }}
                                        to="/chat/$threadId"
                                        {...linkProps(id, threadId)}
                                        onClickCapture={onLeave}
                                    >
                                        {name}
                                    </Link>
                                </h4>
                                {agent !== undefined && <Counts added={agent.added} removed={agent.removed} />}
                            </div>
                            {agent === undefined ? (
                                <p className="text-muted-foreground text-sm">{t`No change of this file was recorded.`}</p>
                            ) : (
                                <Turns path={file.path} threadId={id} turns={agent.turns} />
                            )}
                        </section>
                    );
                })}
            </div>
        </>
    );
};

const FileTable: FC<{ chats: RunChanges; files: ComparedFile[]; onOpen: (path: string) => void; returnedFrom: string | undefined }> = ({
    chats,
    files,
    onOpen,
    returnedFrom,
}) => {
    const { t } = useLingui();

    return (
        <Table>
            <TableHeader>
                <TableRow>
                    <TableHead scope="col">{t`File`}</TableHead>
                    {chats.map(({ agentLabel, modelName, threadId }) => (
                        <TableHead className="text-end whitespace-normal" key={threadId} scope="col">
                            {agentName(agentLabel, modelName)}
                        </TableHead>
                    ))}
                </TableRow>
            </TableHeader>
            <TableBody>
                {files.map(({ agents, path }) => (
                    <TableRow key={path}>
                        <th className="max-w-0 min-w-40 p-1 text-start font-normal" scope="row">
                            <Button
                                aria-label={revealHidden(path).text}
                                className="h-auto max-w-full min-w-0 justify-start px-1 py-1 pointer-coarse:min-h-11"
                                onClick={() => onOpen(path)}
                                ref={path === returnedFrom ? takeFocus : undefined}
                                size="sm"
                                variant="ghost"
                            >
                                <ReviewPath path={path} />
                            </Button>
                        </th>
                        {agents.map((agent, index) => (
                            <TableCell className="w-px text-end" key={chats[index]?.threadId}>
                                {agent === undefined ? (
                                    <>
                                        <span aria-hidden="true">–</span>
                                        <span className="sr-only">{t`No change recorded`}</span>
                                    </>
                                ) : (
                                    <Counts added={agent.added} removed={agent.removed} />
                                )}
                            </TableCell>
                        ))}
                    </TableRow>
                ))}
            </TableBody>
        </Table>
    );
};

/** The table, and what is not in it. */
const FileList: FC<ComponentProps<typeof FileTable>> = (props) => {
    const { t } = useLingui();
    const { chats, files } = props;

    return (
        <>
            {files.length === 0 ? <p className="text-sm">{t`None of them recorded a change yet.`}</p> : <FileTable {...props} />}
            <ul className="text-muted-foreground space-y-1 text-xs">
                <li>{t`Listed is what each agent wrote with its own editing tools, turn by turn. Files it changed through a shell command are not listed.`}</li>
                {chats.map(({ agentLabel, hasOlder, isLocked, modelName, threadId }) => {
                    const name = agentName(agentLabel, modelName);

                    if (isLocked) {
                        return <li key={threadId}>{t`${name}: this chat is locked, so its changes are not shown.`}</li>;
                    }

                    return hasOlder ? <li key={threadId}>{t`${name}: only the changes of its latest turns are shown.`}</li> : null;
                })}
            </ul>
        </>
    );
};

const Compared: FC<{ isWorking: boolean; onLeave: () => void; threadId: string }> = ({ isWorking, onLeave, threadId }) => {
    const { i18n, t } = useLingui();
    const crpc = useCRPC();
    const {
        data: chats,
        dataUpdatedAt,
        isError,
        isFetching,
        refetch,
    } = useQuery({
        // Not live: it reads whole patches, and each reply of an agent at work would have it read them all again.
        ...crpc.acp.run_changes.getRunChanges.queryOptions({ threadId }, { live: false }),
        refetchOnMount: "always",
        refetchOnReconnect: false,
        refetchOnWindowFocus: false,
    });
    const [path, setPath] = useState<string>();
    const [returnedFrom, setReturnedFrom] = useState<string>();
    const files = compareRun(chats ?? []);
    const file = files.find((candidate) => candidate.path === path);
    let stands = t`Loading the changes…`;

    if (!isFetching && isError) {
        stands = t`The changes could not be loaded. Try again in a moment.`;
    } else if (!isFetching && chats !== undefined) {
        const time = formatTime(dataUpdatedAt, i18n.locale);

        stands = isWorking ? t`Read at ${time}. An agent still works, so there may be more by now.` : t`Read at ${time}.`;
    }

    return (
        <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-muted-foreground text-xs" role="status">
                    {stands}
                </p>
                <Button
                    disabled={isFetching}
                    focusableWhenDisabled
                    onClick={() => {
                        void refetch();
                    }}
                    size="sm"
                    variant="outline"
                >
                    <ArrowsClockwiseIcon aria-hidden="true" className="size-4" />
                    {t`Refresh`}
                </Button>
            </div>
            {chats !== undefined && file !== undefined && (
                <FileCompared
                    chats={chats}
                    file={file}
                    onBack={() => {
                        setPath(undefined);
                        setReturnedFrom(file.path);
                    }}
                    onLeave={onLeave}
                    threadId={threadId}
                />
            )}
            {chats !== undefined && file === undefined && <FileList chats={chats} files={files} onOpen={setPath} returnedFrom={returnedFrom} />}
        </div>
    );
};

/**
 * The files the agents of one message changed, side by side: a table of files by agent, and for one file the diffs next to each other. Read only, and
 * as it was when it was read: `isWorking` says that an agent may have gone on since.
 */
export const CompareChanges: FC<{ isWorking: boolean; threadId: string }> = ({ isWorking, threadId }) => {
    const { t } = useLingui();
    const [isOpen, setIsOpen] = useState(false);

    return (
        <>
            <Button onClick={() => setIsOpen(true)} size="sm" variant="outline">
                {t`Compare changes`}
            </Button>
            <Dialog onOpenChange={setIsOpen} open={isOpen}>
                <DialogContent className="max-w-[min(96rem,calc(100vw-2rem))]">
                    <DialogHeader>
                        <DialogTitle>{t`Changes of the agents of this message`}</DialogTitle>
                        <DialogDescription>{t`Open a file to see what each of them made of it.`}</DialogDescription>
                    </DialogHeader>
                    <DialogPanel>
                        <Compared isWorking={isWorking} onLeave={() => setIsOpen(false)} threadId={threadId} />
                    </DialogPanel>
                </DialogContent>
            </Dialog>
        </>
    );
};
