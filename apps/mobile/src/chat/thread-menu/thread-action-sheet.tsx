import { snoozeUntil } from "@neore/client-runtime";

import type { SheetOption } from "@/chat/collections/action-sheet";
import { ActionSheet } from "@/chat/collections/action-sheet";
import type { ThreadAction } from "@/chat/thread-actions";
import { SNOOZE_CHOICES, threadText } from "@/chat/thread-text";

export type ThreadSheet = "menu" | "snooze";

interface ThreadActionSheetProps {
    isArchived: boolean;
    isSnoozed: boolean;
    onAction: (action: ThreadAction) => void;
    onClose: () => void;
    /** Moves from the menu to the snooze choices. */
    onOpen: (sheet: ThreadSheet) => void;
    sheet: ThreadSheet;
    title: string;
}

/** What can be done with one chat: the menu of its title, or only the snooze choices for a swipe. */
export const ThreadActionSheet = ({ isArchived, isSnoozed, onAction, onClose, onOpen, sheet, title }: ThreadActionSheetProps) => {
    const text = threadText();
    const act = (action: ThreadAction) => {
        onClose();
        onAction(action);
    };
    const choices = SNOOZE_CHOICES.map((choice): SheetOption => {
        return { key: choice, label: text[choice], onPress: () => act({ kind: "snooze", until: snoozeUntil(choice, new Date()) }) };
    });
    const menu: SheetOption[] = [
        isSnoozed
            ? { key: "wake", label: text.wake, onPress: () => act({ kind: "unsnooze" }) }
            : { key: "snooze", label: text.snooze, onPress: () => onOpen("snooze") },
        isArchived
            ? { key: "restore", label: text.restore, onPress: () => act({ kind: "restore" }) }
            : { key: "archive", label: text.archive, onPress: () => act({ kind: "archive" }) },
    ];

    return <ActionSheet cancelLabel={text.cancel} onClose={onClose} options={sheet === "snooze" ? choices : menu} title={sheet === "snooze" ? `${text.snooze}: ${title}` : title} />;
};
