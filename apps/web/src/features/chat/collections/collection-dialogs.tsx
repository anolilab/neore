import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import ConfirmDialog from "@neore/ui/components/confirm-dialog";
import type { FC } from "react";
import { lazy, Suspense, useEffect, useMemo, useRef, useState } from "react";

import DeleteConfirmationDialog from "@/components/delete-confirmation-dialog";
import SnoozeTimeDialog from "@/features/chat/thread-list/snooze-time-dialog";
import type { BranchNode, ThreadGroup } from "@/features/chat/thread-list/types";
import { showError } from "@/lib/toast";

import type { CollectionDialog } from "./collection-dialog-store";
import { useCollectionDialogStore } from "./collection-dialog-store";
import { useCollectionActions } from "./use-collection-actions";

// The icon picker comes with it: loaded once a collection is made or edited, not with the sidebar.
const CollectionFormDialog = lazy(() => import("./collection-form-dialog"));

const collectTitles = (nodes: ReadonlyArray<BranchNode>, titles: Map<string, string>): Map<string, string> => {
    for (const node of nodes) {
        titles.set(node.threadId, node.title);
        collectTitles(node.children, titles);
    }

    return titles;
};

const reportError = (error: unknown, fallback: string): void => {
    console.error(fallback, error);
    showError(error instanceof Error ? error : fallback);
};

interface CollectionDialogsProps {
    /** The collection sections of the list: a dialog names its collection and counts its chats from them. */
    groups: ReadonlyArray<ThreadGroup>;
}

/** The dialogs a collection's menus open, shown once by the list so none goes with the menu that opened it. */
const CollectionDialogs: FC<CollectionDialogsProps> = ({ groups }) => {
    const { t } = useLingui();
    const dialog = useCollectionDialogStore((state) => state.dialog);
    const close = useCollectionDialogStore((state) => state.close);
    const actions = useCollectionActions();
    const [isPending, setIsPending] = useState(false);
    // The collection a "New collection" submit made: a retry after a failed filing files into it instead of making a second one.
    const created = useRef<{ collectionId: string; dialog: CollectionDialog } | null>(null);
    const target = dialog !== null && "collectionId" in dialog ? groups.find((group) => group.collection?.id === dialog.collectionId) : undefined;
    const isMissing = dialog !== null && "collectionId" in dialog && target === undefined;

    // A dialog for a collection that went away (deleted elsewhere) closes with it.
    useEffect(() => {
        if (isMissing) {
            close();
        }
    }, [close, isMissing]);

    const titles = useMemo(() => (target ? collectTitles(target.threads, new Map()) : new Map<string, string>()), [target]);

    if (dialog === null) {
        return null;
    }

    const run = async (work: () => Promise<void>, fallback: string): Promise<void> => {
        setIsPending(true);

        try {
            await work();
            close();
        } catch (error) {
            reportError(error, fallback);
        }

        setIsPending(false);
    };

    if (dialog.kind === "create") {
        return (
            <Suspense fallback={null}>
                <CollectionFormDialog
                    color="blue"
                    initialName=""
                    isPending={isPending}
                    onOpenChange={(open) => {
                        if (!open) {
                            close();
                        }
                    }}
                    onSubmit={(name, color, icon) =>
                        run(
                            async () => {
                                const collectionId =
                                    created.current?.dialog === dialog ? created.current.collectionId : await actions.createCollection(name, color, icon);

                                created.current = { collectionId, dialog };

                                if (dialog.addThreadIds.length > 0) {
                                    await actions.fileThreads(dialog.addThreadIds, collectionId);
                                }
                            },
                            t`Could not create the collection. Please try again.`,
                        )
                    }
                    title={t`New collection`}
                />
            </Suspense>
        );
    }

    if (target === undefined) {
        return null;
    }

    const name = target.title;

    switch (dialog.kind) {
        case "archive": {
            const count = target.threads.length;

            // Always asks, whatever the single-chat setting says: it archives several chats at once.
            return (
                <ConfirmDialog
                    confirmDisabled={count === 0}
                    confirmLabel={t`Archive all`}
                    description={t`Archive ${plural(count, { one: "# chat", other: "# chats" })} of ${name}? Chats that are running, waiting for you, locked or shared by guest link are skipped.`}
                    loading={isPending}
                    onConfirm={() => run(() => actions.archiveAll(dialog.collectionId, titles), t`Nothing was archived. Try again.`)}
                    onOpenChange={(open) => {
                        if (!open) {
                            close();
                        }
                    }}
                    open
                    title={t`Archive all`}
                />
            );
        }
        case "delete": {
            return (
                <DeleteConfirmationDialog
                    description={t`The collection "${name}" will be removed. Its chats are not deleted.`}
                    isDeleting={isPending}
                    onConfirm={() => run(() => actions.deleteCollection(dialog.collectionId), t`Could not delete the collection. Please try again.`)}
                    onOpenChange={(open) => {
                        if (!open) {
                            close();
                        }
                    }}
                    open
                    title={t`Delete collection`}
                />
            );
        }
        case "edit": {
            return (
                <Suspense fallback={null}>
                    <CollectionFormDialog
                        initialIcon={target.collection?.icon}
                        initialName={name}
                        isPending={isPending}
                        key={dialog.collectionId}
                        onOpenChange={(open) => {
                            if (!open) {
                                close();
                            }
                        }}
                        onSubmit={(next, _color, icon) =>
                            run(
                                () => actions.updateCollection(dialog.collectionId, { icon: icon ?? null, name: next }),
                                t`Could not update the collection. Please try again.`,
                            )
                        }
                        title={t`Edit collection`}
                    />
                </Suspense>
            );
        }
        default: {
            return (
                <SnoozeTimeDialog
                    description={t`The chats leave your active list until then. An approval, a question or a failed run brings one back sooner.`}
                    key={dialog.collectionId}
                    onChoose={(until) => {
                        void actions.snoozeAll(dialog.collectionId, until);
                    }}
                    onOpenChange={(open) => {
                        if (!open) {
                            close();
                        }
                    }}
                    open
                />
            );
        }
    }
};

export default CollectionDialogs;
