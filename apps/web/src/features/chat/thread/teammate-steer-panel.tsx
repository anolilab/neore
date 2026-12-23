/**
 * The messages teammates propose for the reply the viewer is running (`chat/teammate-steering.ts`), above the composer:
 * each whole, with "Don't add" and "Add now", and the seconds left to stop one. A timed message is added only while its
 * owner is looking, so while one is shown in a visible tab this confirms it to the server, and again once its wait is over.
 */
"use client";

import { plural } from "@lingui/core/macro";
import { Trans, useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Button } from "@neore/ui/components/button";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { useEffect, useState } from "react";

import { useChatThread } from "@/features/chat/core/context/chat-context";
import { PersonName } from "@/features/chat/thread/message-author";
import { useCRPC } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

/** How often a shown message is confirmed; the server counts the viewing broken after twice this and a bit. */
const ACK_EVERY_MS = 5000;

interface HeldSteer {
    acceptedAt?: number;
    authorId: string;
    id: string;
    seenAt?: number;
    text: string;
    windowMs: number;
}

/** What the server last said of this viewing: its clock against ours, and since when each message has been seen. */
interface Viewing {
    seenAt: Record<string, number>;
    serverAhead: number;
}

const NOT_SEEN: Viewing = { seenAt: {}, serverAhead: 0 };

/**
 * Confirms the shown messages while the tab is visible: at once, every few seconds, and when a message's wait ends, since
 * only a confirmation after the wait lets it in.
 */
const useViewingAcks = (held: ReadonlyArray<HeldSteer>, streamId: string, threadId: string): Viewing => {
    const crpc = useCRPC();
    const { mutateAsync: ackHeldSteer } = useMutation(crpc.chat.teammate_steering.ackHeldSteer.mutationOptions());
    const [viewing, setViewing] = useState<Viewing>(NOT_SEEN);
    // Each message still on a timer, with its wait: what the confirmations are sent for and when the last one is due.
    const timed = held.filter((entry) => entry.acceptedAt === undefined && entry.windowMs > 0);
    const shown = timed.map((entry) => `${entry.id} ${String(entry.windowMs)}`).join("\n");

    useEffect(() => {
        if (shown === "") {
            return undefined;
        }

        const ids = shown.split("\n").map((line) => line.slice(0, line.lastIndexOf(" ")));
        let stopped = false;
        // The next wait to end among the shown messages: the confirmation that lets it in is sent right then.
        let due: ReturnType<typeof setTimeout> | undefined;

        const confirm = (): void => {
            if (document.visibilityState !== "visible") {
                return;
            }

            const apply = ({ now, open }: { now: number; open: { id: string; seenAt: number; windowMs: number }[] }): boolean => {
                if (stopped) {
                    return false;
                }

                setViewing({ seenAt: Object.fromEntries(open.map((entry) => [entry.id, entry.seenAt])), serverAhead: now - Date.now() });

                const waits = open.map((entry) => entry.seenAt + entry.windowMs - now).filter((left) => left > 0);

                clearTimeout(due);
                due = waits.length > 0 ? setTimeout(confirm, Math.min(...waits) + 100) : undefined;

                return true;
            };

            void ackHeldSteer({ ids, streamId: streamId as Id<"persistentStreams">, threadId: threadId as Id<"threads"> })
                .then(apply)
                // A confirmation that fails leaves the message waiting, which is the safe side; the next one tries again.
                .catch(() => false);
        };

        confirm();

        const interval = setInterval(confirm, ACK_EVERY_MS);

        document.addEventListener("visibilitychange", confirm);

        return () => {
            stopped = true;
            clearInterval(interval);
            clearTimeout(due);
            document.removeEventListener("visibilitychange", confirm);
        };
    }, [ackHeldSteer, shown, streamId, threadId]);

    return viewing;
};

/** Whole seconds until the message may be added, ticking while any are left; `undefined` before it was seen. */
const useSecondsLeft = (deadline: number | undefined): number | undefined => {
    const [now, setNow] = useState(() => Date.now());

    useEffect(() => {
        const tick = (): void => {
            setNow(Date.now());
        };
        // No wait to count down: nothing ticks.
        const interval = deadline === undefined ? undefined : setInterval(tick, 500);

        if (deadline !== undefined) {
            tick();
        }

        return () => {
            clearInterval(interval);
        };
    }, [deadline]);

    return deadline === undefined ? undefined : Math.max(0, Math.ceil((deadline - now) / 1000));
};

const Countdown: FC<{ entry: HeldSteer; viewing: Viewing }> = ({ entry, viewing }) => {
    const { t } = useLingui();
    const seenAt = viewing.seenAt[entry.id] ?? entry.seenAt;
    const seconds = useSecondsLeft(entry.windowMs > 0 && seenAt !== undefined ? seenAt + entry.windowMs - viewing.serverAhead : undefined);

    if (entry.acceptedAt !== undefined || seconds === 0) {
        return <span>{t`Will be added at the reply's next step.`}</span>;
    }

    if (entry.windowMs === 0) {
        return <span>{t`Waits until you add it.`}</span>;
    }

    const left = seconds ?? Math.ceil(entry.windowMs / 1000);
    // Inside `t`: a bare `plural()` compiles to the global i18n, which this app never activates.
    // eslint-disable-next-line no-restricted-syntax -- the macro compiles this to a message, not a string conversion
    const countdown = t`${plural(left, { one: "Added at the next step after # second unless you stop it.", other: "Added at the next step after # seconds unless you stop it." })}`;

    // A counter that changes every second is not read out; the message itself is announced when it arrives.
    return <span aria-hidden="true">{countdown}</span>;
};

const HeldSteers: FC<{ held: ReadonlyArray<HeldSteer>; streamId: string; threadId: string }> = ({ held, streamId, threadId }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const viewing = useViewingAcks(held, streamId, threadId);
    const { mutate: accept } = useMutation(crpc.chat.teammate_steering.acceptHeldSteer.mutationOptions());
    const { mutate: veto } = useMutation(crpc.chat.teammate_steering.vetoHeldSteer.mutationOptions());

    const target = (id: string) => {
        return { id, streamId: streamId as Id<"persistentStreams">, threadId: threadId as Id<"threads"> };
    };

    return (
        <>
            {held.map((entry) => (
                <div className="bg-muted/50 flex flex-col gap-1.5 rounded-lg border p-2 text-xs" key={entry.id}>
                    <p className="text-muted-foreground">
                        <Trans>
                            <PersonName userId={entry.authorId} /> wants to add to your reply:
                        </Trans>
                    </p>
                    {/* The whole text, as plain text: what is added is what is shown. */}
                    <p className="text-foreground break-words whitespace-pre-wrap" dir="auto">
                        {entry.text}
                    </p>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-muted-foreground">
                            <Countdown entry={entry} viewing={viewing} />
                        </span>
                        <span className="flex gap-2">
                            <Button
                                onClick={() => {
                                    veto(target(entry.id), {
                                        onError: () => {
                                            showError(t`Could not stop the message. Stop the reply to keep it out.`);
                                        },
                                    });
                                }}
                                size="sm"
                                type="button"
                                variant="outline"
                            >
                                {t`Don't add`}
                            </Button>
                            {entry.acceptedAt === undefined && (
                                <Button
                                    onClick={() => {
                                        accept(target(entry.id), {
                                            onError: () => {
                                                showError(t`Could not add the message.`);
                                            },
                                        });
                                    }}
                                    size="sm"
                                    type="button"
                                >
                                    {t`Add now`}
                                </Button>
                            )}
                        </span>
                    </div>
                </div>
            ))}
        </>
    );
};

/** Mounted with the thread composer. The region is always there, so a message that arrives is announced. */
const TeammateSteerPanel: FC = () => {
    const crpc = useCRPC();
    const { threadId } = useChatThread();
    // The same query (and key) the chat context reads, so no second subscription.
    const { data: activeStream } = useQuery(
        crpc.chat.streaming.getActiveStreamForThread.queryOptions(threadId && threadId !== "default" ? { threadId: threadId as Id<"threads"> } : skipToken),
    );

    return (
        <div aria-live="polite" className="flex flex-col gap-2">
            {activeStream?.heldSteers && threadId && <HeldSteers held={activeStream.heldSteers} streamId={activeStream.streamId} threadId={threadId} />}
        </div>
    );
};

export default TeammateSteerPanel;
