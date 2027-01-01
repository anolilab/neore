"use client";

import { useLingui } from "@lingui/react/macro";
import type { ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import { Button } from "@neore/ui/components/button";
import ConfirmDialog from "@neore/ui/components/confirm-dialog";
import { skipToken, useMutation, useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { useState } from "react";

import { agentName } from "@/features/chat/host/agent-name";
import { holdHostQueue } from "@/features/chat/host/stop-host-chat";
import { useCRPC } from "@/lib/lunora/crpc";
import { showError, showSuccess, showWarning } from "@/lib/toast";

import { useIsNews } from "./use-is-news";
import { useRetireWords } from "./use-retire-words";
import { StatusMessage } from "@neore/ui/components/status-message";

type Fate = ReturnOf<typeof api.acp.keep_one.getKeepPlan>[number];

const LONG_TOAST_MS = 10_000;

const isOtherKept = (error: unknown): boolean => (error as { data?: { code?: unknown } } | null)?.data?.code === "OTHER_KEPT";

/**
 * Keeps the chat it is in: one question that says what happens to each of the others, as the backend judges it now, and then one request. Each of the others says in its
 * own chat how it went.
 */
export const KeepOne: FC<{ name: string; threadId: string }> = ({ name, threadId }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const words = useRetireWords();
    const [isOpen, setIsOpen] = useState(false);
    const plan = useQuery(crpc.acp.keep_one.getKeepPlan.queryOptions(isOpen ? { threadId } : skipToken));
    // Never held for a reconnect: what the person agreed to is what the others hold now.
    const keep = useMutation(
        crpc.acp.keep_one.keepOnly.mutationOptions(
            {
                networkMode: "always",
                onError: (error) => {
                    showError(
                        isOtherKept(error)
                            ? t`Another chat of this message is being kept right now. Wait until that is done.`
                            : t`That did not go through. Look at the other chats, then try again.`,
                    );
                },
                onSuccess: (fates) => {
                    setIsOpen(false);

                    if (fates.some(({ will }) => will === "nothing")) {
                        showWarning(t`Not every chat could be ended. Press Keep this one again to see why.`, { duration: LONG_TOAST_MS });
                    } else {
                        showSuccess(t`The others are being ended. Each chat says how it went.`);
                    }
                },
                retry: 0,
            },
            { onlineOnly: true },
        ),
    );
    const others = plan.data ?? [];
    // It is live: what stands here can change while it is read.
    const isNews = useIsNews(plan.data && JSON.stringify(others.map(({ branch, reason, threadId: id, will }) => [id, will, reason, branch])));
    let stands: string | undefined;

    if (plan.isPending) {
        stands = t`Looking at the other chats…`;
    } else if (plan.isError) {
        stands = isOtherKept(plan.error)
            ? t`Another chat of this message is being kept right now. Wait until that is done.`
            : t`The other chats could not be read. Try again in a moment.`;
    } else if (others.length === 0) {
        stands = t`There is no other chat left to end.`;
    } else if (isNews && !keep.isPending) {
        stands = t`What happens to the others has changed. Read it again.`;
    }

    const fateText = ({ branch, reason, will }: Fate): string => {
        switch (will) {
            case "archive": {
                return t`It is stopped and archived. It has no folder of its own.`;
            }
            case "leave": {
                return [t`It is stopped and archived. Its folder stays: remove it in the Neore window on that computer.`, words.why(reason)].join(" ");
            }
            case "nothing": {
                return [t`Nothing happens to it now.`, words.why(reason)].join(" ");
            }
            case "running": {
                return t`It is being ended already.`;
            }
            default: {
                return branch === undefined
                    ? t`It is stopped. What is not committed is committed to its own branch, its folder is removed, and the chat is archived.`
                    : t`It is stopped. What is not committed is committed to its branch ${branch}, its folder is removed, and the chat is archived.`;
            }
        }
    };

    return (
        <>
            <Button onClick={() => setIsOpen(true)} size="sm" variant="outline">
                {t`Keep this one`}
            </Button>
            <ConfirmDialog
                confirmDisabled={isNews || others.every(({ will }) => will === "nothing" || will === "running")}
                confirmLabel={t`Keep this one`}
                description={t`This chat goes on as it is. The other agents of this message are ended:`}
                destructive
                loading={keep.isPending}
                onConfirm={() => {
                    // As a Stop does: a message that waits in one of them would start its agent again.
                    for (const { threadId: id, will } of others) {
                        if (will !== "nothing") {
                            holdHostQueue(id);
                        }
                    }

                    // What was read here: the server does no more than that, whatever has changed since.
                    keep.mutate({
                        shown: others.map(({ threadId: id, will }) => {
                            return { threadId: id, will };
                        }),
                        threadId: threadId as Id<"threads">,
                    });
                }}
                onOpenChange={setIsOpen}
                open={isOpen}
                title={t`Keep only ${name}?`}
            >
                {/* There from the start, so what it says next is read out. */}
                <StatusMessage className={plan.isError ? "text-destructive text-sm" : "text-muted-foreground text-sm"}>{stands}</StatusMessage>
                {others.length > 0 && (
                    <>
                        <ul className="max-h-64 space-y-3 overflow-y-auto text-sm">
                            {others.map((other) => (
                                <li key={other.threadId}>
                                    <p className="font-medium">{agentName(other.agentLabel, other.modelName)}</p>
                                    <p className="text-muted-foreground break-words">{fateText(other)}</p>
                                </li>
                            ))}
                        </ul>
                        <p className="text-muted-foreground text-sm">
                            {t`The repository's own commit hooks run. Nothing is pushed and no branch is deleted. A folder that holds files git ignores, such as a .env, stays.`}
                        </p>
                    </>
                )}
            </ConfirmDialog>
        </>
    );
};
