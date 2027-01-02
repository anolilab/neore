import { useLingui } from "@lingui/react/macro";

import { useRequestWords } from "@/features/develop/lib/use-request-noun";

import type { ComposerSendRowId } from "../lib/shortcut-sheet";

/**
 * When each shortcut runs, by its row id (`SHORTCUT_ENTRIES`, `composerSendRows`). It says what the listeners check: the
 * manager's `enableOnFormTags` and target tests (`keyboard-shortcuts-manager.tsx`), and the listener that owns the action.
 */
const useShortcutWhen = (): Record<string, string> => {
    const { t } = useLingui();
    const { requestNoun } = useRequestWords();
    const notTyping = t`Not typing in a field`;
    const singleChat = t`A chat is open, not a comparison`;
    const textChat = t`A text chat is open, not a comparison`;
    const composerShown = t`The message box is on the page`;
    const ownChat = t`Your own chat is open, not typing in a field`;
    const splitView = t`Split view is on, not typing in a field`;
    const inComposer = t`Typing in the message box`;
    const threadList = t`The chat list is on the page, not typing in a field`;
    const inList = t`A menu or a list of choices is open`;
    const inDiff = t`Focus is in the files of a ${requestNoun} or in an agent's diff, not in a field`;
    const inGuide = t`Focus is on the guide of a ${requestNoun}, outside its code, and not in a field`;
    const inFindings = t`Focus is on the findings of a ${requestNoun}, outside its code, and not in a field`;
    const inQueue = t`A ${requestNoun} is open from the queue, not in a field and not in a diff`;
    const inRequestFiles = t`Focus is in the files of a ${requestNoun}, not in a field, and viewed marks are available`;
    const effort = t`The message box is on the page and the model has reasoning effort`;
    const send: Record<ComposerSendRowId, string> = { composerNewline: inComposer, sendAnywhere: inComposer, sendMessage: inComposer };

    return {
        ...send,
        archiveThread: ownChat,
        askAside: textChat,
        audioRecord: t`The message box is on the page, not typing in a field`,
        closeTab: splitView,
        commandPalette: t`Always`,
        copyLastCodeBlock: singleChat,
        decreaseEffort: effort,
        deleteThread: ownChat,
        escape: notTyping,
        findInThread: t`A chat, a side question or the chat list is on the page`,
        firstItem: notTyping,
        focusSearch: threadList,
        goToTab: splitView,
        help: notTyping,
        helpKey: notTyping,
        hideWhileSharing: t`Always`,
        increaseEffort: effort,
        jumpToLastMessage: textChat,
        lastItem: notTyping,
        listCancel: t`Selecting or moving through the chat list`,
        listNavigate: threadList,
        listNext: inList,
        listNextFixed: inList,
        listOpen: t`After moving through the chat list with the arrow keys`,
        listPrevious: inList,
        listPreviousFixed: inList,
        listSelectAll: t`The chat list is in selection mode, not typing in a field`,
        newChat: notTyping,
        newTemporaryChat: notTyping,
        nextItem: notTyping,
        nextTab: splitView,
        nextTurn: textChat,
        nextWaitingChat: t`Always`,
        openModelPicker: composerShown,
        prevItem: notTyping,
        previousTab: splitView,
        previousTurn: textChat,
        promptSearch: inComposer,
        queueNext: inQueue,
        readAloud: singleChat,
        recentChat: t`Always, also while typing, unless a dialog is open`,
        findingDismiss: inFindings,
        findingFix: inFindings,
        findingNext: inFindings,
        findingPrevious: inFindings,
        findingReply: inFindings,
        guideNextStep: inGuide,
        guidePreviousStep: inGuide,
        reviewNextChange: inDiff,
        reviewNextFile: inDiff,
        reviewNextUnviewed: inRequestFiles,
        reviewPreviousChange: inDiff,
        reviewPreviousFile: inDiff,
        reviewToggleViewed: inRequestFiles,
        sendAndNextThread: t`Typing in the message box of a chat, while the send setting leaves the key free`,
        sidebarLeft: notTyping,
        sidebarRight: notTyping,
        toggleThreadRead: t`Your own chat is open`,
    };
};

export default useShortcutWhen;
