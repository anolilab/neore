import type { SnoozeChoice } from "@neore/client-runtime";
import { snoozeUntil } from "@neore/client-runtime";

import type { SheetOption } from "@/chat/collections/action-sheet";
import { ActionSheet } from "@/chat/collections/action-sheet";
import type { ThreadAction } from "@/chat/thread-actions";
import type { PullRequestCountClient } from "@/chat/open-pull-requests";
import { useOpenPullRequests } from "@/chat/open-pull-requests";
import { pullRequestChoiceWords, SNOOZE_CHOICES, threadText } from "@/chat/thread-text";

export type ThreadSheet = "menu" | "snooze";

interface ThreadActionSheetProps {
    client: () => PullRequestCountClient;
    isArchived: boolean;
    isSnoozed: boolean;
    onAction: (action: ThreadAction) => void;
    onClose: () => void;
    /** Moves from the menu to the snooze choices. */
    onOpen: (sheet: ThreadSheet) => void;
    sheet: ThreadSheet;
    threadId: string;
    title: string;
}

/** What can be done with one chat: the menu of its title, or only the snooze choices for a swipe. */
export const ThreadActionSheet = ({ client, isArchived, isSnoozed, onAction, onClose, onOpen, sheet, threadId, title }: ThreadActionSheetProps) => {
    const text = threadText();
    const openPullRequests = useOpenPullRequests(client, [threadId]);
    const act = (action: ThreadAction) => {
        onClose();
        onAction(action);
    };
    const optionOf = (choice: SnoozeChoice, label: string): SheetOption => {
        return { key: choice, label, onPress: () => act({ kind: "snooze", until: snoozeUntil(choice, new Date()) }) };
    };
    const choices = SNOOZE_CHOICES.map((choice) => optionOf(choice, text[choice]));

    if (openPullRequests > 0) {
        choices.push(optionOf("pullRequestChange", pullRequestChoiceWords(openPullRequests, text)));
    }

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
