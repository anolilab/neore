import { secretSpans } from "@neore/ai/utils";
import type { DraftFrom } from "@neore/backend/not-typed-text";
import { parseNotTypedDraft } from "@neore/backend/not-typed-text";

import type { ReferenceSelection } from "@/features/chat/components/reference-picker/types";
import type { ComposerAddition, PendingAttachment } from "@/features/chat/core/stores/chat-ui-store";
import { draftWithAddition, useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { fromStoredAttachment, toStoredAttachment } from "@/features/chat/core/stores/prompt-queue-store";
import { isPageNote } from "@/features/chat/core/utils/page-note";
import type { StoredAttachment } from "@/features/chat/core/utils/prompt-queue";
import { isVoiceNote } from "@/features/chat/core/utils/voice-note";

import type { ComposerDraft } from "./composer-drafts";
import {
    draftClearMarks,
    draftGeneration,
    draftOwnership,
    hasDraftContent,
    peekComposerDraft,
    pruneClearMarkers,
    saveComposerDraft,
    setRestoreAfterSend,
    takeComposerDraftState,
    useParkedDraftStore,
    useSplitViewMountedStore,
} from "./composer-drafts";

/**
 * Unsent drafts in `localStorage`, so a reload, a crash or an app update does not lose them. Loaded lazily (see
 * `use-stored-drafts.ts`): the first paint never waits for it.
 *
 * Each draft is its own entry, `neore-draft:<userId>:<owner>` (owner: a chat id, or "new" for the new-chat composer), holding
 * `{ v: draft, t: savedAt, w: writeId }`. A write touches only the entries of drafts that changed on this page, and a draft
 * sent or emptied here is removed only while its entry still carries this page's last write id: another tab's entry is never
 * removed or rewritten unless edited here. Two tabs editing the same chat are last-write-wins. Reads look only at the current
 * account's entries; sign-out and an account switch remove only the departing account's (`dropStoredDrafts`), or every
 * account's when a sign-out cannot tell whose. What is kept is the text, its not-typed mark (`o`, `core/utils/draft-origin.ts`), attachments that finished uploading (by file id, never
 * their bytes) and references with a web URL (never a `blob:` or `data:` one; a signed one past its expiry is dropped on read).
 * Every storage access is guarded: a failure only means the draft is not kept.
 */

export const DRAFT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const MAX_STORED_DRAFTS = 50;
export const DRAFT_WRITE_DELAY_MS = 400;
/** The longest text a stored draft keeps: a longer one (a log, a file's contents) is not kept, so one draft never fills the origin's storage. */
export const MAX_STORED_DRAFT_CHARS = 100_000;
export const NEW_CHAT_DRAFT_KEY = "new";
/** How far ahead of this clock a saved time may be (another device's clock, a correction): later ones are unreadable. */
export const DRAFT_CLOCK_SKEW_MS = 24 * 60 * 60 * 1000;

export interface StoredDraft {
    a?: StoredAttachment[];
    /** Text in it the owner did not type came from here (`composerDraftFrom`). */
    o?: DraftFrom;
    /** A coding agent's or a worker's box: nothing but what the person typed, and commands they picked, is in it. */
    p?: true;
    r?: ReferenceSelection[];
    t: string;
}

interface Entry {
    t: number;
    v: StoredDraft;
    w: string;
}

type Content = Pick<ComposerDraft, "attachedReferences" | "composerAttachments" | "composerDraftFrom" | "composerText">;

const storage = (): Storage | undefined => {
    try {
        return globalThis.localStorage ?? undefined;
    } catch {
        return undefined;
    }
};

const remove = (key: string): void => {
    try {
        storage()?.removeItem(key);
    } catch {
        // Blocked storage holds nothing to remove.
    }
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const WEB_URL = /^https?:\/\//u;

const isWebUrl = (url: unknown): url is string => typeof url === "string" && url.length <= 4096 && WEB_URL.test(url);

const isReference = (value: unknown): value is ReferenceSelection =>
    isRecord(value) && typeof value.id === "string" && typeof value.mimeType === "string" && isWebUrl(value.url);

const UNIX_SECONDS = /^\d+$/u;

/** A signed URL past its `exp` (unix seconds): vault references are signed for hours, so one saved yesterday can no longer be shown or sent. */
const hasExpired = (url: string, now: number): boolean => {
    try {
        const exp = new URL(url).searchParams.get("exp");

        return exp !== null && UNIX_SECONDS.test(exp) && Number(exp) * 1000 <= now;
    } catch {
        return false;
    }
};

const isAttachment = (value: unknown): value is StoredAttachment =>
    isRecord(value) &&
    typeof value.fileId === "string" &&
    value.fileId !== "" &&
    typeof value.name === "string" &&
    typeof value.size === "number" &&
    (value.pageNote === undefined || isPageNote(value.pageNote)) &&
    (value.voiceNote === undefined || isVoiceNote(value.voiceNote)) &&
    ["document", "file", "image"].includes(value.kind as string);

const DRAFT_KEY_PREFIX = "neore-draft:";

/** The record preview builds kept every draft in. Removed, never read. */
export const LEGACY_DRAFTS_KEY = "neore:composer-drafts:v1";

/** The `localStorage` keys that start with `prefix`; none when storage is blocked. */
const draftKeys = (prefix: string): string[] => {
    try {
        return Object.keys(globalThis.localStorage).filter((key) => key.startsWith(prefix));
    } catch {
        return [];
    }
};

const draftKeyPrefix = (userId: string): string => `${DRAFT_KEY_PREFIX}${userId}:`;

export const draftKey = (userId: string, owner: string): string => `${draftKeyPrefix(userId)}${owner}`;

/** The entry under `key`; undefined when missing, expired, corrupt, empty or unreadable. */
const readEntry = (key: string, now = Date.now()): Entry | undefined => {
    try {
        const parsed: unknown = JSON.parse(storage()?.getItem(key) ?? "null");

        if (
            !isRecord(parsed) ||
            !isRecord(parsed.v) ||
            typeof parsed.v.t !== "string" ||
            typeof parsed.t !== "number" ||
            !Number.isFinite(parsed.t) ||
            parsed.t < now - DRAFT_TTL_MS ||
            parsed.t > now + DRAFT_CLOCK_SKEW_MS ||
            typeof parsed.w !== "string"
        ) {
            return undefined;
        }

        const a = Array.isArray(parsed.v.a) ? parsed.v.a.filter(isAttachment) : [];
        // An expired reference is dropped, not restored: the rest of the draft comes back, and the image is picked again.
        const r = Array.isArray(parsed.v.r) ? parsed.v.r.filter((value) => isReference(value) && !hasExpired(value.url, now)) : [];

        // An unknown mark still marks: the draft is not read as typed because its mark is unreadable.
        const mark = parseNotTypedDraft(parsed.v.o);
        const o = mark === null ? "promptLink" : mark;

        return parsed.v.t === "" && a.length === 0 && r.length === 0
            ? undefined
            : { t: parsed.t, v: { a, ...(o !== undefined && { o }), ...(parsed.v.p === true && { p: true as const }), r, t: parsed.v.t }, w: parsed.w };
    } catch {
        return undefined;
    }
};

/** Removes the expired and unreadable entries under `prefix`, and each account's beyond its {@link MAX_STORED_DRAFTS} newest. */
const prune = (prefix: string, now = Date.now()): void => {
    const byAccount = new Map<string, [string, Entry][]>();

    for (const key of draftKeys(prefix)) {
        const entry = readEntry(key, now);

        if (entry) {
            const account = key.slice(0, key.lastIndexOf(":"));

            byAccount.set(account, [...(byAccount.get(account) ?? []), [key, entry]]);
        } else {
            remove(key);
        }
    }

    for (const entries of byAccount.values()) {
        const overCap = entries.toSorted(([, left], [, right]) => right.t - left.t).slice(MAX_STORED_DRAFTS);

        for (const [key, { w }] of overCap) {
            // Another tab may have saved this draft since it was read: its newer write is not this cleanup's to remove.
            if (readEntry(key, now)?.w === w) {
                remove(key);
            }
        }
    }
};

const newWriteId = (): string =>
    typeof globalThis.crypto?.randomUUID === "function" ? globalThis.crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

const toStoredDraft = (content: Partial<Content> | undefined): StoredDraft | undefined => {
    if (!hasDraftContent(content)) {
        return undefined;
    }

    const a = (content?.composerAttachments ?? [])
        .map((attachment: PendingAttachment) => toStoredAttachment(attachment))
        .filter((stored) => stored !== undefined);
    const r = (content?.attachedReferences ?? []).filter(isReference);
    const t = content?.composerText ?? "";

    // Not kept at all: an entry this page wrote for it earlier is removed, so a shorter, stale copy does not come back.
    if (t.length > MAX_STORED_DRAFT_CHARS) {
        return undefined;
    }

    const o = content?.composerDraftFrom;

    return t === "" && a.length === 0 && r.length === 0 ? undefined : { a, ...(o !== undefined && { o }), r, t };
};

/**
 * The chat the live composer belongs to: the last one whose composer mounted (or whose pane took focus). It keeps it after an
 * unmount (the text stays). `generation` is the clears of stored drafts when it was made: after a sign-out or an account switch
 * nothing is written for it.
 */
interface Binding {
    generation: number;
    /** The clear markers when it was made (`draftClearMarks`): a clear another tab marks after it forgets it too. */
    marks: string[];
    owner: string;
    userId: string;
}

const state = {
    /** Set while this module adds to the composer: that is no edit of the person's. */
    adding: false,
    binding: undefined as Binding | undefined,

    /**
     * Set when the composer's content came along from another chat or account (single view keeps the text when you move on):
     * it stays `carriedFrom`'s draft until it is edited here (none after an account switch).
     */
    carried: false,
    carriedFrom: undefined as string | undefined,
    /** Chats seen locked this page load, until they bind unlocked: none of their drafts is stored. */
    locked: new Set<string>(),
    /** Chats whose live draft was edited here since the last write. */
    edited: new Set<string>(),
    /** What this page last wrote or restored, by chat: unchanged content is not written again, and only this write is removed. */
    mine: new Map<string, { content: string; w: string }>(),
    /** The composer holds a route's prefilled message nobody edited: it is no chat's draft, and the chat's stored one stays. */
    prefill: false,
    /** An untouched prefilled message is being sent: the chat's draft comes back when the send ends. */
    prefillSending: false,

    /**
     * Untouched prefilled messages parked with their pane (focus moved away), by chat: no chat's draft, so they are not written over
     * the chat's saved one, and they are a prefill again once their pane has focus.
     */
    parkedPrefills: new Map<string, string>(),

    /**
     * Set while the composer that owned the binding is unmounted (`releaseStoredDrafts`), to the chat its text was stored under:
     * nothing the shared composer gets meanwhile is stored, and that chat's entry stays.
     */
    released: undefined as string | undefined,
    /** Whether the composer that owned the binding is unmounted; `released` alone cannot say so, as it may name no chat. */
    isReleased: false,
    started: false,
    timer: undefined as ReturnType<typeof setTimeout> | undefined,
};

/** This page's drafts now: the parked ones and the live composer under its owner, without locked chats. */
const snapshot = (owner: string): Map<string, StoredDraft> => {
    const drafts = new Map<string, StoredDraft>();

    for (const threadId of useParkedDraftStore.getState().threadIds) {
        const parked = peekComposerDraft(threadId);
        const draft = parked?.composerText === state.parkedPrefills.get(threadId) ? undefined : toStoredDraft(parked);

        if (draft) {
            drafts.set(threadId, draft);
        }
    }

    // Carried text stays its first chat's; an untouched prefill is no chat's.
    const liveOwner = state.carried ? state.carriedFrom : owner;
    const live = state.prefill || state.isReleased ? undefined : toStoredDraft(useChatUIStore.getState());

    // An empty composer does not hide the chat's parked draft: focus moving to another pane parks it, then empties the composer.
    if (live && liveOwner !== undefined) {
        drafts.set(liveOwner, live);
    }

    for (const threadId of state.locked) {
        drafts.delete(threadId);
    }

    return drafts;
};

/**
 * After a sign-out or an account switch what this page wrote is gone, and the old account's draft must not come back. Nothing is
 * written until a composer binds again, and what the composer still holds is not stored until it is edited. Only a clear of the
 * binding's own account counts: the next account's composer may bind before the switch drops the departing account's drafts.
 */
const forgetIfCleared = (): void => {
    // A marker that is gone (pruned once old) is no new clear; only one written since the binding is.
    const marks = state.binding ? draftClearMarks(state.binding.userId) : [];

    if (
        !state.binding ||
        (draftGeneration(state.binding.userId) === state.binding.generation &&
            marks.every((mark, index) => mark === "" || mark === state.binding?.marks[index]))
    ) {
        return;
    }

    clearTimeout(state.timer);
    state.timer = undefined;
    state.binding = undefined;
    state.carried = true;
    state.carriedFrom = undefined;
    state.edited.clear();
    state.mine.clear();
};

/** Writes this page's drafts now, if a write is pending. */
export const flushStoredDrafts = (): void => {
    forgetIfCleared();

    const { binding, timer } = state;

    clearTimeout(timer);
    state.timer = undefined;

    if (timer === undefined || !binding) {
        return;
    }

    const current = snapshot(binding.owner);

    for (const [owner, { w }] of state.mine) {
        if (current.has(owner) || owner === state.released) {
            continue;
        }

        const key = draftKey(binding.userId, owner);

        // Sent or emptied here. An entry another tab wrote since is that tab's draft: it stays.
        if (readEntry(key)?.w === w) {
            remove(key);
        }

        state.mine.delete(owner);
    }

    const now = Date.now();
    // Whether an entry this page had not written before was added: only then can the account go over its cap.
    let added = false;

    for (const [owner, draft] of current) {
        const content = JSON.stringify(draft);
        const key = draftKey(binding.userId, owner);

        const mine = state.mine.get(owner);

        // Unchanged since this page wrote it: an entry another tab wrote since stays. Edited here and back to the same text, it is
        // this tab's latest draft: written again when another tab has written the entry since.
        if (mine?.content !== content || (state.edited.has(owner) && readEntry(key)?.w !== mine.w)) {
            const w = newWriteId();
            const store = storage();

            // Storage out of reach is no write: the next flush tries again (an emptied content never matches a draft's).
            if (store === undefined) {
                if (mine) {
                    state.mine.set(owner, { ...mine, content: "" });
                }

                continue;
            }

            try {
                store.setItem(key, JSON.stringify({ t: now, v: draft, w }));
                added ||= mine === undefined;
                state.mine.set(owner, { content, w });
            } catch {
                // Full: this chat's older entry from this page must not come back stale on a reload.
                if (readEntry(key)?.w === state.mine.get(owner)?.w) {
                    remove(key);
                }

                state.mine.delete(owner);
            }
        }
    }

    state.edited.clear();

    // Not on every typing pause: the cleanup parses every stored draft of the account. Expired ones go on the first use after a load.
    if (added) {
        prune(draftKeyPrefix(binding.userId), now);
    }
};

const schedule = (): void => {
    clearTimeout(state.timer);
    state.timer = setTimeout(() => {
        // Not `flushStoredDrafts` directly: it returns early without a timer.
        flushStoredDrafts();
    }, DRAFT_WRITE_DELAY_MS);
};

/** Focus moved to `owner`'s pane: the parked drafts are written now, and the live composer is that pane's from here on. */
const handOver = (owner: string | undefined): void => {
    schedule();
    flushStoredDrafts();

    if (state.binding && owner !== undefined) {
        state.binding = { ...state.binding, owner };
        // The outgoing pane's composer is parked: what comes back into the live one is `owner`'s, not text without a chat (a
        // release by the unmounting pane) nor carried from the outgoing one.
        state.released = undefined;
        state.isReleased = false;
        state.carried = false;
        state.carriedFrom = undefined;
    }
};

/** Once per page load, on first use: the old single record, expired entries and drafts over the cap go. */
const start = (): void => {
    if (state.started) {
        return;
    }

    state.started = true;
    remove(LEGACY_DRAFTS_KEY);
    prune(DRAFT_KEY_PREFIX);
    pruneClearMarkers(DRAFT_TTL_MS);
    draftOwnership.handOver = handOver;
};

/** Removes a locked chat's stored draft now, from any account, and stores none for it until it binds unlocked (`LockedChatGate`). */
export const lockStoredDraft = (owner: string): void => {
    start();
    state.locked.add(owner);
    state.mine.delete(owner);

    for (const key of draftKeys(DRAFT_KEY_PREFIX)) {
        if (key.endsWith(`:${owner}`)) {
            remove(key);
        }
    }
};

/** A stored draft as the composer holds one; an empty one for none. */
const contentOf = (stored: StoredDraft | undefined): Content => {
    return {
        attachedReferences: stored?.r ?? [],
        composerAttachments: (stored?.a ?? []).map((attachment, index) => fromStoredAttachment(attachment, index)),
        composerDraftFrom: stored?.o,
        composerText: stored?.t ?? "",
    };
};

/** Fills an empty composer with `owner`'s stored draft, unless the chat has one parked in split view (which is the newer). */
const restore = (owner: string, userId: string): void => {
    const ui = useChatUIStore.getState();
    const entry = readEntry(draftKey(userId, owner));

    if (entry && !hasDraftContent(ui) && !hasDraftContent(peekComposerDraft(owner))) {
        ui.restoreComposer(contentOf(entry.v));
        // Restored here: sent or emptied before the next write, it is removed.
        state.mine.set(owner, { content: JSON.stringify(entry.v), w: entry.w });
    }
};

/** Writes `content` as `owner`'s saved draft now, and records it as restored: unchanged, it is not written again. */
const writeDraft = (userId: string, owner: string, content: Content): void => {
    const draft = toStoredDraft(content);
    const store = storage();

    if (!draft || !store || state.locked.has(owner)) {
        return;
    }

    const w = newWriteId();

    try {
        store.setItem(draftKey(userId, owner), JSON.stringify({ t: Date.now(), v: draft, w }));
        state.mine.set(owner, { content: JSON.stringify(draft), w });
    } catch {
        // Full: the copy in memory stays, and the next write tries again.
    }
};

/** Whether what the shared composer holds is `owner`'s draft: its own, carried on to another chat, or left by a composer that went. */
const composerHoldsDraftOf = (userId: string, owner: string): boolean => {
    if (state.binding?.userId !== userId || state.prefill) {
        return false;
    }

    if (state.carried) {
        return state.carriedFrom === owner;
    }

    return state.isReleased ? state.released === owner && hasDraftContent(useChatUIStore.getState()) : state.binding.owner === owner;
};

/**
 * Adds to the shared composer when it holds `owner`'s draft without being surely that chat's (`holdsComposerOf`): parked behind
 * it instead, the addition would stay hidden and the composer's older text be written over it. False when it holds no such draft.
 */
export const addToShownDraft = (userId: string, owner: string, addition: ComposerAddition): boolean => {
    forgetIfCleared();

    if (!composerHoldsDraftOf(userId, owner)) {
        return false;
    }

    state.adding = true;
    useChatUIStore.getState().appendComposer(addition);
    state.adding = false;
    // Now, not on the next write: nothing is written for a composer that went.
    writeDraft(userId, owner, useChatUIStore.getState());

    return true;
};

/**
 * Adds to the draft of a chat this page has none parked for: the saved one is read, added to, parked and written back in one
 * step. Parked on its own, the addition would be written over the saved draft (`snapshot`); read now, another tab's newer save
 * is added to rather than replaced.
 */
export const addToStoredDraft = (userId: string, owner: string, addition: ComposerAddition): void => {
    // A draft sent or emptied here leaves storage first, so it is not read back.
    flushStoredDrafts();

    const saved = contentOf(readEntry(draftKey(userId, owner))?.v);
    const merged = { ...saved, ...draftWithAddition(saved, addition) };

    saveComposerDraft(owner, merged);
    // At once: an unchanged parked copy is not written again over what another tab saves later.
    writeDraft(userId, owner, merged);
};

/**
 * Removes the new chat's draft once its text was sent by something that went on after the person had left for another chat. Only while it is still that text
 * and nothing else: words or files added since are another message. The composer may still show it there, since single view keeps the text when one moves on.
 */
export const removeSentNewChatDraft = (userId: string, sentText: string): void => {
    // What is typed now is judged, not what was saved before it.
    flushStoredDrafts();

    const isSent = (draft: Partial<Content> | undefined): boolean =>
        draft?.composerText === sentText && (draft.composerAttachments?.length ?? 0) === 0 && (draft.attachedReferences?.length ?? 0) === 0;
    const isPrefill = state.prefill && draftOwnership.prefill === sentText;

    if ((isPrefill || composerHoldsDraftOf(userId, NEW_CHAT_DRAFT_KEY)) && isSent(useChatUIStore.getState())) {
        useChatUIStore.getState().clearComposer();
    }

    if (isSent(peekComposerDraft(NEW_CHAT_DRAFT_KEY))) {
        takeComposerDraftState(NEW_CHAT_DRAFT_KEY);
    }

    const key = draftKey(userId, NEW_CHAT_DRAFT_KEY);

    if (isSent(contentOf(readEntry(key)?.v))) {
        remove(key);
        state.mine.delete(NEW_CHAT_DRAFT_KEY);
    }
};

/** A route's message is in the composer: the chat it lands on keeps its stored draft, which is not this page's to remove. */
const holdPrefill = (owner: string | undefined): void => {
    // Text carried from another chat that the prefill replaced is still that chat's stored draft: no longer this page's to remove.
    if (state.carried && state.carriedFrom !== undefined) {
        state.mine.delete(state.carriedFrom);
    }

    state.prefill = true;
    state.carried = false;

    if (owner !== undefined) {
        state.mine.delete(owner);
    }
};

const onPageHide = (): void => {
    flushStoredDrafts();
};

const onVisibilityChange = (): void => {
    if (document.visibilityState === "hidden") {
        flushStoredDrafts();
    }
};

const listening = { stop: undefined as (() => void) | undefined };

const listen = (): void => {
    if (listening.stop) {
        return;
    }

    const stopComposer = useChatUIStore.subscribe((next, previous) => {
        // The send of an untouched prefilled message ended: the chat's own draft comes back now, unless the failed send's text
        // came back first (it matched the prefill again, so it is held as one).
        if (state.prefillSending && previous.isSubmitting && !next.isSubmitting) {
            state.prefillSending = false;

            if (!state.prefill) {
                draftOwnership.prefill = undefined;

                if (state.binding && !hasDraftContent(next)) {
                    restore(state.binding.owner, state.binding.userId);
                }
            }

            // Only now: a prompt held back meanwhile (`composer-prefill.ts`) joins the restored draft instead of keeping it out.
            setRestoreAfterSend(undefined);
        }

        if (
            next.composerText === previous.composerText &&
            next.composerAttachments === previous.composerAttachments &&
            next.attachedReferences === previous.attachedReferences &&
            // The mark is set just after its text: written with it, but no edit on its own.
            next.composerDraftFrom === previous.composerDraftFrom
        ) {
            return;
        }

        // Added for the chat whose draft the composer holds (`addToShownDraft`): whose draft it is stays.
        if (state.adding) {
            schedule();

            return;
        }

        const previousIds = previous.composerAttachments.map((attachment) => attachment.id).join(",");

        // Edited here: the content is this chat's draft now. An upload finishing changes no id, and is no edit.
        if (
            next.composerText !== previous.composerText ||
            next.attachedReferences !== previous.attachedReferences ||
            next.composerAttachments.map((attachment) => attachment.id).join(",") !== previousIds
        ) {
            const { binding } = state;

            if (state.isReleased) {
                // Edited with no chat's composer on the page: no chat's draft. The released chat's entry stays its draft, and is no
                // longer this page's to remove.
                if (state.released !== undefined) {
                    state.mine.delete(state.released);
                }

                state.carried = true;
                state.carriedFrom = undefined;
            } else if (
                next.composerText !== "" &&
                (next.composerText === draftOwnership.prefill || (binding && next.composerText === state.parkedPrefills.get(binding.owner)))
            ) {
                // A prefill, or one parked untouched with its pane coming back with focus.
                draftOwnership.prefill = next.composerText;

                if (binding) {
                    state.parkedPrefills.delete(binding.owner);
                }

                holdPrefill(binding?.owner);
            } else {
                const emptied = state.prefill && !hasDraftContent(next);

                // Parked with its pane, not sent or cleared: it stays no chat's draft there.
                if (emptied && binding && draftOwnership.prefill !== undefined && peekComposerDraft(binding.owner)?.composerText === draftOwnership.prefill) {
                    state.parkedPrefills.set(binding.owner, draftOwnership.prefill);
                }

                state.prefill = false;
                state.carried = false;

                if (binding) {
                    state.edited.add(binding.owner);
                }

                if (emptied && next.isSubmitting) {
                    // Sent: a failed send hands the text back, and it must stay the prefill, not overwrite the chat's draft. The
                    // draft comes back once the send ends (above).
                    state.prefillSending = true;
                    setRestoreAfterSend(binding?.owner);
                } else {
                    draftOwnership.prefill = undefined;

                    // The prefilled message was cleared: the chat's own draft comes back.
                    if (emptied && binding) {
                        restore(binding.owner, binding.userId);
                    }
                }
            }
        }

        schedule();
    });
    const stopParked = useParkedDraftStore.subscribe(schedule);

    globalThis.addEventListener("pagehide", onPageHide);
    document.addEventListener("visibilitychange", onVisibilityChange);

    listening.stop = () => {
        stopComposer();
        stopParked();
        globalThis.removeEventListener("pagehide", onPageHide);
        document.removeEventListener("visibilitychange", onVisibilityChange);
        listening.stop = undefined;
    };
};

/**
 * Called when a chat's composer mounts: from now on the live composer is stored under `owner`. An empty composer gets the
 * chat's stored draft back. Text being typed is never replaced: `restoreComposer` does nothing to a composer with content.
 */
export const bindStoredDrafts = (owner: string, userId: string, locked: boolean): void => {
    start();
    // A pending write is the previous chat's state (a draft just emptied, say): it lands first, so it is not read back stale. After a
    // sign-out the previous binding is forgotten, pending write or not.
    flushStoredDrafts();

    // Before the first binding, the composer's text is the chat's whose composer showed with it (`use-stored-drafts.ts`); from
    // before a sign-out or an account switch, it is no account's.
    const { first } = draftOwnership;
    const previous = state.binding ?? (first && first.generation !== draftGeneration(first.userId) ? { owner: "", userId: "" } : first);
    const switchedUser = previous !== undefined && previous.userId !== userId;
    // Split view hands the composer over on every focus change (`handOverDraftOwnership`), so a pane's own text is never carried
    // there. The new-chat composer is no pane: its text that stays in the composer as split view opens is still its own.
    const moved = previous !== undefined && previous.owner !== owner && (!useSplitViewMountedStore.getState().mounted || previous.owner === NEW_CHAT_DRAFT_KEY);
    const ui = useChatUIStore.getState();

    if (switchedUser) {
        state.mine.clear();
    }

    state.prefill = false;
    state.released = undefined;
    state.isReleased = false;

    if (ui.composerText !== "" && ui.composerText === draftOwnership.prefill) {
        holdPrefill(owner);
    } else if (switchedUser || moved) {
        // In split view the composer is emptied and refilled with the focused pane's own draft, so nothing is carried there. Text
        // carried on through several chats is still the first one's.
        const from = state.carried ? state.carriedFrom : previous.owner;

        state.carried = hasDraftContent(ui) && (switchedUser || from !== owner);
        state.carriedFrom = switchedUser ? undefined : from;
    }

    state.binding = { generation: draftGeneration(userId), marks: draftClearMarks(userId), owner, userId };
    listen();

    if (locked) {
        lockStoredDraft(owner);
    } else {
        state.locked.delete(owner);
        restore(owner, userId);
    }

    // What changed before this module loaded, or under the chat the composer showed before, is written now.
    schedule();
};

/**
 * The composer of `owner` unmounted and no other took over yet (`useStoredDrafts`' cleanup): its pending write lands now, and
 * nothing the shared composer gets from here on is stored under `owner`. Its entry stays: it is the chat's draft. The binding
 * itself stays, so the next composer still sees where any text came from.
 */
export const releaseStoredDrafts = (owner: string): void => {
    if (state.binding?.owner !== owner) {
        return;
    }

    flushStoredDrafts();
    state.released = state.carried ? state.carriedFrom : owner;
    state.isReleased = true;
};

/**
 * A message box that holds its own text (the coding agent's) keeps it here, as the plain text it would send, under the same key,
 * entry and account as a chat's draft: the clears, the lock, the expiry and the cap are the same. It never keeps a text the secret
 * detector flags, since that box has no chip for a held secret.
 */
export interface BoxDraftBinding {
    generation: number;
    marks: string[];
    userId: string;
}

/** What this page wrote or read of each box draft, by key: an entry another tab wrote since is not this page's to remove. */
const boxMine = new Map<string, { content: string; w: string }>();

export const bindBoxDrafts = (userId: string): BoxDraftBinding => {
    start();

    return { generation: draftGeneration(userId), marks: draftClearMarks(userId), userId };
};

/** False once the account's drafts were cleared (here or in another tab) after the binding was made. */
const isBoxBindingLive = ({ generation, marks, userId }: BoxDraftBinding): boolean =>
    draftGeneration(userId) === generation && draftClearMarks(userId).every((mark, index) => mark === "" || mark === marks[index]);

/** What tells one stored box from another. */
const boxContent = (text: string, isOwn: boolean): string => `${isOwn ? "own" : ""}\u{1}${text}`;

/** The text stored for `owner`, if the binding is live and the chat is not locked. */
export const readBoxDraft = (binding: BoxDraftBinding, owner: string): { isOwn: boolean; text: string } | undefined => {
    if (!isBoxBindingLive(binding) || state.locked.has(owner)) {
        return undefined;
    }

    const key = draftKey(binding.userId, owner);
    const entry = readEntry(key);

    if (!entry || entry.v.t.trim() === "") {
        return undefined;
    }

    const isOwn = entry.v.p === true;

    boxMine.set(key, { content: boxContent(entry.v.t, isOwn), w: entry.w });

    return { isOwn, text: entry.v.t };
};

/** Stores `text` as `owner`'s draft, or removes this page's entry when there is nothing to keep (sent, emptied, too long, a secret). */
export const writeBoxDraft = (binding: BoxDraftBinding, owner: string, text: string, isOwn = false): void => {
    if (!isBoxBindingLive(binding)) {
        return;
    }

    const key = draftKey(binding.userId, owner);
    const mine = boxMine.get(key);
    const keeps = text.trim() !== "" && text.length <= MAX_STORED_DRAFT_CHARS && !state.locked.has(owner) && secretSpans(text).length === 0;

    if (!keeps) {
        if (mine && readEntry(key)?.w === mine.w) {
            remove(key);
        }

        boxMine.delete(key);

        return;
    }

    const store = storage();

    // Unchanged and still there: a clear since (sign-out) took the entry, so the same text is written again.
    if (store === undefined || (mine?.content === boxContent(text, isOwn) && readEntry(key)?.w === mine.w)) {
        return;
    }

    const w = newWriteId();

    try {
        store.setItem(key, JSON.stringify({ t: Date.now(), v: { a: [], ...(isOwn && { p: true as const }), r: [], t: text }, w }));
        boxMine.set(key, { content: boxContent(text, isOwn), w });

        if (mine === undefined) {
            prune(draftKeyPrefix(binding.userId));
        }
    } catch {
        // Full: the copy in memory stays.
        boxMine.delete(key);
    }
};

/** For tests: forgets this page's state and stops listening. */
export const resetStoredDraftsForTests = (): void => {
    clearTimeout(state.timer);
    state.timer = undefined;
    state.binding = undefined;
    state.carried = false;
    state.carriedFrom = undefined;
    state.edited.clear();
    state.locked.clear();
    state.mine.clear();
    boxMine.clear();
    state.prefill = false;
    state.prefillSending = false;
    setRestoreAfterSend(undefined);
    state.parkedPrefills.clear();
    state.released = undefined;
    state.isReleased = false;
    state.started = false;
    listening.stop?.();
};
