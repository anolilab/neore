import type { DraftFrom } from "@neore/backend/not-typed-text";
import { create } from "zustand";

import type { ReferenceSelection } from "@/features/chat/components/reference-picker/types";
import type { PendingAttachment } from "@/features/chat/core/stores/chat-ui-store";
import type { ParkedModelState } from "@/features/chat/core/stores/model-store";
import { dropRecentSearches } from "@/features/chat/thread-list/lib/recent-searches-storage";
import { dropTravelMemory } from "@/features/time-zone/lib/travel-memory";
import { dropHeldDrafts } from "@/features/workflow/utils/held-draft";

/**
 * Unsent composer state by thread, for the split view. The composer's draft (text, attachments, references) is one global
 * value, so when focus moves to another pane the outgoing state is parked here and the incoming pane's is taken back out.
 * A copy of every draft is kept in `localStorage` for a reload (`stored-drafts.ts`, loaded lazily); its keys and their removal
 * live here, so sign-out can drop them without loading that module.
 */
export interface ComposerDraft {
    attachedReferences: ReferenceSelection[];
    composerAttachments: PendingAttachment[];
    /** The draft's not-typed mark (`chat-ui-store.ts`), parked and stored with it. */
    composerDraftFrom?: DraftFrom;
    /** Whether the person typed all of it (`chat-ui-store.ts`). Parked with it and not stored: a draft from storage counts as not typed. */
    composerIsTyped?: boolean;
    composerText: string;
}

const drafts = new Map<string, ComposerDraft>();
// Model choices of the chats whose pane is not focused. Not a draft: it shows no mark and a chat without text can hold one.
const parkedModels = new Map<string, ParkedModelState>();
// A worker's unsent message, by worker thread. Its composer unmounts when focus moves, so the text waits here.
const workerDrafts = new Map<string, string>();
/** Those of them the person typed all of ({@link isWorkerDraftTyped}). */
const typedWorkerDrafts = new Set<string>();
/** Those of them that hold nothing but what the person typed and commands they picked. */
const ownWorkerDrafts = new Set<string>();
// The key prefix each clear (sign-out, account switch) removed: one account's, or every account's. A write-back that started
// before a clear of its account must not land after it.
const cleared: string[] = [];

/**
 * What the lazy storage module (`stored-drafts.ts`) needs before it loads, and its hand-over once it has. Here because the first
 * page load carries every byte: the chat whose composer holds the text (`use-stored-drafts.ts`; typed before the module binds, it
 * is that chat's), the message a route last put in the composer (until edited, no chat's draft) and the module's hand-over when
 * focus moves to another pane (`watchPaneFocus`).
 */
export const draftOwnership: {
    first?: { generation: number; owner: string; userId: string };
    handOver?: (owner: string | undefined) => void;
    prefill?: string;
} = {};

/**
 * The live composer is `owner`'s from now on (focus moved to its pane, or split view closed on it). The storage module writes the
 * parked drafts and moves its binding; before it has loaded, the chat the composer's text belongs to (`first`) moves instead, so
 * the binding it makes later does not count the next chat's restored text as carried from the previous one.
 */
export const handOverDraftOwnership = (owner: string | undefined): void => {
    if (draftOwnership.handOver) {
        draftOwnership.handOver(owner);
    } else if (draftOwnership.first && owner !== undefined) {
        draftOwnership.first = { ...draftOwnership.first, owner };
    }
};

/**
 * `neore-draft-cleared:<userId | *>`: `<ms>:<random>`, written each time a tab removes that account's drafts (every account's for
 * `*`). Not a draft key. Tabs compare the whole value, never its time, so a clock set back cannot pass an old clear off as new.
 */
const CLEARED_KEY_PREFIX = "neore-draft-cleared:";
const ALL_ACCOUNTS = "*";

/** The clear markers that concern `userId` (its own, then every account's), "" for none or unreadable. A change is a new clear. */
export const draftClearMarks = (userId: string): string[] => {
    try {
        return [userId, ALL_ACCOUNTS].map((account) => globalThis.localStorage.getItem(`${CLEARED_KEY_PREFIX}${account}`) ?? "");
    } catch {
        return ["", ""];
    }
};

/**
 * Removes the clear markers older than `maxAgeMs` (the drafts' TTL): by then no tab still holds a binding from before them that
 * has not written since, and a departed account's id does not stay on the device for good. Unreadable markers go too.
 */
export const pruneClearMarkers = (maxAgeMs: number, now = Date.now()): void => {
    try {
        for (const key of Object.keys(globalThis.localStorage)) {
            if (!key.startsWith(CLEARED_KEY_PREFIX)) {
                continue;
            }

            const at = Number.parseInt(globalThis.localStorage.getItem(key) ?? "", 10);

            if (!Number.isFinite(at) || at < now - maxAgeMs) {
                globalThis.localStorage.removeItem(key);
            }
        }
    } catch {
        // Blocked storage holds no markers.
    }
};

/**
 * Removes `owner`'s stored draft for every account, without the storage module: a locked chat's gate calls it when that module's
 * chunk cannot load, since the chat's composer (the other path) stays unmounted while the gate refuses it.
 */
export const removeStoredDraftsOf = (owner: string): void => {
    try {
        for (const key of Object.keys(globalThis.localStorage)) {
            if (key.startsWith("neore-draft:") && key.endsWith(`:${owner}`)) {
                globalThis.localStorage.removeItem(key);
            }
        }
    } catch {
        // Blocked storage holds nothing to remove.
    }
};

/**
 * Removes `userId`'s stored drafts, never another account's; every account's when `userId` is undefined (a sign-out that could
 * not read who signs out). For sign-out and an account switch: the drafts are the account's, not the browser's. It moves the
 * account's generation on, so a write scheduled before it drops itself. The account's past thread searches, the time zones it was
 * asked about and the workflow steps it had not chosen between go with them: kept on this device for the same account.
 */
export const dropStoredDrafts = (userId?: string): void => {
    dropRecentSearches(userId);
    dropTravelMemory(userId);
    dropHeldDrafts(userId);

    // Each stored draft is one entry, `neore-draft:<userId>:<owner>` (`stored-drafts.ts`).
    const prefix = userId === undefined ? "neore-draft:" : `neore-draft:${userId}:`;

    cleared.push(prefix);

    try {
        for (const key of Object.keys(globalThis.localStorage)) {
            if (key.startsWith(prefix)) {
                globalThis.localStorage.removeItem(key);
            }
        }
    } catch {
        // Blocked storage holds nothing to remove.
    }

    // After the removal, which frees the space it needs, and on its own: a full storage never keeps the drafts in place.
    try {
        // Other tabs of the account read it before their next write (`draftClearMarks`): their drafts must not come back either.
        globalThis.localStorage.setItem(`${CLEARED_KEY_PREFIX}${userId ?? ALL_ACCOUNTS}`, `${Date.now()}:${Math.random().toString(36).slice(2)}`);
    } catch {
        // Blocked or full: the other tabs forget the account when their own sign-out runs.
    }
};

/** The thread ids that have a parked draft, so a row or a pane header can show the mark. Replaced on each sync, never mutated. */
export const useParkedDraftStore = create<{ threadIds: ReadonlySet<string> }>()(() => {
    return { threadIds: new Set<string>() };
});

/**
 * The chats whose stored draft has had its chance to come back into the live composer (`use-stored-drafts.ts`), or that keep none.
 * Text put in a composer from elsewhere (`composer-prefill.ts`) waits for its chat here: a composer with content takes no stored
 * draft. `restoreAfterSendFor` names the live chat while an untouched prefilled message of it is sending: that chat's draft comes
 * back when the send ends (`stored-drafts.ts`), so text for that chat waits for it too; text for any other chat does not. Replaced
 * on each change, never mutated.
 */
export const useBoundDraftStore = create<{ awaiting: ReadonlySet<string>; owners: ReadonlySet<string>; restoreAfterSendFor: string | undefined }>()(() => {
    return { awaiting: new Set<string>(), owners: new Set<string>(), restoreAfterSendFor: undefined };
});

/** `owner`'s stored draft is due back once the send ends, or (`undefined`) that restore has had its chance. */
export const setRestoreAfterSend = (owner: string | undefined): void => {
    if (useBoundDraftStore.getState().restoreAfterSendFor !== owner) {
        useBoundDraftStore.setState({ restoreAfterSendFor: owner });
    }
};

/** Whether `owner`'s composer is still to have its stored draft back: content put in its draft first would keep it out. */
export const awaitsStoredDraft = (owner: string): boolean => useBoundDraftStore.getState().awaiting.has(owner);

export const awaitDraftRestore = (owner: string): void => {
    if (!awaitsStoredDraft(owner)) {
        useBoundDraftStore.setState(({ awaiting }) => {
            return { awaiting: new Set(awaiting).add(owner) };
        });
    }
};

const withoutOwner = (owners: ReadonlySet<string>, owner: string): Set<string> => {
    const next = new Set(owners);

    next.delete(owner);

    return next;
};

/** `owner`'s composer went before its stored draft came back: nothing is left to wait for. */
export const abandonDraftRestore = (owner: string): void => {
    if (awaitsStoredDraft(owner)) {
        useBoundDraftStore.setState(({ awaiting }) => {
            return { awaiting: withoutOwner(awaiting, owner) };
        });
    }
};

/** Marks `owner`'s draft as settled, or no longer (its binding went away). */
export const setDraftBound = (owner: string, bound: boolean): void => {
    const { awaiting, owners } = useBoundDraftStore.getState();
    // The wait ends in the same write that binds: a subscriber never sees the one without the other.
    const settles = bound && awaiting.has(owner);

    if (owners.has(owner) === bound && !settles) {
        return;
    }

    useBoundDraftStore.setState({
        ...(settles && { awaiting: withoutOwner(awaiting, owner) }),
        owners: bound ? new Set(owners).add(owner) : withoutOwner(owners, owner),
    });
};

/**
 * Whether the split view is on the page. Only then is the focused pane's composer the live one of its chat: on `/chat` with
 * the preference on, the composer is the new-chat composer, and its text belongs to no pane.
 */
export const useSplitViewMountedStore = create<{ mounted: boolean }>()(() => {
    return { mounted: false };
});

export const setSplitViewMounted = (mounted: boolean): void => {
    useSplitViewMountedStore.setState({ mounted });
};

// Rows select a boolean from the set, so a fresh set that says the same thing re-renders nobody.
const syncParked = (): void => {
    useParkedDraftStore.setState({ threadIds: new Set(drafts.keys()) });
};

/** Parks a draft. A draft with nothing in it is forgotten. */
export const saveComposerDraft = (threadId: string, draft: Partial<ComposerDraft>): void => {
    const { attachedReferences = [], composerAttachments = [], composerDraftFrom, composerIsTyped, composerText = "" } = draft;

    if (composerText === "" && composerAttachments.length === 0 && attachedReferences.length === 0) {
        drafts.delete(threadId);
    } else {
        drafts.set(threadId, {
            attachedReferences,
            composerAttachments,
            ...(composerDraftFrom !== undefined && { composerDraftFrom }),
            ...(composerIsTyped === true && { composerIsTyped }),
            composerText,
        });
    }

    syncParked();
};

/** The thread's parked draft, removed on the way out; empty when there is none. */
export const takeComposerDraftState = (threadId: string): ComposerDraft => {
    const draft = drafts.get(threadId) ?? { attachedReferences: [], composerAttachments: [], composerText: "" };

    drafts.delete(threadId);
    syncParked();

    return draft;
};

const sessionSwitchListeners = new Set<(phase: "after" | "before") => void>();

/**
 * Runs `listener` when an account switch starts (`"before"`: nothing is gone yet, the switch may still fail) and when it is through or a
 * session ended (`"after"`). Returns the way to stop.
 */
export const onSessionSwitchClear = (listener: (phase: "after" | "before") => void): (() => void) => {
    sessionSwitchListeners.add(listener);

    return () => sessionSwitchListeners.delete(listener);
};

/** Clears what the listeners hold of the account that is going. */
const runSessionSwitchClear = (phase: "after" | "before"): void => {
    for (const listener of sessionSwitchListeners) {
        listener(phase);
    }
};

export const clearComposerDrafts = (userId?: string): void => {
    drafts.clear();
    parkedModels.clear();
    workerDrafts.clear();
    typedWorkerDrafts.clear();
    ownWorkerDrafts.clear();
    dropStoredDrafts(userId);
    // Last: what waited for a restore is told at once, and must find the account's generation moved on.
    useBoundDraftStore.setState({ awaiting: new Set<string>() });
    syncParked();
    // A session that ended (expiry, revocation, sign-out) takes the tab titles read for its chats with it, as a switch does.
    runSessionSwitchClear("after");
};

/**
 * An account switch's drafts: the departing account's go once the switch has gone through, so a failed one keeps the in-memory
 * ones. When its session was not read, whose stored drafts are whose cannot be told: every account's go as the switch starts, as
 * on a sign-out that cannot read who signs out (the next account's included, never the departing one's left behind).
 */
export const clearDraftsForSessionSwitch = (phase: "after" | "before", departingUserId: string | undefined): void => {
    // What other split-view state keeps of the departing account (tab titles read for its chats) goes with it once the switch is through;
    // as it starts, the listeners only retire what must not outlive it (a toast), since a failed switch keeps the same account.
    runSessionSwitchClear(phase);

    if (phase === "before") {
        if (departingUserId === undefined) {
            dropStoredDrafts();
        }

        return;
    }

    // "" removes no stored drafts: an unknown departing account's were removed before the switch.
    clearComposerDrafts(departingUserId ?? "");
};

/**
 * The clears so far; with `userId`, those that removed its drafts. A write-back captures it when it starts and drops itself when
 * the value has moved on.
 */
export const draftGeneration = (userId?: string): number =>
    userId === undefined ? cleared.length : cleared.filter((prefix) => `neore-draft:${userId}:`.startsWith(prefix)).length;

/** A worker's unsent message, kept while its composer is not shown. Empty text is forgotten. `isTyped`: the person typed all of it. */
export const saveWorkerDraft = (workerId: string, text: string, isTyped = false, isOwn = isTyped): void => {
    if (isOwn && text !== "") {
        ownWorkerDrafts.add(workerId);
    } else {
        ownWorkerDrafts.delete(workerId);
    }

    if (isTyped && text !== "") {
        typedWorkerDrafts.add(workerId);
    } else {
        typedWorkerDrafts.delete(workerId);
    }

    if (text === "") {
        workerDrafts.delete(workerId);
    } else {
        workerDrafts.set(workerId, text);
    }
};

export const peekWorkerDraft = (workerId: string): string | undefined => workerDrafts.get(workerId);

export const isWorkerDraftOwn = (workerId: string): boolean => ownWorkerDrafts.has(workerId);

export const isWorkerDraftTyped = (workerId: string): boolean => typedWorkerDrafts.has(workerId);

/** The thread's parked draft, left in place. */
export const peekComposerDraft = (threadId: string): ComposerDraft | undefined => drafts.get(threadId);

export const hasDraftContent = (draft: Partial<ComposerDraft> | undefined): boolean =>
    draft !== undefined && ((draft.composerText ?? "") !== "" || (draft.composerAttachments?.length ?? 0) > 0 || (draft.attachedReferences?.length ?? 0) > 0);

/**
 * Patches an attachment that is not in the live composer because its chat's draft was parked while it uploaded.
 * Returns whether a parked draft held it.
 */
export const updateParkedAttachment = (id: string, updates: Partial<PendingAttachment>): boolean => {
    for (const [threadId, draft] of drafts) {
        if (draft.composerAttachments.some((a) => a.id === id)) {
            drafts.set(threadId, { ...draft, composerAttachments: draft.composerAttachments.map((a) => (a.id === id ? { ...a, ...updates } : a)) });
            // So the stored copy picks up the finished upload.
            syncParked();

            return true;
        }
    }

    return false;
};

const parkedListeners = new Set<() => void>();

/** Told whenever a chat's parked model state is set, taken or pruned: what holds a queued message back on it may have changed. */
export const subscribeParkedModelStates = (listener: () => void): (() => void) => {
    parkedListeners.add(listener);

    return () => {
        parkedListeners.delete(listener);
    };
};

const announceParked = (): void => {
    for (const listener of parkedListeners) {
        listener();
    }
};

export const saveParkedModelState = (threadId: string, state: ParkedModelState): void => {
    parkedModels.set(threadId, state);
    announceParked();
};

export const peekParkedModelState = (threadId: string): ParkedModelState | undefined => parkedModels.get(threadId);

/** The thread's parked model state, removed on the way out. */
export const takeParkedModelState = (threadId: string): ParkedModelState | undefined => {
    const state = parkedModels.get(threadId);

    parkedModels.delete(threadId);

    if (state !== undefined) {
        announceParked();
    }

    return state;
};

/**
 * Forgets the model state of every chat that is neither in `keep` (an open pane) nor has a parked draft. A closed chat's draft can
 * still be reopened, and its unsent model choices come back with it.
 */
export const pruneParkedModelStates = (keep: ReadonlyArray<string>): void => {
    let pruned = false;

    for (const threadId of parkedModels.keys()) {
        if (keep.includes(threadId) || drafts.has(threadId)) {
            continue;
        }

        parkedModels.delete(threadId);
        pruned = true;
    }

    if (pruned) {
        announceParked();
    }
};
