/**
 * Whether the viewer sent a user message, as the server decides it (`vault/site-login-turn.ts#pathRowRefusal`): a
 * collaborator's turn in a shared chat runs, and saves its prompt, as the collaborator, so a saved row names its sender in
 * `userId`. A saved row naming nobody, or anyone while the viewer is not known yet, is not provably the viewer's; only the
 * composer's own unsaved send (`pending`, no `userId` yet) is theirs without a name.
 */
export const isViewersOwnMessage = (message: { status?: string; userId?: string }, viewerId: string | undefined): boolean => {
    if (message.userId === undefined) {
        return message.status === "pending";
    }

    return message.userId === viewerId;
};

/** The two people a chat's rows are read against: who is looking, and whose chat it is. Either is unknown until its read lands. */
export interface ChatPeople {
    ownerId: string | undefined;
    viewerId: string | undefined;
}

/**
 * Whether a saved user row naming nobody (an older row) is the owner's own prompt because the owner is the one reading it. An
 * organization reader's copy names nobody on every row, and there the viewer is not the owner, so it proves nothing. A row that
 * names someone is decided by `isViewersOwnMessage`.
 */
export const isOwnersPrompt = (message: { userId?: string }, { ownerId, viewerId }: ChatPeople): boolean =>
    message.userId === undefined && viewerId !== undefined && viewerId === ownerId;

/**
 * `userId` when it names a third person in this chat: neither its owner nor the viewer. A shared chat saves a collaborator's prompt,
 * and the reply it starts, under that collaborator, so a row's `userId` says who wrote or ran it. Nothing is claimed while the owner
 * or the viewer is not known yet, and a public viewer's redacted copy names no owner.
 */
export const otherPersonOf = (userId: string | undefined, { ownerId, viewerId }: ChatPeople): string | undefined => {
    if (ownerId === undefined || viewerId === undefined || userId === ownerId || userId === viewerId) {
        return undefined;
    }

    return userId;
};
