import { useLingui } from "@lingui/react/macro";
import type { SnoozeChoice } from "@neore/client-runtime";
import { snoozeUntil } from "@neore/client-runtime";
import {
    DropdownMenuCheckboxItem,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuSub,
    DropdownMenuSubContent,
    DropdownMenuSubTrigger,
} from "@neore/ui/components/responsive-dropdown-menu";
import cn from "@neore/ui/utils/cn";
import { AlarmIcon, ArchiveIcon, BellSlashIcon, PaletteIcon, PencilSimpleIcon, PushPinIcon, PushPinSlashIcon, TrashIcon } from "@phosphor-icons/react";
import type { FC } from "react";

import { useThreadTagColorLabels } from "@/features/chat/tags/thread-tag-color-picker";
import { THREAD_TAG_DOT_CLASSES } from "@/features/chat/tags/thread-tag-colors";
import { THREAD_TAG_COLORS } from "@/features/chat/tags/thread-tag-logic";
import type { CollectionSummary } from "@/features/chat/thread-list/types";
import { useRequestWords } from "@/features/develop/lib/use-request-noun";
import { showError } from "@/lib/toast";

import { useCollectionDialogStore } from "./collection-dialog-store";
import { useCollectionActions } from "./use-collection-actions";

interface CollectionMenuItemsProps {
    collection: CollectionSummary;
    /** Whether a chat of the collection is snoozed: "Unsnooze all" has nothing to do otherwise. */
    hasSnoozed: boolean;
    /** How many chats the collection shows: "Archive all" has nothing to do with none. */
    shown: number;
}

/** What a collection's header menu holds. Mounted only while the menu is open, so a list of headers opens no mutation each. */
const CollectionMenuItems: FC<CollectionMenuItemsProps> = ({ collection, hasSnoozed, shown }) => {
    const { t } = useLingui();
    const { requestNouns } = useRequestWords();
    const actions = useCollectionActions();
    const open = useCollectionDialogStore((state) => state.open);
    const colorLabels = useThreadTagColorLabels();
    const isPinned = collection.pinnedAt !== undefined;

    const update = (changes: { color?: (typeof THREAD_TAG_COLORS)[number]; pinned?: boolean; tinted?: boolean }) => {
        actions.updateCollection(collection.id, changes).catch((error: unknown) => {
            showError(error instanceof Error ? error : t`Could not update the collection. Please try again.`);
        });
    };

    const snooze = (choice: SnoozeChoice) => {
        void actions.snoozeAll(collection.id, snoozeUntil(choice, new Date()));
    };

    return (
        <>
            <DropdownMenuItem onClick={() => open({ collectionId: collection.id, kind: "edit" })}>
                <PencilSimpleIcon aria-hidden="true" />
                {t`Name and icon`}
            </DropdownMenuItem>
            <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                    <PaletteIcon aria-hidden="true" />
                    {t`Color`}
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent>
                    {THREAD_TAG_COLORS.map((color) => (
                        <DropdownMenuCheckboxItem checked={collection.color === color} key={color} onClick={() => update({ color })}>
                            <span aria-hidden="true" className={cn("size-2 shrink-0 rounded-full", THREAD_TAG_DOT_CLASSES[color])} />
                            {colorLabels[color]}
                        </DropdownMenuCheckboxItem>
                    ))}
                    <DropdownMenuSeparator />
                    <DropdownMenuCheckboxItem checked={collection.tinted === true} onClick={() => update({ tinted: collection.tinted !== true })}>
                        {t`Tint the whole section`}
                    </DropdownMenuCheckboxItem>
                </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuItem onClick={() => update({ pinned: !isPinned })}>
                {isPinned ? <PushPinSlashIcon aria-hidden="true" /> : <PushPinIcon aria-hidden="true" />}
                {isPinned ? t`Unpin` : t`Pin`}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuSub>
                <DropdownMenuSubTrigger disabled={shown === 0}>
                    <AlarmIcon aria-hidden="true" />
                    {t`Snooze all`}
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent>
                    <DropdownMenuItem onClick={() => snooze("hour")}>{t`Snooze 1 hour`}</DropdownMenuItem>
                    <DropdownMenuItem onClick={() => snooze("tomorrow")}>{t`Snooze until tomorrow 09:00`}</DropdownMenuItem>
                    <DropdownMenuItem onClick={() => snooze("nextWeek")}>{t`Snooze until next week`}</DropdownMenuItem>
                    <DropdownMenuItem onClick={() => snooze("untilWoken")}>{t`Snooze until I wake them`}</DropdownMenuItem>
                    {/* Decided chat by chat on the server: one with no open pull request stays, and the answer counts those. */}
                    <DropdownMenuItem onClick={() => snooze("pullRequestChange")}>{t`Snooze until their ${requestNouns} change`}</DropdownMenuItem>
                    <DropdownMenuItem onClick={() => open({ collectionId: collection.id, kind: "snooze" })}>{t`Snooze until…`}</DropdownMenuItem>
                </DropdownMenuSubContent>
            </DropdownMenuSub>
            {hasSnoozed && (
                <DropdownMenuItem
                    onClick={() => {
                        void actions.unsnoozeAll(collection.id);
                    }}
                >
                    <BellSlashIcon aria-hidden="true" />
                    {t`Unsnooze all`}
                </DropdownMenuItem>
            )}
            <DropdownMenuItem disabled={shown === 0} onClick={() => open({ collectionId: collection.id, kind: "archive" })}>
                <ArchiveIcon aria-hidden="true" />
                {t`Archive all`}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => open({ collectionId: collection.id, kind: "delete" })} variant="destructive">
                <TrashIcon aria-hidden="true" />
                {t`Delete collection`}
            </DropdownMenuItem>
        </>
    );
};

export default CollectionMenuItems;
