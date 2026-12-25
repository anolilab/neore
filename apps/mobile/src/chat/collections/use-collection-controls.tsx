import type { SnoozeChoice } from "@neore/client-runtime";
import { nextSnoozeChoiceAt, snoozeUntil, UNTIL_PULL_REQUEST_CHANGE } from "@neore/client-runtime";
import { useState } from "react";
import { Alert } from "react-native";

import { isRateLimited } from "@/browser/browser-view-state";
import { isListed } from "@/chat/thread-removals";
import { SNOOZE_CHOICES, snoozedWords, threadText } from "@/chat/thread-text";
import { withCatch, withFinally } from "@/lib/guarded";
import { getClient } from "@/lib/lunora";
import type { CollectionRow, ThreadRow } from "@/offline/types";

import type { SheetOption } from "./action-sheet";
import { ActionSheet } from "./action-sheet";
import type { CollectionColor } from "./actions";
import { archiveAll, asCollectionColor, createCollection, deleteCollection, fileThreads, restoreAll, snoozeAll, updateCollection, wakeAll } from "./actions";
import { createInFlightGate } from "./in-flight-gate";
import { describeArchive, describeFiled } from "./messages";
import { NameDialog } from "./name-dialog";
import { isSnoozedAt } from "./status";
import { collectionText, fill } from "./text";
import { useExpiring } from "./use-expiring";

/** How long "Restore all" stays offered after an "Archive all". */
export const RESTORE_OFFER_MS = 10_000;

/** What a write changed, for the list to show: the screen reads the list again after each, and drops what it must at once. */
export type CollectionChange = { ids: string[]; kind: "archived" } | { ids: string[]; kind: "filed" } | { kind: "reread" };

export interface RestoreOffer {
    batchAt: number;
    collectionId: string;
}

type Sheet
    // `openedAt`: which snoozes still last is judged once, as the menu opens.
    = | { collection: CollectionRow; kind: "menu"; openedAt: number }
        | { collection: CollectionRow; kind: "snooze" }
        | { collection: CollectionRow | undefined; kind: "name" }
        | { kind: "picker" };

const NEW_COLLECTION: { color: CollectionColor; name: string } = { color: "blue", name: "" };

/**
 * Everything a person does with collections on the list screen: the menu of a collection, the picker that files the picked chats, the
 * name dialog, and "Snooze all", "Wake all", "Archive all" and "Restore all". Each write is one call, charged once, online only. Nothing changes on
 * screen before the call answers; the screen is told what changed through `onChange` and reads the list again.
 */
export const useCollectionControls = ({
    canWrite,
    collections,
    notify,
    onChange,
    selection,
    threads,
}: {
    /** False while offline or checking the connection: the menu and the picker are not offered. */
    canWrite: boolean;
    collections: ReadonlyArray<CollectionRow>;
    notify: (message: string) => void;
    onChange: (change: CollectionChange) => void;
    selection: ReadonlySet<string>;
    threads: ReadonlyArray<ThreadRow>;
}) => {
    const [text] = useState(() => collectionText());
    const [sheet, setSheet] = useState<Sheet | undefined>();
    const [isBusy, setIsBusy] = useState(false);
    const [gate] = useState(createInFlightGate);
    const [offer, setOffer] = useExpiring<RestoreOffer>(RESTORE_OFFER_MS);

    const run = async (task: () => Promise<void>, failure: string) => {
        if (!gate.enter()) {
            return;
        }

        setIsBusy(true);

        await withFinally(
            async () => {
                await withCatch(task, (error) => {
                    notify(isRateLimited(error) ? text.rateLimited : failure);
                });
            },
            () => {
                gate.leave();
                setIsBusy(false);
            },
        );
    };

    /** Files the picked chats; the call's own words are what the person is told. */
    const fileNow = async (collectionId: string | null) => {
        const ids = [...selection];
        const result = await fileThreads(getClient(), ids, collectionId);
        const message = describeFiled(result, ids.length, collectionId === null, text);

        onChange({ ids: result.applied, kind: "filed" });

        if (message !== undefined) {
            notify(message);
        }
    };

    const closeSheet = () => {
        setSheet(undefined);
    };

    const archiveNow = (collection: CollectionRow) =>
        run(async () => {
            const result = await archiveAll(getClient(), collection.id);

            onChange({ ids: result.archived, kind: "archived" });
            notify(describeArchive(result, text));

            // Only what this call archived can be brought back by it.
            if (result.archived.length > 0) {
                setOffer({ batchAt: result.batchAt, collectionId: collection.id });
            }
        }, text.archiveFailed);

    const confirmArchive = (collection: CollectionRow) => {
        const count = threads.filter((thread) => thread.collectionId === collection.id && thread.status !== "archived").length;

        // Always asked, whatever else is set: one tap archives up to 25 chats.
        Alert.alert(fill(text.archiveTitle, { name: collection.name }), fill(text.archiveBody, { count }), [
            { style: "cancel", text: text.cancel },
            { onPress: () => archiveNow(collection), text: text.archiveConfirm },
        ]);
    };

    const confirmDelete = (collection: CollectionRow) => {
        Alert.alert(fill(text.deleteTitle, { name: collection.name }), text.deleteBody, [
            { style: "cancel", text: text.cancel },
            {
                onPress: () =>
                    run(async () => {
                        await deleteCollection(getClient(), collection.id);
                        onChange({ kind: "reread" });
                    }, text.saveFailed),
                style: "destructive",
                text: text.deleteConfirm,
            },
        ]);
    };

    const snoozeNow = (collection: CollectionRow, choice: SnoozeChoice) =>
        run(async () => {
            const until = snoozeUntil(choice, new Date());
            const { snoozed, withoutPullRequest } = await snoozeAll(getClient(), collection.id, until, nextSnoozeChoiceAt(Date.now()));
            const words = threadText();
            const done = until === UNTIL_PULL_REQUEST_CHANGE ? words.pullRequestsOfAll : snoozedWords(until, words);
            const outcome = snoozed.length === 0 ? text.snoozedNone : done;

            onChange({ kind: "reread" });
            // The members with no open pull request stayed as they were, and the person is told how many.
            notify(withoutPullRequest > 0 ? `${outcome}\n${fill(words.withoutPullRequest, { count: withoutPullRequest })}` : outcome);
        }, text.snoozeFailed);

    const wakeNow = (collection: CollectionRow) =>
        run(async () => {
            const woken = await wakeAll(getClient(), collection.id, nextSnoozeChoiceAt(Date.now()));

            onChange({ kind: "reread" });
            notify(woken.length === 0 ? text.wokenNone : text.wokenAll);
        }, text.wakeFailed);

    const saveName = (values: { color: CollectionColor; name: string }, collection: CollectionRow | undefined) => {
        closeSheet();

        return run(async () => {
            if (collection === undefined) {
                const collectionId = await createCollection(getClient(), values);

                // The chats picked when "New collection" was chosen go straight in.
                if (selection.size > 0) {
                    await fileNow(collectionId);
                } else {
                    onChange({ kind: "reread" });
                }

                return;
            }

            const changes = {
                ...values.name !== collection.name && { name: values.name },
                ...values.color !== collection.color && { color: values.color },
            };

            if (Object.keys(changes).length > 0) {
                await updateCollection(getClient(), collection.id, changes);
                onChange({ kind: "reread" });
            }
        }, text.saveFailed);
    };

    const restore = () => {
        if (offer === undefined) {
            return Promise.resolve();
        }

        return run(async () => {
            const restored = await restoreAll(getClient(), offer.collectionId, offer.batchAt);

            setOffer(undefined);
            onChange({ kind: "reread" });
            notify(fill(text.restoredCount, { count: restored.length }));
        }, text.restoreFailed);
    };

    const sheetOptions = (current: Sheet): { options: SheetOption[]; title: string } => {
        if (current.kind === "menu") {
            const { collection } = current;
            const isPinned = collection.pinnedAt !== undefined;

            return {
                options: [
                    { key: "edit", label: text.editCollection, onPress: () => setSheet({ collection, kind: "name" }) },
                    {
                        key: "pin",
                        label: isPinned ? text.unpin : text.pin,
                        onPress: () => {
                            closeSheet();
                            run(async () => {
                                await updateCollection(getClient(), collection.id, { pinned: !isPinned });
                                onChange({ kind: "reread" });
                            }, text.saveFailed);
                        },
                    },
                    { key: "snooze", label: text.snoozeAll, onPress: () => setSheet({ collection, kind: "snooze" }) },
                    ...threads.some((thread) => thread.collectionId === collection.id && isListed(thread) && isSnoozedAt(thread, current.openedAt))
                        ? [
                            {
                                key: "wake",
                                label: text.wakeAll,
                                onPress: () => {
                                    closeSheet();
                                    wakeNow(collection);
                                },
                            },
                        ]
                        : [],
                    {
                        key: "archive",
                        label: text.archiveAll,
                        onPress: () => {
                            closeSheet();
                            confirmArchive(collection);
                        },
                    },
                    {
                        isDestructive: true,
                        key: "delete",
                        label: text.deleteCollection,
                        onPress: () => {
                            closeSheet();
                            confirmDelete(collection);
                        },
                    },
                ],
                title: collection.name,
            };
        }

        if (current.kind === "snooze") {
            const { collection } = current;
            const labels = threadText();
            // Decided member by member on the server, so the choice that waits for a pull request is always offered here.
            const choices: SnoozeChoice[] = [...SNOOZE_CHOICES, UNTIL_PULL_REQUEST_CHANGE];

            return {
                options: choices.map((choice) => {
                    return {
                        key: choice,
                        label: choice === UNTIL_PULL_REQUEST_CHANGE ? labels.pullRequestsOfAll : labels[choice],
                        onPress: () => {
                            closeSheet();
                            snoozeNow(collection, choice);
                        },
                    };
                }),
                title: text.snoozeAll,
            };
        }

        const picked = threads.filter((thread) => selection.has(thread.id));
        const options: SheetOption[] = collections.map((collection) => {
            return {
                key: collection.id,
                label: collection.name,
                onPress: () => {
                    closeSheet();
                    run(() => fileNow(collection.id), text.saveFailed);
                },
            };
        });

        options.push({ key: "new", label: text.newCollection, onPress: () => setSheet({ collection: undefined, kind: "name" }) });

        if (picked.some((thread) => thread.collectionId !== undefined)) {
            options.push({
                isDestructive: true,
                key: "remove",
                label: text.removeFromCollection,
                onPress: () => {
                    closeSheet();
                    run(() => fileNow(null), text.saveFailed);
                },
            });
        }

        return { options, title: text.addToCollection };
    };

    let overlays = null;

    if (sheet?.kind === "name") {
        const { collection } = sheet;

        overlays = (
            <NameDialog
                initial={collection === undefined ? NEW_COLLECTION : { color: asCollectionColor(collection.color), name: collection.name }}
                key={collection?.id ?? "new"}
                onCancel={closeSheet}
                onSave={(values) => saveName(values, collection)}
                text={text}
                title={collection === undefined ? text.newCollection : text.editCollection}
            />
        );
    } else if (sheet !== undefined) {
        const { options, title } = sheetOptions(sheet);

        overlays = <ActionSheet cancelLabel={text.cancel} onClose={closeSheet} options={options} title={title} />;
    }

    return {
        isBusy,
        /** What "Restore all" would bring back; absent once the person cannot write, as for every other write. */
        offer: canWrite ? offer : undefined,
        /** Opens a collection's menu; absent while the person cannot write or a call is out, which also takes the header's long press away. */
        openMenu: canWrite && !isBusy ? (collection: CollectionRow) => setSheet({ collection, kind: "menu", openedAt: Date.now() }) : undefined,
        /** Opens the picker for the chats picked in the list; absent while the person cannot write or a call is out. */
        openPicker: canWrite && !isBusy ? () => setSheet({ kind: "picker" }) : undefined,
        overlays,
        restore,
        restoreLabel: text.restoreAll,
        text,
    };
};
