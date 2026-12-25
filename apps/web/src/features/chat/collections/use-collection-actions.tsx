import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import type { SnoozeEnd } from "@neore/client-runtime";
import { isSnoozedWithoutEnd, nextSnoozeChoiceAt, UNTIL_PULL_REQUEST_CHANGE } from "@neore/client-runtime";
import { useMutation } from "@tanstack/react-query";
import { useCallback } from "react";

import type { ThreadTagColor } from "@/features/chat/tags/thread-tag-logic";
import { useRefreshThreadList } from "@/features/chat/tags/use-thread-tags";
import { useRequestWords } from "@/features/develop/lib/use-request-noun";
import { useCRPC } from "@/lib/lunora/crpc";
import { showError, showInfo, showSuccess, showWarning } from "@/lib/toast";

/** How long "Restore all" stays on the screen after an "Archive all". */
export const RESTORE_ALL_WINDOW_MS = 10_000;

/** A chat the backend left as it was, and the code that says why. */
interface Left {
    code: string;
    threadId: string;
}

type ThreadIds = Id<"threads">[];

/**
 * The writes a person makes on their collections, each with the words that tell how it went. Every one is a single backend call,
 * charged once, however many chats it names.
 */
export const useCollectionActions = () => {
    const { t } = useLingui();
    const { requestNoun, requestNouns } = useRequestWords();
    const crpc = useCRPC();
    const refreshList = useRefreshThreadList();
    const mutations = crpc.chat.collections.functions;
    const { mutateAsync: createMutation } = useMutation(mutations.createThreadCollection.mutationOptions({ onSettled: refreshList }));
    const { mutateAsync: updateMutation } = useMutation(mutations.updateThreadCollection.mutationOptions({ onSettled: refreshList }));
    const { mutateAsync: deleteMutation } = useMutation(mutations.deleteThreadCollection.mutationOptions({ onSettled: refreshList }));
    const { mutateAsync: setThreadsMutation } = useMutation(mutations.setThreadsCollection.mutationOptions({ onSettled: refreshList }));
    const { mutateAsync: snoozeMutation } = useMutation(mutations.snoozeCollectionThreads.mutationOptions({ onSettled: refreshList }));
    const { mutateAsync: unsnoozeMutation } = useMutation(mutations.unsnoozeCollectionThreads.mutationOptions({ onSettled: refreshList }));
    const { mutateAsync: archiveMutation } = useMutation(mutations.archiveCollectionThreads.mutationOptions({ onSettled: refreshList }));
    const { mutateAsync: restoreMutation } = useMutation(mutations.restoreCollectionThreads.mutationOptions({ onSettled: refreshList }));

    const refusalWords = useCallback(
        (code: string): string => {
            switch (code) {
                case "cap": {
                    return t`A collection holds at most 25 chats.`;
                }
                case "not_root": {
                    return t`Only a chat of its own can be filed, not a branch or a side chat.`;
                }
                case "stateless": {
                    return t`A chat in stateless mode cannot be filed.`;
                }
                case "temporary": {
                    return t`A temporary chat cannot be filed.`;
                }
                default: {
                    return t`That chat is no longer available.`;
                }
            }
        },
        [t],
    );

    const skipWords = useCallback(
        (code: string): string => {
            switch (code) {
                case "already_archived": {
                    return t`already archived`;
                }
                case "guest_link": {
                    return t`shared by guest link`;
                }
                case "locked": {
                    return t`locked`;
                }
                case "running": {
                    return t`still running`;
                }
                case "waiting": {
                    return t`waiting for you`;
                }
                default: {
                    return t`no longer available`;
                }
            }
        },
        [t],
    );

    /** Files chats in a collection, or takes them out with `null`. Throws when the call fails; says why when a chat is refused. */
    const fileThreads = useCallback(
        async (threadIds: string[], collectionId: string | null) => {
            const result = await setThreadsMutation({ collectionId: collectionId as Id<"threadCollections"> | null, threadIds: threadIds as ThreadIds });
            const [first] = result.refused as Left[];

            if (first === undefined) {
                return result;
            }

            if (result.applied.length === 0) {
                showError(refusalWords(first.code));
            } else {
                const applied = result.applied.length;
                const refused = result.refused.length;
                const reason = refusalWords(first.code);

                showWarning(t`${applied} filed, ${refused} not: ${reason}`);
            }

            return result;
        },
        [refusalWords, setThreadsMutation, t],
    );

    const createCollection = useCallback(
        async (name: string, color: ThreadTagColor, icon?: string): Promise<string> => {
            const created = await createMutation({ color, ...(icon !== undefined && { icon }), name });

            return created.collectionId;
        },
        [createMutation],
    );

    const updateCollection = useCallback(
        async (
            collectionId: string,
            changes: { color?: ThreadTagColor; icon?: string | null; name?: string; pinned?: boolean; tinted?: boolean },
        ): Promise<void> => {
            await updateMutation({ collectionId: collectionId as Id<"threadCollections">, ...changes });
        },
        [updateMutation],
    );

    const deleteCollection = useCallback(
        async (collectionId: string): Promise<void> => {
            await deleteMutation({ collectionId: collectionId as Id<"threadCollections"> });
            showSuccess(t`Collection deleted. Its chats stay.`);
        },
        [deleteMutation, t],
    );

    const snoozeAll = useCallback(
        async (collectionId: string, until: SnoozeEnd): Promise<void> => {
            try {
                const result = await snoozeMutation({ chosenAt: nextSnoozeChoiceAt(Date.now()), collectionId: collectionId as Id<"threadCollections">, until });

                if (until === UNTIL_PULL_REQUEST_CHANGE) {
                    const left = result.withoutPullRequest;
                    // Inside `t`: a bare `plural()` compiles to the global i18n, which this app never activates.
                    /* eslint-disable no-restricted-syntax -- the macro compiles this to a message, not a string conversion */
                    const leftOut =
                        left > 0
                            ? t`${plural(left, {
                                  one: `# chat has no open ${requestNoun} and was left as it is.`,
                                  other: `# chats have no open ${requestNoun} and were left as they are.`,
                              })}`
                            : undefined;
                    /* eslint-enable no-restricted-syntax */

                    if (result.snoozed.length === 0) {
                        showInfo(leftOut ?? t`Nothing in this collection could be snoozed.`);
                    } else {
                        const done = t`Snoozed until their ${requestNouns} change.`;

                        showSuccess(leftOut === undefined ? done : `${done} ${leftOut}`);
                    }

                    return;
                }

                if (result.snoozed.length === 0) {
                    showInfo(t`Nothing in this collection could be snoozed.`);

                    return;
                }

                const when = new Date(until).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

                showSuccess(isSnoozedWithoutEnd(until) ? t`Snoozed until you wake them` : t`Snoozed until ${when}`);
            } catch (error) {
                console.error("Failed to snooze the collection:", error);
                showError(t`Could not snooze the collection. Please try again.`);
            }
        },
        [requestNoun, requestNouns, snoozeMutation, t],
    );

    const unsnoozeAll = useCallback(
        async (collectionId: string): Promise<void> => {
            try {
                const result = await unsnoozeMutation({ chosenAt: nextSnoozeChoiceAt(Date.now()), collectionId: collectionId as Id<"threadCollections"> });

                if (result.unsnoozed.length === 0) {
                    showInfo(t`Nothing in this collection is snoozed.`);
                } else {
                    showSuccess(t`Snooze ended`);
                }
            } catch (error) {
                console.error("Failed to end the snooze of the collection:", error);
                showError(t`Could not end the snooze. Please try again.`);
            }
        },
        [t, unsnoozeMutation],
    );

    const restoreAll = useCallback(
        async (collectionId: string, batchAt: number): Promise<void> => {
            try {
                const result = await restoreMutation({ batchAt, collectionId: collectionId as Id<"threadCollections"> });
                const restored = result.restored.length;

                showSuccess(t`Restored ${restored}`);
            } catch (error) {
                console.error("Failed to restore the collection:", error);
                showError(t`Could not restore. Please try again.`);
            }
        },
        [restoreMutation, t],
    );

    /**
     * Archives every member that can be: one call, one charge, no optimistic change (what happened is what the answer says). A run
     * in progress, a question waiting, a lock or a guest link keeps a chat where it is, and the toast names it. A chat that was
     * already archived, or trashed, is not one the call left: it is not counted. Throws when the call fails: nothing was archived.
     */
    const archiveAll = useCallback(
        async (collectionId: string, titles: ReadonlyMap<string, string>): Promise<void> => {
            const result = await archiveMutation({ collectionId: collectionId as Id<"threadCollections"> });
            const archived = result.archived.length;
            const skipped = (result.skipped as Left[]).filter((entry) => entry.code !== "already_archived" && entry.code !== "gone");
            const skippedCount = skipped.length;
            const summary = t`Archived ${archived}, skipped ${skippedCount}`;
            const message = (
                <div>
                    <p>{summary}</p>
                    {skippedCount > 0 && (
                        <ul className="mt-1 list-disc pl-4 text-xs">
                            {skipped.map((entry) => (
                                <li key={entry.threadId}>
                                    {titles.get(entry.threadId) ?? t`Chat`}: {skipWords(entry.code)}
                                </li>
                            ))}
                        </ul>
                    )}
                </div>
            );

            if (archived === 0) {
                showWarning(message);

                return;
            }

            // Only a batch this call wrote can be restored: its stamp is what the restore matches.
            showSuccess(message, {
                action: {
                    label: t`Restore all`,
                    onClick: () => {
                        void restoreAll(collectionId, result.batchAt);
                    },
                },
                duration: RESTORE_ALL_WINDOW_MS,
            });
        },
        [archiveMutation, restoreAll, skipWords, t],
    );

    return { archiveAll, createCollection, deleteCollection, fileThreads, restoreAll, snoozeAll, unsnoozeAll, updateCollection };
};
