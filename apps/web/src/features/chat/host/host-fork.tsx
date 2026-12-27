"use client";

/**
 * "Fork here" on a coding agent's chat: a new chat on the same computer and folder whose agent session continues this one
 * (`acp.remote.forkHostThread`, which asks the computer to fork the agent's own session). Offered only when the agent said it forks
 * sessions. The fork works in the same folder as this chat, so the two can change the same files, and a git worktree there is
 * shared with it: the person is told so before the fork is made, not refused. A chat that runs in a worktree of its own forks into
 * one of its own (`openHostFork`), made from where this chat's branch stands, and the notice says that instead.
 */

import { useLingui } from "@lingui/react/macro";
import type { CapabilityReportInput } from "@neore/ai/capabilities";
import { capabilityOf, isAvailable } from "@neore/ai/capabilities";
import { api } from "@neore/backend/api";
import { Button } from "@neore/ui/components/button";
import ConfirmDialog from "@neore/ui/components/confirm-dialog";
import { GitForkIcon } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { FC } from "react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { getLocalizedError } from "@/features/auth/lib/utilities";
import { isMovingError } from "@/features/chat/move/move-plan";
import { useLunoraActionOptions } from "@/lib/lunora/crpc";

/** The codes of a refusal that made nothing and holds no claim: the same click is a new fork when it is tried again. */
const DEFINITE_REFUSALS = new Set(["BAD_REQUEST", "FORBIDDEN", "NOT_FOUND"]);

/** Whether the server refused the call outright (`LunoraError`, as `code` or as a domain `data.code`). A dropped connection or a timeout is not one. */
const isDefiniteRefusal = (error: unknown): boolean => {
    if (isMovingError(error)) {
        return true;
    }

    const { code, data } = (typeof error === "object" && error !== null ? error : {}) as { code?: unknown; data?: { code?: unknown } };

    return [code, data?.code].some((candidate) => typeof candidate === "string" && DEFINITE_REFUSALS.has(candidate));
};

interface HostForkProps {
    capabilities: CapabilityReportInput | undefined;
    disabled?: boolean;
    inWorktree?: boolean;
    /** Called when the fork was made, before the new chat opens (the `/fork` command takes itself from the draft then). */
    onForked?: () => void;
    /** With `open`, the composer's `/fork` opens the same confirmation as the button. Without them the button keeps its own state. */
    onOpenChange?: (open: boolean) => void;
    open?: boolean;
    threadId: string;
}

const HostFork: FC<HostForkProps> = ({ capabilities, disabled, inWorktree = false, onForked, onOpenChange, open: openProp, threadId }) => {
    const { t } = useLingui();
    const navigate = useNavigate();
    const [ownOpen, setOwnOpen] = useState(false);
    const open = openProp ?? ownOpen;
    const setOpen = (next: boolean) => {
        setOwnOpen(next);
        onOpenChange?.(next);
    };
    // One id per click, kept while it is retried in the same dialog: a double tap forks once (`clientId`). A new dialog is a new click.
    const clientId = useRef<string | undefined>(undefined);
    // Still on this chat? A fork that finishes after the person moved on is not taken from them silently, nor do they get pulled away.
    const mounted = useRef(true);
    const openFork = (forkedThreadId: string) => {
        void navigate({ params: { threadId: forkedThreadId }, to: "/chat/$threadId" });
    };
    // The callbacks are the mutation's own, not `mutate`'s: those do not run once this component has unmounted.
    const fork = useMutation({
        // An action: it starts the session and then copies the chat's settled history into the new one.
        ...useLunoraActionOptions(api.acp.remote.forkHostThread),
        networkMode: "always",
        retry: 0,
        onError: (error) => {
            // The id stays unless the server refused the call outright (it made nothing, so the next click is a new fork): a fork whose answer
            // was lost (a dropped connection or a timeout on this long call) may have been made, and is the same fork when it is tried again.
            if (isDefiniteRefusal(error)) {
                clientId.current = undefined;
            }

            toast.error(isMovingError(error) ? t`This chat is moving to its worktree. Try again in a moment.` : getLocalizedError({ error, t }));
        },
        onSuccess: (result) => {
            // A fork still being made is a retryable conflict (`onError`), never an answer without a chat: one without is a plain failure.
            clientId.current = undefined;
            setOpen(false);

            const { threadId: forkedThreadId } = result;

            if (forkedThreadId === undefined) {
                toast.error(t`Something went wrong on our side. Please try again in a moment.`);

                return;
            }

            onForked?.();

            if (mounted.current) {
                openFork(forkedThreadId);
            } else {
                toast.success(t`The chat was forked.`, { action: { label: t`Open`, onClick: () => openFork(forkedThreadId) } });
            }
        },
    });

    useEffect(() => {
        mounted.current = true;

        return () => {
            mounted.current = false;
        };
    }, []);

    if (!isAvailable(capabilityOf(capabilities, "sessions.fork"))) {
        return null;
    }

    // A dialog opened or closed with no fork on its way is a new click: an id kept from an earlier one (an answer lost to a timeout) would
    // replay that fork, which lacks what was said since. Within one open dialog the id is kept, so the retry of a lost answer is still the same fork.
    const changeOpen = (next: boolean) => {
        if (!fork.isPending) {
            clientId.current = undefined;
        }

        setOpen(next);
    };

    const confirm = () => {
        // The agent can start again (`disabled`) while the dialog is open: a fork then would be refused, or made from a session not ready.
        if (disabled === true || fork.isPending) {
            return;
        }

        clientId.current ??= crypto.randomUUID();
        // The route's own id type is a branded string; the thread id the composer holds is that thread's.
        fork.mutate({ clientId: clientId.current, threadId: threadId as never });
    };

    const warning = inWorktree
        ? t`The fork continues from this conversation in a new chat on the same computer and folder. It gets a worktree of its own, made from where this chat's branch stands, so the two chats do not change the same files. Changes in this chat's worktree that are not committed are not in it.`
        : t`The fork continues from this conversation in a new chat on the same computer and folder. Both chats work in that folder, so they can change the same files, and a git worktree there is shared too.`;

    return (
        <div className="flex justify-end">
            <Button disabled={disabled === true || fork.isPending} onClick={() => changeOpen(true)} size="sm" type="button" variant="ghost">
                <GitForkIcon aria-hidden="true" className="size-4" />
                {t`Fork here`}
            </Button>
            <ConfirmDialog
                confirmDisabled={disabled === true}
                confirmLabel={t`Fork here`}
                description={disabled === true ? `${warning} ${t`The agent is starting. You can fork once it is up.`}` : warning}
                loading={fork.isPending}
                onConfirm={confirm}
                onOpenChange={changeOpen}
                open={open}
                title={t`Fork this chat?`}
            />
        </div>
    );
};

export default HostFork;
