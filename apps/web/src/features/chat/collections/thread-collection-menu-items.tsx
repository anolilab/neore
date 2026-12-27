import { useLingui } from "@lingui/react/macro";
import { DropdownMenuItem, DropdownMenuSeparator } from "@neore/ui/components/responsive-dropdown-menu";
import { FolderMinusIcon, FolderPlusIcon } from "@phosphor-icons/react";
import type { FC } from "react";

import { showError } from "@/lib/toast";

import { useCollectionDialogStore } from "./collection-dialog-store";
import CollectionIcon from "./collection-icon";
import { useCollectionActions } from "./use-collection-actions";
import { useThreadCollections } from "./use-thread-collections";

interface ThreadCollectionMenuItemsProps {
    /** The collection the chat is filed in now. */
    collectionId: string | undefined;
    threadId: string;
}

/** The items under a chat's "Add to collection": its collections, a new one, and taking it out. Mounted only while the submenu is open. */
const ThreadCollectionMenuItems: FC<ThreadCollectionMenuItemsProps> = ({ collectionId, threadId }) => {
    const { t } = useLingui();
    const collections = useThreadCollections() ?? [];
    const actions = useCollectionActions();
    const open = useCollectionDialogStore((state) => state.open);

    const file = (target: string | null) => {
        actions.fileThreads([threadId], target).catch((error: unknown) => {
            showError(error instanceof Error ? error : t`Failed to move chat`);
        });
    };

    return (
        <>
            {collections
                .filter((collection) => collection._id !== collectionId)
                .map((collection) => (
                    <DropdownMenuItem key={collection._id} onClick={() => file(collection._id)}>
                        <CollectionIcon color={collection.color} icon={collection.icon} />
                        <span className="truncate">{collection.name}</span>
                    </DropdownMenuItem>
                ))}
            <DropdownMenuItem onClick={() => open({ addThreadIds: [threadId], kind: "create" })}>
                <FolderPlusIcon aria-hidden="true" />
                {t`New collection…`}
            </DropdownMenuItem>
            {collectionId !== undefined && (
                <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onClick={() => file(null)}>
                        <FolderMinusIcon aria-hidden="true" />
                        {t`Remove from collection`}
                    </DropdownMenuItem>
                </>
            )}
        </>
    );
};

export default ThreadCollectionMenuItems;
