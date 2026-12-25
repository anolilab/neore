import { useLingui } from "@lingui/react/macro";

import type { ComposerSendRowId, ShortcutGroupId } from "../lib/shortcut-sheet";

/** The names of the shortcut groups and of every row, by row id. Shared by the shortcuts sheet and the settings table. */
const useShortcutLabels = () => {
    const { t } = useLingui();

    const groupLabels: Record<ShortcutGroupId, string> = {
        chat: t`Chat`,
        composer: t`Composer`,
        navigation: t`Navigation`,
        threadList: t`Thread list`,
    };

    const labels: Record<string, string> = {
        archiveThread: t`Archive open thread`,
        askAside: t`Ask a side question`,
        audioRecord: t`Record audio`,
        closeTab: t`Close chat tab (split view)`,
        commandPalette: t`Open command palette`,
        copyLastCodeBlock: t`Copy last code block`,
        decreaseEffort: t`Lower reasoning effort`,
        deleteThread: t`Delete open thread`,
        escape: t`Cancel or close`,
        findInThread: t`Find in thread`,
        firstItem: t`Go to first item`,
        focusSearch: t`Search threads`,
        goToTab: t`Go to chat tab 1 to 9 (split view)`,
        help: t`Show keyboard shortcuts`,
        jumpToLastMessage: t`Jump to my last message`,
        helpKey: t`Show keyboard shortcuts (outside text fields)`,
        increaseEffort: t`Raise reasoning effort`,
        lastItem: t`Go to last item`,
        listCancel: t`Leave selection or navigation`,
        listNavigate: t`Navigate threads`,
        listOpen: t`Open thread`,
        listSelectAll: t`Select all (in selection mode)`,
        newChat: t`New chat`,
        newTemporaryChat: t`New temporary chat`,
        nextItem: t`Next item`,
        nextTab: t`Next chat tab (split view)`,
        openModelPicker: t`Open model picker`,
        prevItem: t`Previous item`,
        previousTab: t`Previous chat tab (split view)`,
        promptSearch: t`Search sent prompts (in the composer)`,
        recentChat: t`Switch to a recent chat (hold Ctrl, press again for the next)`,
        sendAndNextThread: t`Send and open next thread`,
        sidebarLeft: t`Toggle left sidebar`,
        sidebarRight: t`Toggle right sidebar`,
    };

    const sendLabels: Record<ComposerSendRowId, string> = {
        composerNewline: t`New line in message`,
        sendAnywhere: t`Send from any mode`,
        sendMessage: t`Send message`,
    };

    return { groupLabels, labels, sendLabels };
};

export default useShortcutLabels;
