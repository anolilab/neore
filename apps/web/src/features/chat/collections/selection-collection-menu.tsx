import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@neore/ui/components/responsive-dropdown-menu";
import cn from "@neore/ui/utils/cn";
import { FolderPlus } from "lucide-react";
import type { FC } from "react";

import { THREAD_TAG_DOT_CLASSES } from "@/features/chat/tags/thread-tag-colors";
import { showError } from "@/lib/toast";

import { useCollectionDialogStore } from "./collection-dialog-store";
import { MAX_COLLECTION_MEMBERS } from "./collection-limits";
import { useCollectionActions } from "./use-collection-actions";
import { useThreadCollections } from "./use-thread-collections";

interface CollectionMenuItemsProps {
    onFiled: () => void;
    selectedThreadIds: ReadonlyArray<string>;
}

const SelectionCollectionItems: FC<CollectionMenuItemsProps> = ({ onFiled, selectedThreadIds }) => {
    const { t } = useLingui();
    const collections = useThreadCollections() ?? [];
    const actions = useCollectionActions();
    const open = useCollectionDialogStore((state) => state.open);
    // One call carries at most one collection's worth: a larger selection is told so, never cut into several calls.
    const isTooMany = selectedThreadIds.length > MAX_COLLECTION_MEMBERS;

    const file = (collectionId: string) => {
        if (isTooMany) {
            showError(t`A collection holds at most 25 chats.`);

            return;
        }

        actions
            .fileThreads([...selectedThreadIds], collectionId)
            .then(() => {
                onFiled();

                return undefined;
            })
            .catch((error: unknown) => {
                showError(error instanceof Error ? error : t`Failed to move thread`);
            });
    };

    return (
        <>
            {collections.map((collection) => (
                <DropdownMenuItem key={collection._id} onClick={() => file(collection._id)}>
                    <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", THREAD_TAG_DOT_CLASSES[collection.color])} />
                    <span className="truncate">{collection.name}</span>
                </DropdownMenuItem>
            ))}
            <DropdownMenuItem
                onClick={() => {
                    if (isTooMany) {
                        showError(t`A collection holds at most 25 chats.`);

                        return;
                    }

                    open({ addThreadIds: [...selectedThreadIds], kind: "create" });
                }}
            >
                <FolderPlus aria-hidden="true" />
                {t`New collection…`}
            </DropdownMenuItem>
        </>
    );
};

interface SelectionCollectionMenuProps extends CollectionMenuItemsProps {
    /** Set while the selection holds nothing: there is nothing to file. */
    disabled: boolean;
}

/** The selection bar's Add to collection: one call files the whole selection. */
const SelectionCollectionMenu: FC<SelectionCollectionMenuProps> = ({ disabled, onFiled, selectedThreadIds }) => {
    const { t } = useLingui();

    return (
        <DropdownMenu>
            <DropdownMenuTrigger
                render={
                    <Button className="h-6 px-2 text-xs" disabled={disabled} size="sm" variant="ghost">
                        <FolderPlus aria-hidden="true" className="mr-1 h-3 w-3" />
                        {t`Add to collection`}
                    </Button>
                }
            />
            <DropdownMenuContent align="end">
                <SelectionCollectionItems onFiled={onFiled} selectedThreadIds={selectedThreadIds} />
            </DropdownMenuContent>
        </DropdownMenu>
    );
};

export default SelectionCollectionMenu;
