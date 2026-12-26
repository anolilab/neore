"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { DELETED_USER_MARKER } from "@neore/backend/gdpr/constants";
import { useUnlockProof } from "@neore/client-runtime";
import { skipToken, useQuery } from "@tanstack/react-query";
import type { FC } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import { useChatThread } from "@/features/chat/core/context/chat-context";
import type { ChatPeople } from "@/features/chat/core/utils/message-author";
import { isOwnersPrompt, isViewersOwnMessage, otherPersonOf } from "@/features/chat/core/utils/message-author";
import type { UIMessage } from "@/lib/agent";
import { useCRPC } from "@/lib/lunora/crpc";

/** Who is looking and whose chat it is, as the rows' `userId`s are read against them (`otherPersonOf`, `isOwnersPrompt`). */
const useChatPeople = (): ChatPeople => {
    const viewerId = useAuthSession().data?.user?.id;
    const ownerId = useChatThread().thread?.userId;

    return { ownerId, viewerId };
};

/** `userId` when it names a third person in this chat (neither its owner nor the viewer), else `undefined`. */
export const useOtherPerson = (userId: string | undefined): string | undefined => otherPersonOf(userId, useChatPeople());

/**
 * The display name of a person the chat is shared with, from the same people list the share dialog and the composer read
 * (`getThreadAccess`: the identical query key, so it costs no read of its own). Name only: its e-mail field is never touched here.
 * A person the list does not name (an organization reader gets no list) is `undefined`.
 */
const useThreadAccess = () => {
    const crpc = useCRPC();
    const { threadId } = useChatThread();
    // A passcode-locked chat answers only with its proof, as the composer's own read of the list sends it.
    const unlockProof = useUnlockProof(threadId);

    return useQuery(crpc.chat.sharing.getThreadAccess.queryOptions(threadId ? { threadId: threadId as never, unlockProof } : skipToken)).data;
};

const shownName = (name: string | undefined): string | undefined => (name !== undefined && name.trim() !== "" ? name : undefined);

const useSharedPersonName = (userId: string): string | undefined => shownName(useThreadAccess()?.users.find((user) => user.userId === userId)?.name);

/** The chat owner's display name, as someone the chat is shared with reads it; `undefined` for the owner and without one. */
export const useChatOwnerName = (): string | undefined => shownName(useThreadAccess()?.ownerName);

/** The word for a third person: "Deleted user" once their account is gone (their messages stay, under one marker for everybody), else a neutral one. */
const useUnnamedPerson = (): ((userId: string) => string) => {
    const { t } = useLingui();

    return (userId) => (userId === DELETED_USER_MARKER ? t`Deleted user` : t`Someone`);
};

/** Who wrote a user row, in one word for a quote: the viewer, a person the chat is shared with by name, or neither by name. */
export const useUserMessageAuthor = (): ((message: Pick<UIMessage, "status" | "userId">) => string) => {
    const { t } = useLingui();
    const people = useChatPeople();
    const access = useThreadAccess();
    const unnamed = useUnnamedPerson();

    return (message) => {
        const author = otherPersonOf(message.userId, people);

        if (author !== undefined) {
            return shownName(access?.users.find((user) => user.userId === author)?.name) ?? unnamed(author);
        }

        // The owner's own prompt, read by somebody the chat is shared with.
        if (message.userId !== undefined && message.userId === people.ownerId && people.viewerId !== people.ownerId) {
            return shownName(access?.ownerName) ?? unnamed(message.userId);
        }

        return t`You`;
    };
};

/** The person's name, cut to one line inside a sentence; `dir="auto"` keeps a name in another script from reordering the words around it. */
export const PersonName: FC<{ userId: string }> = ({ userId }) => {
    const name = useSharedPersonName(userId);
    const unnamed = useUnnamedPerson();

    return (
        <bdi className="text-foreground inline-block max-w-[18ch] truncate align-bottom font-medium" dir="auto" title={name}>
            {name ?? unnamed(userId)}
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
    const people = useChatPeople();

    // A saved row naming nobody is the owner's own prompt when the owner reads it (`isOwnersPrompt`).
    if (isViewersOwnMessage(message, people.viewerId) || isOwnersPrompt(message, people)) {
        return (
            <span className="sr-only">
                <Trans>Your message:</Trans>{" "}
            </span>
        );
    }

    // The owner's prompt read by a teammate, a row naming nobody, and any row while the viewer is unknown: no label rather than a false one.
    const author = otherPersonOf(message.userId, people);

    if (author === undefined) {
        return null;
    }

    return (
        <p className="text-muted-foreground col-start-2 row-start-1 min-w-0 justify-self-end text-xs">
            <Trans>
                Sent by <PersonName userId={author} />
            </Trans>
        </p>
    );
};

/** Above a reply a third person ran: whose account it ran on. Nothing for the owner's own replies, the viewer's, or a row naming nobody. */
export const MessageRunByLine: FC<{ message: UIMessage }> = ({ message }) => {
    const runBy = useOtherPerson(message.userId);

    if (runBy === undefined) {
        return null;
    }

    return (
        <p className="text-muted-foreground mb-1 min-w-0 text-xs">
            <RunByText userId={runBy} />
        </p>
    );
};
