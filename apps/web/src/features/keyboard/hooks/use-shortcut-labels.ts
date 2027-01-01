import { useLingui } from "@lingui/react/macro";

import type { ComposerSendRowId, ShortcutGroupId } from "../lib/shortcut-sheet";

/** The names of the shortcut groups and of every row, by row id. Shared by the shortcuts sheet and the settings table. */
const useShortcutLabels = () => {
    const { t } = useLingui();

    const groupLabels: Record<ShortcutGroupId, string> = {
        chat: t`Chat`,
        composer: t`Composer`,
        navigation: t`Navigation`,
        review: t`Diff review (focus in the files)`,
        reviewPages: t`Review pages, outside the code`,
        threadList: t`Chat list`,
    };

    const labels: Record<string, string> = {
        archiveThread: t`Archive open chat`,
        askAside: t`Ask a side question`,
        audioRecord: t`Record audio`,
        closeTab: t`Close chat tab (split view)`,
        commandPalette: t`Open command palette`,
        copyLastCodeBlock: t`Copy last code block`,
        decreaseEffort: t`Lower reasoning effort`,
        deleteThread: t`Delete open chat`,
        escape: t`Cancel or close`,
        findInThread: t`Find in chat`,
        firstItem: t`Go to first item`,
        focusSearch: t`Search chats`,
        goToTab: t`Go to chat tab 1 to 9 (split view)`,
        help: t`Show keyboard shortcuts`,
        jumpToLastMessage: t`Jump to my last message`,
        helpKey: t`Show keyboard shortcuts (outside text fields)`,
        hideWhileSharing: t`Hide private details`,
        increaseEffort: t`Raise reasoning effort`,
        lastItem: t`Go to last item`,
        listCancel: t`Leave selection or navigation`,
        listNavigate: t`Navigate chats`,
        listNext: t`Next item in a menu`,
        listNextFixed: t`Next item in a menu`,
        listOpen: t`Open chat`,
        listPrevious: t`Previous item in a menu`,
        listPreviousFixed: t`Previous item in a menu`,
        listSelectAll: t`Select all (in selection mode)`,
        findingDismiss: t`Dismiss the finding`,
        findingFix: t`Fix the finding with an agent`,
        findingNext: t`Next open finding`,
        findingPrevious: t`Previous open finding`,
        findingReply: t`Reply to the finding's comment`,
        guideNextStep: t`Next step of the guide`,
        guidePreviousStep: t`Previous step of the guide`,
        newChat: t`New chat`,
        newTemporaryChat: t`New temporary chat`,
        nextItem: t`Next item`,
        nextTurn: t`Go to the next prompt`,
        nextWaitingChat: t`Go to the next chat that needs you`,
        nextTab: t`Next chat tab (split view)`,
        openModelPicker: t`Open model picker`,
        prevItem: t`Previous item`,
        queueNext: t`Next one in the review queue (outside a diff)`,
        previousTurn: t`Go to the previous prompt`,
        previousTab: t`Previous chat tab (split view)`,
        promptSearch: t`Search sent prompts (in the composer)`,
        readAloud: t`Read the latest reply aloud, or stop reading`,
        recentChat: t`Switch to a recent chat (hold Ctrl, press again for the next)`,
        reviewNextChange: t`Next change`,
        reviewNextFile: t`Next file`,
        reviewNextUnviewed: t`Next file not viewed`,
        reviewPreviousChange: t`Previous change`,
        reviewPreviousFile: t`Previous file`,
        reviewToggleViewed: t`Mark file as viewed or not viewed`,
        sendAndNextThread: t`Send and open next chat`,
        sidebarLeft: t`Toggle chat list or admin menu`,
        sidebarRight: t`Toggle chat details`,
        toggleThreadRead: t`Mark open chat as unread or read`,
    };

    const sendLabels: Record<ComposerSendRowId, string> = {
        composerNewline: t`New line in message`,
        sendAnywhere: t`Send from any mode`,
        sendMessage: t`Send message`,
    };

    return { groupLabels, labels, sendLabels };
};

export default useShortcutLabels;
