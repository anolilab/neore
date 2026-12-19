"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { useUnlockProof } from "@neore/client-runtime";
import { skipToken, useQuery } from "@tanstack/react-query";
import type { FC } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useChatThread } from "@/features/chat/core/context/chat-context";
import { isViewersOwnMessage } from "@/features/chat/core/utils/message-author";
import type { UIMessage } from "@/lib/agent";
import { useCRPC } from "@/lib/lunora/crpc";

/**
 * Whether `userId` is a third person in this chat: neither the chat's owner nor the viewer. A shared chat saves a collaborator's
 * prompt, and the reply it starts, under that collaborator (`isViewersOwnMessage`), so a row's `userId` says who wrote or ran it.
 * Nothing is claimed while the owner or the viewer is not known yet, and a public viewer's redacted copy names no owner.
 */
export const useIsOtherPerson = (userId: string | undefined): boolean => {
    const { thread } = useChatThread();
    const viewerId = useAuthSession().data?.user?.id;
    const ownerId = thread?.userId;

    return userId !== undefined && ownerId !== undefined && viewerId !== undefined && userId !== ownerId && userId !== viewerId;
};

/**
 * The display name of a person the chat is shared with, from the same people list the share dialog and the composer read
 * (`getThreadAccess`: the identical query key, so it costs no read of its own). Name only: its e-mail field is never touched here.
 * A person the list does not name (an organization reader gets no list) is `undefined`.
 */
const useSharedPersonName = (userId: string): string | undefined => {
    const crpc = useCRPC();
    const { threadId } = useChatThread();
    // A passcode-locked chat answers only with its proof, as the composer's own read of the list sends it.
    const unlockProof = useUnlockProof(threadId);
    const { data: access } = useQuery(crpc.chat.sharing.getThreadAccess.queryOptions(threadId ? { threadId: threadId as never, unlockProof } : skipToken));
    const name = access?.users.find((user) => user.userId === userId)?.name;

    return name !== undefined && name.trim() !== "" ? name : undefined;
};

/** The person's name, cut to one line inside a sentence; `dir="auto"` keeps a name in another script from reordering the words around it. */
const PersonName: FC<{ userId: string }> = ({ userId }) => {
    const { t } = useLingui();
    const name = useSharedPersonName(userId);

    return (
        <bdi className="text-foreground inline-block max-w-[18ch] truncate align-bottom font-medium" dir="auto" title={name}>
            {name ?? t`Someone`}
        </bdi>
    );
};

/** Whose account a reply runs on, as one sentence with the name inside it, so a translation can reorder the words. */
export const RunByText: FC<{ userId: string }> = ({ userId }) => (
    <Trans>
        Run by <PersonName userId={userId} />, on their account
    </Trans>
);

/**
 * What a user row starts with: the screen-reader label for the viewer's own prompt, or, for a prompt a third person wrote, who wrote it.
 * The own-prompt label would be false for theirs, and for the owner's prompt as a teammate reads it.
 */
export const UserMessageLead: FC<{ message: UIMessage }> = ({ message }) => {
    const { userId } = message;
    const isOther = useIsOtherPerson(userId);
    const viewerId = useAuthSession().data?.user?.id;
    const ownerId = useChatThread().thread?.userId;
    // A saved row naming nobody (an older row) is the owner's own prompt when the owner reads it; an organization reader's copy names
    // nobody on every row, and there it proves nothing.
    const ownersUnnamedRow = userId === undefined && viewerId !== undefined && viewerId === ownerId;

    if (isViewersOwnMessage(message, viewerId) || ownersUnnamedRow) {
        return (
            <span className="sr-only">
                <Trans>Your message:</Trans>{" "}
            </span>
        );
    }

    // The owner's prompt read by a teammate, a row naming nobody, and any row while the viewer is unknown: no label rather than a false one.
    if (!isOther || userId === undefined) {
        return null;
    }

    return (
        <p className="text-muted-foreground col-start-2 row-start-1 min-w-0 justify-self-end text-xs">
            <Trans>
                Sent by <PersonName userId={userId} />
            </Trans>
        </p>
    );
};

/** Above a reply a third person ran: whose account it ran on. Nothing for the owner's own replies, the viewer's, or a row naming nobody. */
export const MessageRunByLine: FC<{ message: UIMessage }> = ({ message }) => {
    const { userId } = message;

    if (!useIsOtherPerson(userId) || userId === undefined) {
        return null;
    }

    return (
        <p className="text-muted-foreground mb-1 min-w-0 text-xs">
            <RunByText userId={userId} />
        </p>
    );
};
