import { stripHiddenText } from "@neore/ai/utils";
import type { DraftFrom } from "@neore/backend/not-typed-text";

import type { ComposerAddition } from "@/features/chat/core/stores/chat-ui-store";
import { draftWithAddition, useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import type { ComposerMode, PendingSettings } from "@/features/chat/core/stores/model-store";
import { useModelStore } from "@/features/chat/core/stores/model-store";
import { fanOutKeyOf, isSendStarting, subscribeSendStarting } from "@/features/chat/core/utils/send-in-flight";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";

import type { ComposerDraft } from "./composer-drafts";
import {
    awaitsStoredDraft,
    handOverDraftOwnership,
    hasDraftContent,
    peekComposerDraft,
    peekParkedModelState,
    pruneParkedModelStates,
    saveComposerDraft,
    saveParkedModelState,
    takeComposerDraftState,
    takeParkedModelState,
    useBoundDraftStore,
    useSplitViewMountedStore,
} from "./composer-drafts";
import { focusedThreadIdOf, openThreadIds } from "./split-layout";
import { evictedBusyThreads, useSplitLayoutStore } from "./split-layout-store";

// Counts the moments the live composer changes hands (a pane takes focus, split view is left). A send captures it when it starts.
const focusEpoch = { count: 0 };

export const paneFocusEpoch = (): number => focusEpoch.count;

/**
 * State that belongs to one chat but lives in a global store (the composer's draft, the picked model and the pending settings).
 * With the split view on, only the focused pane's chat owns the live store; every other chat's is parked in `composer-drafts`.
 * A write-back that comes late (a failed send, a finished upload) carries the chat it started from, captured when the action
 * began, and `isOwnerLive` decides where it goes.
 */

/**
 * Whether the chat's state is what the live stores hold. Without the split preference the one composer belongs to the chat the
 * model store describes (the provider loads it), so a late write-back for any other chat is parked. With it, only the focused pane
 * of a mounted split view is live; on `/chat` no pane owns the composer, so a chat's late write-back is parked instead of landing
 * in the new-chat composer. A new chat (no id) has only the live composer.
 */
export const isOwnerLive = (ownerId: string | undefined): boolean => {
    if (ownerId === undefined) {
        return true;
    }

    if (useUIStateStore.getState().preferences.splitViewEnabled !== true) {
        // Until the store describes a chat, the one composer is still live for whoever writes to it, as before.
        const describes = useModelStore.getState().selectedModelThreadId;

        return describes === undefined || describes === ownerId;
    }

    if (!useSplitViewMountedStore.getState().mounted) {
        return false;
    }

    const { layout } = useSplitLayoutStore.getState();

    return focusedThreadIdOf(layout) === ownerId;
};

interface AppendOptions {
    isStillWanted: () => boolean;
    onAdded?: () => void;
    /** Whose saved drafts to add to; none for nobody signed in. */
    userId: string | undefined;
}

type ComposerContent = Pick<ComposerDraft, "attachedReferences" | "composerAttachments" | "composerDraftFrom" | "composerText">;

/**
 * Hands a failed send's text back to the chat that sent it: its live composer when it is focused, else its parked draft. The
 * send's not-typed mark (`draftFrom`) comes back with it.
 */
export const restoreTextFor = (ownerId: string | undefined, text: string, draftFrom?: DraftFrom): void => {
    if (ownerId === undefined || isOwnerLive(ownerId)) {
        useChatUIStore.getState().setComposerText(text);

        // After the text, which replaced the draft, so the mark is the sent text's: an empty draft holds none.
        if (useChatUIStore.getState().composerText !== "") {
            useChatUIStore.getState().setComposerDraftFrom(draftFrom);
        }

        return;
    }

    const parked = peekComposerDraft(ownerId);

    if (hasDraftContent(parked)) {
        return;
    }

    saveComposerDraft(ownerId, { ...parked, composerDraftFrom: draftFrom, composerText: stripHiddenText(text).text });
};

/** Puts a failed send back, unless the owner started a new draft meanwhile: its live one when focused, else its parked one. */
export const restoreComposerFor = (ownerId: string | undefined, draft: ComposerContent): void => {
    if (ownerId === undefined || isOwnerLive(ownerId)) {
        useChatUIStore.getState().restoreComposer(draft);

        return;
    }

    if (hasDraftContent(peekComposerDraft(ownerId))) {
        return;
    }

    saveComposerDraft(ownerId, { ...draft, composerText: stripHiddenText(draft.composerText).text });
};

/** Parks the live composer under the chat that owns it, and empties it. */
const parkLiveComposer = (threadId: string): void => {
    const ui = useChatUIStore.getState();

    saveComposerDraft(threadId, {
        attachedReferences: ui.attachedReferences,
        composerAttachments: ui.composerAttachments,
        composerDraftFrom: ui.composerDraftFrom,
        composerIsTyped: ui.composerBox.isTyped,
        composerText: ui.composerText,
    });
    ui.clearComposer();
};

/** Brings the chat's parked draft into the live composer. A composer that already has content is left alone, and so is the parked draft. */
export const restoreLiveComposerFor = (threadId: string): void => {
    const ui = useChatUIStore.getState();

    if (ui.composerText !== "" || ui.composerAttachments.length > 0 || ui.attachedReferences.length > 0) {
        return;
    }

    // An empty composer is this chat's from here on, whichever composer it was before: what comes back is not carried from there.
    handOverDraftOwnership(threadId);
    ui.restoreComposer(takeComposerDraftState(threadId));
};

/**
 * Whether the live composer is surely `threadId`'s to write into. `isOwnerLive` lets a late write through while the model
 * store describes no chat (on `/chat`), and a composer whose stored draft is not back yet would be filled ahead of it.
 */
export const holdsComposerOf = (threadId: string): boolean => {
    const splitView = useUIStateStore.getState().preferences.splitViewEnabled === true;

    return (
        isOwnerLive(threadId) &&
        (splitView || useModelStore.getState().selectedModelThreadId === threadId) &&
        useBoundDraftStore.getState().owners.has(threadId)
    );
};

/**
 * Runs `add` once what it puts in the chat's draft will stay: no send of the chat is starting (its clear of the sent draft
 * would take it along), and the chat's stored draft is not still to come back (content there first keeps it out, and the next
 * write replaces it).
 */
const whenDraftKeeps = (threadId: string, add: () => void): void => {
    const waits = (): boolean => isSendStarting(threadId) || isSendStarting(fanOutKeyOf(threadId)) || awaitsStoredDraft(threadId);

    if (!waits()) {
        add();

        return;
    }

    const stops: (() => void)[] = [];
    const retry = (): void => {
        if (waits()) {
            return;
        }

        for (const stop of stops) {
            stop();
        }

        stops.length = 0;
        add();
    };

    stops.push(subscribeSendStarting(retry), useBoundDraftStore.subscribe(retry));
};

/** Adds to the chat's parked draft, starting one if it has none. */
const addToParkedDraft = (ownerId: string, addition: ComposerAddition): void => {
    const draft = peekComposerDraft(ownerId) ?? { attachedReferences: [], composerAttachments: [], composerText: "" };

    saveComposerDraft(ownerId, { ...draft, ...draftWithAddition(draft, addition) });
};

const addWhenDraftKeeps = (
    ownerId: string,
    addition: ComposerAddition,
    { isStillWanted, onAdded, userId }: AppendOptions,
    storedDrafts: typeof import("./stored-drafts") | undefined,
): void => {
    whenDraftKeeps(ownerId, () => {
        if (!isStillWanted()) {
            return;
        }

        if (holdsComposerOf(ownerId)) {
            // The chat's parked draft first, or writing into the empty composer would hide it.
            restoreLiveComposerFor(ownerId);
            useChatUIStore.getState().appendComposer(addition);
        } else if (!userId || !storedDrafts) {
            addToParkedDraft(ownerId, addition);
        } else if (!storedDrafts.addToShownDraft(userId, ownerId, addition)) {
            if (peekComposerDraft(ownerId)) {
                addToParkedDraft(ownerId, addition);
            } else {
                storedDrafts.addToStoredDraft(userId, ownerId, addition);
            }
        }

        onAdded?.();
    });
};

/**
 * Adds to the chat's draft, keeping what is in it: the live one while the composer is surely its own or holds that draft, else
 * its parked one, else the one saved for `userId`. It happens later (once the storage module has loaded and `whenDraftKeeps` lets it), so
 * `isStillWanted` is asked then, and `onAdded` told once it is in.
 */
export const appendToComposerFor = (ownerId: string, addition: ComposerAddition, options: AppendOptions): void => {
    void import("./stored-drafts")
        // The chunk did not load: no draft is stored on this page, so there is none to write over.
        .catch(() => undefined)
        .then((storedDrafts) => addWhenDraftKeeps(ownerId, addition, options, storedDrafts));
};

/**
 * Clears what was just sent. The live composer is cleared while focus has not moved since the send started (it is the composer the
 * send came from), or when the sending chat owns it again and it still holds the sent text. It is never cleared while another pane
 * has focus: that pane's text is there. A parked draft of the sending chat is always taken.
 */
export const clearSentDraft = (ownerId: string | undefined, sentText: string, focusAtStart: number): void => {
    const ownsLive = ownerId === undefined || isOwnerLive(ownerId);

    if (focusEpoch.count === focusAtStart || (ownsLive && useChatUIStore.getState().composerText === sentText)) {
        useChatUIStore.getState().clearComposer();
    }

    if (ownerId !== undefined && !ownsLive) {
        takeComposerDraftState(ownerId);
    }
};

/** The pending settings a send takes: from the store while its chat is live, else from what was parked for that chat. */
export const takePendingSettingsFor = (ownerId: string | undefined, fromStore: () => PendingSettings | null): PendingSettings | null => {
    if (ownerId === undefined || isOwnerLive(ownerId)) {
        return fromStore();
    }

    const parked = peekParkedModelState(ownerId);

    if (!parked?.pendingSettings) {
        return null;
    }

    saveParkedModelState(ownerId, { ...parked, pendingSettings: undefined });

    return parked.pendingSettings;
};

/**
 * Sets aside the model, mode and pending settings the person chose in this chat, and clears the pending ones from the store so
 * the next chat does not inherit them. Only what the store holds for this chat is taken.
 */
const parkModelState = (threadId: string): void => {
    const state = useModelStore.getState();
    const ownsModel = state.selectedModelThreadId === threadId;
    const ownsMode = state.currentModeThreadId === threadId;

    if (!(ownsModel || ownsMode)) {
        return;
    }

    saveParkedModelState(threadId, {
        audioSettings: state.audioSettings,
        imageSettings: state.imageSettings,
        mode: state.threadModes.get(threadId),
        model: state.selectedModel,
        pendingSettings: ownsModel ? state.pendingSettings : undefined,
        userChangedMode: ownsMode && state.userChangedMode,
        userChangedModel: ownsModel && state.userChangedModel,
        videoSettings: state.videoSettings,
    });

    if (ownsModel) {
        state.setPendingSettings(undefined);
    }
};

/** A failed send's consumed settings go back to the chat's parked model state; what was picked since wins. */
export const parkSettingsFor = (threadId: string, consumed: PendingSettings): void => {
    const parked = peekParkedModelState(threadId) ?? { userChangedMode: false, userChangedModel: false };

    saveParkedModelState(threadId, { ...parked, pendingSettings: { ...consumed, ...parked.pendingSettings } });
};

interface FocusedModelInput {
    isLoaded: boolean;
    mode: ComposerMode | undefined;
    model: string | undefined;
    threadId: string;
}

/**
 * Makes the model store describe the focused pane's chat: its parked choices come back first, then its saved model and mode
 * load unless the person picked something there. Only the focused pane calls this; a background pane's chat never writes
 * the store, so it cannot reset what the focused pane shows.
 */
export const syncFocusedModel = ({ isLoaded, mode, model, threadId }: FocusedModelInput): void => {
    // Read before the restore below, which points the store at this chat.
    const describesChat = useModelStore.getState().selectedModelThreadId === threadId;
    const parked = takeParkedModelState(threadId);

    if (parked) {
        useModelStore.getState().restoreParkedState(threadId, parked);
    } else if (!describesChat) {
        // A chat that was never parked has no generation settings of its own: it starts from the defaults, not the previous chat's.
        useModelStore.getState().resetGenerationSettings();
    }

    const state = useModelStore.getState();

    if (!isLoaded) {
        // Not loaded yet: a clean slate rather than the previous chat's model.
        if (state.selectedModelThreadId !== threadId) {
            state.loadThreadData({}, threadId);
        }

        return;
    }

    const userChanged =
        (state.userChangedModel && state.selectedModelThreadId === threadId) || (state.userChangedMode && state.currentModeThreadId === threadId);

    if (!userChanged) {
        state.loadThreadData({ mode, model }, threadId, { keepComparison: describesChat });
    }
};

/**
 * The split view is going away. The focused pane's live draft goes back to its chat, so it is neither lost nor handed to the
 * composer that comes next (on `/chat` none of it is a pane's). Only when the preference was turned off does the routed chat
 * keep its text in the composer, because the single-chat page shows that chat in it; its parked draft comes back there too.
 */
export const leaveSplitView = (focusedThreadId: string | undefined, routeThreadId: string | undefined): void => {
    const isPreferenceOff = useUIStateStore.getState().preferences.splitViewEnabled !== true;

    // The live composer changes hands below: a send that started before this must not clear what comes next.
    focusEpoch.count += 1;

    if (focusedThreadId !== undefined && !(isPreferenceOff && focusedThreadId === routeThreadId)) {
        parkModelState(focusedThreadId);
        parkLiveComposer(focusedThreadId);
    }

    if (isPreferenceOff && routeThreadId !== undefined) {
        // Stored now, while the composer is empty and still the focused pane's: once the routed chat's draft is back in it, it is
        // that chat's, not text carried from the focused pane.
        handOverDraftOwnership(routeThreadId);
        restoreLiveComposerFor(routeThreadId);

        // Restored here, not when the single chat's provider loads: the model choices are back before its composer is first shown.
        const parked = takeParkedModelState(routeThreadId);

        if (parked) {
            useModelStore.getState().restoreParkedState(routeThreadId, parked);
        }
    }
};

/**
 * While the split view is mounted: when focus moves to another pane, the outgoing pane's model choices and composer are parked
 * at once, inside the layout change. Effects run after render, and the incoming pane's provider and sync (children run first)
 * would otherwise reset the store before a parent effect could save it.
 */
export const watchPaneFocus = (): (() => void) =>
    useSplitLayoutStore.subscribe((state, previous) => {
        const before = focusedThreadIdOf(previous.layout);
        const after = focusedThreadIdOf(state.layout);

        if (before !== undefined && before !== after) {
            focusEpoch.count += 1;
            parkModelState(before);
            parkLiveComposer(before);
            // Stored now, while the composer is empty: once the incoming pane's draft is back in it, it is that pane's.
            handOverDraftOwnership(after);
            // The outgoing chat's comparison is not the incoming one's: its own parent turns comparison back on when it has focus.
            useModelStore.setState({ comparisonMode: false, selectedModelsForComparison: [] });
        }

        const open = openThreadIds(state.layout);

        pruneParkedModelStates([...open, ...evictedBusyThreads]);

        // A chat kept for its busy tab is released once it is open again, or once nothing is parked for it any more.
        for (const id of evictedBusyThreads) {
            if (open.includes(id) || peekParkedModelState(id) === undefined) {
                evictedBusyThreads.delete(id);
            }
        }

        // A document whose chat has left the layout moves to the focused pane, so the panel can show it and its close control is
        // reachable. A chat that is only a hidden tab keeps its document: the owner is the chat, not whether a pane shows it.
        const { canvasThreadId } = useChatUIStore.getState();

        if (canvasThreadId !== null && after !== undefined && !openThreadIds(state.layout).includes(canvasThreadId)) {
            useChatUIStore.setState({ canvasThreadId: after });
        }
    });
