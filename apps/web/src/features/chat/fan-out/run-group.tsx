"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import type { RunStopOutcome } from "@neore/client-runtime";
import { canStopRunChat, mayBeKept, stopRun } from "@neore/client-runtime";
import { Button } from "@neore/ui/components/button";
import { Popover, PopoverContent, PopoverDescription, PopoverHeader, PopoverTitle, PopoverTrigger } from "@neore/ui/components/popover";
import { UsersThreeIcon } from "@phosphor-icons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import type { FC } from "react";
import { useState } from "react";

import { agentName } from "@/features/chat/host/agent-name";
import { holdHostQueue, stopHostChat } from "@/features/chat/host/stop-host-chat";
import { isDesktopNow } from "@/features/chat/split/desktop-layout";
import { useOpenChatLinkProps } from "@/features/chat/split/use-open-chat-link-props";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";
import { useCRPC } from "@/lib/lunora/crpc";
import { showInfo, showSuccess, showWarning } from "@/lib/toast";

import { CompareChanges } from "./compare-changes";
import { KeepOne } from "./keep-one";
import { openSideBySide } from "./open-side-by-side";
import { useRetireWords } from "./use-retire-words";

const LONG_TOAST_MS = 10_000;

/**
 * The other chats of the message this chat was started with, wherever they are filed: where each stands, a way to it, all of them side by side, and one Stop for
 * those that do something. Nothing for a chat whose others are gone.
 */
const RunGroup: FC<{ threadId: string }> = ({ threadId }) => {
    const { i18n, t } = useLingui();
    const crpc = useCRPC();
    const navigate = useNavigate();
    const linkProps = useOpenChatLinkProps();
    const retireWords = useRetireWords();
    const [isStopping, setIsStopping] = useState(false);
    const { data: chats = [], refetch } = useQuery(crpc.acp.fan_out.getRun.queryOptions({ threadId }));
    // Never held for a reconnect: a stop that arrives later could end a turn begun long after the press.
    const { mutateAsync: stop } = useMutation(crpc.acp.remote.cancelHostTurn.mutationOptions({ networkMode: "always", retry: 0 }, { onlineOnly: true }));
    const { mutateAsync: stopContinue } = useMutation(
        crpc.acp.usage_limit_continue.cancelContinueAtReset.mutationOptions({ networkMode: "always", retry: 0 }, { onlineOnly: true }),
    );

    if (chats.length < 2) {
        return null;
    }

    const here = chats.find((chat) => chat.threadId === threadId);
    const total = chats.length;
    const working = chats.filter(({ liveStreamId }) => liveStreamId !== undefined).length;
    const states = {
        ended: t`Ended`,
        not_started: t`Not started`,
        ready: t`Ready`,
        starting: t`Starting`,
        waiting: t`Waiting for you`,
        working: t`Working`,
    };

    const stopAll = async (): Promise<void> => {
        setIsStopping(true);

        const outcomes = await stopRun(chats, {
            hold: holdHostQueue,
            read: async () => {
                const { data: now } = await refetch({ throwOnError: true });

                return now ?? [];
            },
            stop: async ({ start, streamId, threadId: id }) =>
                await stopHostChat(stop, {
                    threadId: id as Id<"threads">,
                    ...(start !== undefined && { start }),
                    ...(streamId !== undefined && { streamId: streamId as Id<"persistentStreams"> }),
                }),
            stopContinue: async (id) => await stopContinue({ threadId: id as Id<"threads"> }),
        });

        setIsStopping(false);

        const namesOf = (wanted: RunStopOutcome): string | undefined => {
            const names = outcomes.filter(({ outcome }) => outcome === wanted).map(({ chat }) => agentName(chat.agentLabel, chat.modelName));

            return names.length === 0 ? undefined : new Intl.ListFormat(i18n.locale, { type: "conjunction" }).format(names);
        };
        const unreachable = namesOf("unreachable");
        const notReached = namesOf("not_reached");
        const wentOn = namesOf("went_on");
        const failed = namesOf("failed");
        const parts = [
            unreachable !== undefined && t`Asked to stop, but the computer is not reachable, so work may still go on there: ${unreachable}.`,
            notReached !== undefined && t`The stop did not reach the computer for ${notReached}, so work may still go on there.`,
            wentOn !== undefined && t`${wentOn} had already begun something else. Press Stop all again to stop that too.`,
            failed !== undefined && t`Could not stop ${failed}. Try again in a moment.`,
        ].filter((part) => part !== false);

        if (parts.length === 0) {
            showSuccess(t`All agents of this message were asked to stop.`);
        } else {
            showWarning(parts.join(" "), { duration: LONG_TOAST_MS });
        }
    };

    const showTogether = async (first: string, others: string[]): Promise<void> => {
        useUIStateStore.getState().setUserPreferences({ splitViewEnabled: true });

        const areShown = await openSideBySide([first, ...others]);

        await navigate({ params: { threadId: first }, search: {}, to: "/chat/$threadId" });

        if (!areShown) {
            showInfo(t`There is no room to show all of them side by side.`);
        }
    };

    const [first, ...others] = chats.filter(({ archived }) => archived !== true).map((chat) => chat.threadId);

    return (
        <Popover>
            <PopoverTrigger
                render={
                    <Button className="text-muted-foreground h-[22px] gap-1.5 rounded-full px-2 text-xs pointer-coarse:min-h-11" size="sm" variant="ghost">
                        <UsersThreeIcon aria-hidden="true" className="size-3 shrink-0" />
                        {working === 0 ? t`${total} agents` : t`${total} agents, ${working} working`}
                    </Button>
                }
            />
            <PopoverContent align="start" className="w-80">
                <PopoverHeader>
                    <PopoverTitle>{t`Agents of this message`}</PopoverTitle>
                    <PopoverDescription>{t`Each of them got the same message, in a chat of its own.`}</PopoverDescription>
                </PopoverHeader>
                <ul className="space-y-1 text-sm">
                    {chats.map(({ agentLabel, archived, continuesLater, modelName, retire, state, threadId: id }) => (
                        <li className="flex min-h-7 items-baseline justify-between gap-3 pointer-coarse:min-h-11" key={id}>
                            {id === threadId ? (
                                <span aria-current="page" className="min-w-0 font-medium break-words">
                                    {agentName(agentLabel, modelName)}
                                </span>
                            ) : (
                                <Link
                                    className="min-w-0 break-words underline-offset-4 hover:underline"
                                    params={{ threadId: id }}
                                    to="/chat/$threadId"
                                    {...linkProps(id, threadId)}
                                >
                                    {agentName(agentLabel, modelName)}
                                </Link>
                            )}
                            <span className="text-muted-foreground shrink-0 text-xs">
                                {[
                                    retire === undefined ? states[state] : retireWords.label(retire),
                                    continuesLater && t`Continues later`,
                                    archived && t`Archived`,
                                ]
                                    .filter(Boolean)
                                    .join(" · ")}
                            </span>
                        </li>
                    ))}
                </ul>
                <div className="flex flex-wrap gap-2">
                    {isDesktopNow() && first !== undefined && others.length > 0 && (
                        <Button
                            onClick={() => {
                                void showTogether(first, others);
                            }}
                            size="sm"
                            variant="outline"
                        >
                            {t`Show side by side`}
                        </Button>
                    )}
                    <CompareChanges isWorking={working > 0} threadId={threadId} />
                    <Button
                        className="aria-disabled:pointer-events-none aria-disabled:opacity-50"
                        disabled={isStopping || chats.every((chat) => !canStopRunChat(chat))}
                        focusableWhenDisabled
                        onClick={() => {
                            void stopAll();
                        }}
                        size="sm"
                        variant="outline"
                    >
                        {t`Stop all`}
                    </Button>
                    {here !== undefined && mayBeKept(here.retire) && chats.some((chat) => chat !== here && chat.archived !== true) && (
                        <KeepOne name={agentName(here.agentLabel, here.modelName)} threadId={threadId} />
                    )}
                </div>
            </PopoverContent>
        </Popover>
    );
};

export default RunGroup;
