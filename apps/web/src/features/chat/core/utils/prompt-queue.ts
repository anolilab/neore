/**
 * Prompt queue — messages submitted while a turn is still streaming.
 *
 * Pure transitions; `prompt-queue-store.ts` holds one of these per thread.
 * The rules that matter:
 * - the queue drains ONE item per finished stream, in submission order;
 * - a manual stop pauses it (items stay visible, nothing auto-sends);
 * - a stream that ends in an error pauses it too, so one failure does not
 *   cascade into firing every queued prompt at a broken backend;
 * - a queue restored after a reload is always paused: nothing a user can no
 *   longer remember typing is sent without them asking for it. A message queued
 *   in this visit alone is sent while its chat is off screen
 *   (`thread/offscreen-queue-sender.tsx`). Its attachments
 *   come back by their uploaded file ids, never their bytes.
 * - a HELD prompt (`heldAt`) was sent by the person and is only waiting for its
 *   coding agent, so a pause does not keep it back, nor does a reload soon after.
 * - a STEERED prompt (`steer`) was handed to the running reply. It is
 *   withdrawn before it is sent (`chat_steering.withdrawSteer`): the reply may
 *   already have taken it, and then it is dropped instead.
 */

import { enabledModelOf } from "@neore/ai/models";
import { stripHiddenText } from "@neore/ai/utils";
import type { DraftFrom } from "@neore/backend/not-typed-text";
import { parseNotTypedDraft } from "@neore/backend/not-typed-text";
import { pullRequestOfLines } from "@neore/client-runtime";

import type { ReferenceSelection } from "@/features/chat/components/reference-picker/types";
import type { MediaRunOverrides } from "@/features/chat/core/context/send-message";
import type { SearchMode } from "@/features/chat/core/stores/model-store";
import type { PageNote } from "@/features/chat/core/utils/page-note";
import { pageNoteOf } from "@/features/chat/core/utils/page-note";
import type { VoiceNote } from "@/features/chat/core/utils/voice-note";
import { isVoiceNote } from "@/features/chat/core/utils/voice-note";
import { carriesFileQuote } from "@/features/chat/files/file-quote";

/**
 * What a queued message may carry in place of the composer's choice at the time it is sent. Absent means the message follows
 * the composer then, as a message queued without an edit always did.
 */
export interface QueuedOverrides {
    model?: string;
    searchMode?: SearchMode;
}

/** Every search mode, so storage can be read back as untrusted; `Record` keeps this list in step with `SearchMode`. */
const SEARCH_MODES: Record<SearchMode, true> = {
    academic: true,
    chat: true,
    code: true,
    crypto: true,
    github: true,
    reddit: true,
    spotify: true,
    stocks: true,
    web: true,
    x: true,
    youtube: true,
};

const isSearchMode = (value: unknown): value is SearchMode => typeof value === "string" && Object.hasOwn(SEARCH_MODES, value);

/** The editor offers enabled text models only, so a stored id that is no longer one (retired, disabled, malformed) is dropped and the send follows the chat's model. */
const readOverrides = (model: unknown, searchMode: unknown): QueuedOverrides => {
    return {
        ...(typeof model === "string" && enabledModelOf(model, { mode: "text" }) !== undefined && { model }),
        ...(isSearchMode(searchMode) && { searchMode }),
    };
};

export interface QueuedPrompt<A> {
    attachments: A[];
    /** The draft's not-typed mark when it was queued (`core/utils/draft-origin.ts`): its send carries it, also after an edit here. */
    draftFrom?: DraftFrom;
    /** Attachments that did not survive a reload: ones that had no uploaded file id to keep. */
    droppedAttachments?: number;

    /**
     * When the server last answered its send with "not yet" (the coding agent is opening its session, or the chat is moving): it was sent, so it goes by itself
     * once that is over, past a paused queue too. Kept across a reload within {@link HELD_FOR_MS}.
     */
    heldAt?: number;
    id: string;

    /**
     * The pull request whose lines it held when it was queued, empty when it named none. Strangers wrote those, and its send says so however the text was
     * edited since (`pull-request-lines.ts` in the client runtime).
     */
    linesOf?: string;

    /**
     * A media run from a gallery tile's preview dialog, queued behind a reply or an earlier run: it carries what it generates with (the tile's
     * own mode, model, references and settings), so it runs later exactly as configured, not as the composer then is. Mirrored to the tab's
     * storage with the rest of the item (it is small: a reference is an id, a type and a URL, and the server checks each on send), and read back
     * defensively. Never steered.
     */
    media?: MediaRunOverrides;
    /** The model chosen while editing it here; its send runs on this model, not the composer's. */
    model?: string;
    /** Nothing but what the person typed, and commands they picked, is in it. Stored, so a command that waits stays one over a reload. */
    own?: boolean;
    /** Reference images selected when the prompt was queued, so a later draft's picks do not replace them. */
    references?: ReferenceSelection[];
    /** The search mode chosen while editing it here; its send uses it instead of the composer's. */
    searchMode?: SearchMode;
    /** Sent into the running reply (`chat/steering.ts`): its id on that run's stream. */
    steer?: QueuedSteer;
    text: string;
    /** A send was made under its id whose answer may have been lost, so the turn running now may be its own. Kept across a reload. */
    tried?: boolean;
    /** The person typed all of it (`host/host-composer.tsx`): its send says so. Not stored, so one restored after a reload does not. */
    typed?: boolean;
}

/** How long after its last try a held message still goes by itself when the page is loaded again: well past the minutes an agent has to open, not another day. */
export const HELD_FOR_MS = 10 * 60_000;

export interface QueuedSteer {
    id: string;

    /**
     * `steerRun` has not answered yet. The chip holds its place in the queue from
     * the moment the text leaves the draft, but is neither sent nor withdrawn
     * until the call settles; not stored, so a reload leaves a plain steer that
     * the withdrawal reconciles by id.
     */
    pending?: boolean;
    streamId: string;
    /** Proposed for someone else's reply (`chat_teammate_steering.proposeSteer`): it waits for that reply's owner. */
    teammate?: boolean;
}

export interface PromptQueueState<A> {
    items: QueuedPrompt<A>[];
    paused: boolean;
}

export const EMPTY_PROMPT_QUEUE: PromptQueueState<never> = Object.freeze({ items: [], paused: false }) as PromptQueueState<never>;

/** A queued text is sent later, possibly after a reload, so no hidden character rides along (`@neore/ai/utils`). */
const withoutHidden = <A>(item: QueuedPrompt<A>): QueuedPrompt<A> => {
    const { text } = stripHiddenText(item.text);
    const linesOf = item.linesOf ?? pullRequestOfLines(text);

    return { ...item, ...(linesOf !== undefined && { linesOf }), text };
};

/** The text a person means by a message: hidden characters gone, then trimmed. Empty means there is nothing to send. */
export const cleanPromptText = (text: string): string => stripHiddenText(text).text.trim();

export const enqueuePrompt = <A>(state: PromptQueueState<A>, item: QueuedPrompt<A>): PromptQueueState<A> => {
    return { ...state, items: [...state.items, withoutHidden(item)] };
};

/** Ahead of everything already queued. */
export const prependPrompt = <A>(state: PromptQueueState<A>, item: QueuedPrompt<A>): PromptQueueState<A> => {
    return { ...state, items: [withoutHidden(item), ...state.items] };
};

/**
 * Replaces the text of a queued message in place, so it keeps its place. A changed text takes `newId`, and an unchanged one
 * keeps its id. A steered message is already in the running reply, so it cannot be edited here. Hidden characters go, as
 * on enqueue.
 *
 * `overrides` is the model and search mode the message should have after the edit, replacing what it had (a field left out
 * means the composer's choice at send time); left out altogether, they stay as they were. A changed model or mode alone is
 * a change too, and the message is a new one just the same: it ran under another choice, so a send already made for it
 * must not be mistaken for this one.
 */
export const editQueuedPrompt = <A>(state: PromptQueueState<A>, id: string, text: string, newId: string, overrides?: QueuedOverrides): PromptQueueState<A> => {
    return {
        ...state,
        items: state.items.map((item) => {
            // Text that is only hidden characters is no message: the item keeps its text rather than becoming empty. A message
            // that carries attachments is still one without text, so its model and search mode can be saved.
            if (item.id !== id || item.steer !== undefined || (cleanPromptText(text) === "" && item.attachments.length === 0)) {
                return item;
            }

            const overridesChanged = overrides !== undefined && (item.model !== overrides.model || item.searchMode !== overrides.searchMode);

            if (item.text === text && !overridesChanged) {
                return item;
            }

            // A changed message is a new message: its send id must not be one an earlier, lost-answer send already used.
            const renamed: QueuedPrompt<A> = { ...item, id: newId, text };

            if (overrides !== undefined) {
                delete renamed.model;
                delete renamed.searchMode;

                if (overrides.model !== undefined) {
                    renamed.model = overrides.model;
                }

                if (overrides.searchMode !== undefined) {
                    renamed.searchMode = overrides.searchMode;
                }
            }

            delete renamed.tried;

            return withoutHidden(renamed);
        }),
    };
};

export const removeQueuedPrompt = <A>(state: PromptQueueState<A>, id: string): PromptQueueState<A> => {
    const items = state.items.filter((item) => item.id !== id);

    // An emptied queue has nothing left to hold back.
    return { items, paused: items.length === 0 ? false : state.paused };
};

/**
 * Moves a queued message to `toIndex` (clamped to the queue), keeping every other message in its order. A steer whose
 * call is still out holds its place: a move that starts, ends, or passes over one is refused. An unknown id or a move
 * to the place it already has returns the same state.
 */
export const moveQueuedPrompt = <A>(state: PromptQueueState<A>, id: string, toIndex: number): PromptQueueState<A> => {
    const from = state.items.findIndex((item) => item.id === id);
    const target = Math.min(Math.max(Math.trunc(toIndex), 0), state.items.length - 1);

    if (from === -1 || from === target) {
        return state;
    }

    const [low, high] = from < target ? [from, target] : [target, from];

    // A steer is fixed in the order the running reply reads it, so a move that starts, ends, or passes over one is refused.
    if (state.items.slice(low, high + 1).some((item) => item.steer)) {
        return state;
    }

    const items = [...state.items];
    const [moved] = items.splice(from, 1);

    items.splice(target, 0, moved as QueuedPrompt<A>);

    return { ...state, items };
};

/** One place earlier (`-1`) or later (`1`). */
export const stepQueuedPrompt = <A>(state: PromptQueueState<A>, id: string, direction: -1 | 1): PromptQueueState<A> => {
    const from = state.items.findIndex((item) => item.id === id);

    return from === -1 ? state : moveQueuedPrompt(state, id, from + direction);
};

/**
 * `steerRun` answered for the steer `steerId`: `accepted` keeps it as a steer
 * (also for a call whose outcome is unknown, which the withdrawal reconciles by
 * id); a refusal turns it into an ordinary queued message, in the same place.
 */
export const settleQueuedSteer = <A>(state: PromptQueueState<A>, steerId: string, outcome: "accepted" | "refused"): PromptQueueState<A> => {
    const target = state.items.find((item) => item.steer?.id === steerId);

    if (!target?.steer) {
        return state;
    }

    const { id, streamId, teammate } = target.steer;

    return {
        ...state,
        items: state.items.map((item): QueuedPrompt<A> => {
            if (item !== target) {
                return item;
            }

            const plain: QueuedPrompt<A> = { ...item };

            delete plain.steer;

            return outcome === "refused" ? plain : { ...plain, steer: { id, streamId, ...(teammate && { teammate }) } };
        }),
    };
};

export const dequeuePrompt = <A>(state: PromptQueueState<A>): { next: QueuedPrompt<A> | undefined; state: PromptQueueState<A> } => {
    const [next, ...rest] = state.items;

    return { next, state: { ...state, items: rest } };
};

export type AutoSendDecision = "idle" | "pause" | "send";

/**
 * What to do when the streaming flag is observed. Only a streaming → idle
 * TRANSITION can send, so remounting the composer on a thread whose queue
 * outlived its stream (the user navigated away meanwhile) never fires anything
 * by surprise.
 */
export const decideAutoSend = ({
    hasError,
    isStreaming,
    paused,
    queueLength,
    wasStreaming,
}: {
    hasError: boolean;
    isStreaming: boolean;
    paused: boolean;
    queueLength: number;
    wasStreaming: boolean;
}): AutoSendDecision => {
    if (!wasStreaming || isStreaming || queueLength === 0 || paused) {
        return "idle";
    }

    return hasError ? "pause" : "send";
};

/** An attachment as storage keeps it: the uploaded file's id and what the chip shows, never the file's bytes. */
export interface StoredAttachment {
    fileId: string;
    kind: "document" | "file" | "image";
    mediaType: string;
    name: string;
    /** The page words of a note on a place of a page: the send carries them beside the picture. */
    pageNote?: PageNote;
    /** The uploaded file's size in bytes, so the composer can still estimate what it adds to the context. */
    size: number;
    /** A voice note's words: the send carries them, so without them a model that cannot hear would get nothing. */
    voiceNote?: VoiceNote;
}

/** What a queue looks like in sessionStorage. */
interface StoredPromptQueue {
    /** Absent in a queue stored before `tried` was kept: whether its messages were sent is not known. */
    format?: 2;
    items: {
        attachments?: StoredAttachment[];
        draftFrom?: DraftFrom;
        droppedAttachments: number;
        heldAt?: number;
        id: string;
        linesOf?: string;
        media?: MediaRunOverrides;
        model?: string;
        own?: true;
        searchMode?: SearchMode;
        steer?: QueuedSteer;
        text: string;
        tried?: true;
    }[];
}

const ATTACHMENT_KINDS: ReadonlySet<string> = new Set(["document", "file", "image"]);

/** Storage is read back as untrusted: an entry missing a field, or with a blank file id, is not an attachment. */
const readStoredAttachment = (value: unknown): StoredAttachment | undefined => {
    const { fileId, kind, mediaType, name, pageNote, size, voiceNote } = (value ?? {}) as Partial<Record<keyof StoredAttachment, unknown>>;

    if (typeof fileId !== "string" || fileId === "" || typeof kind !== "string" || !ATTACHMENT_KINDS.has(kind) || typeof name !== "string") {
        return undefined;
    }

    const page = pageNoteOf(pageNote);

    return {
        fileId,
        kind: kind as StoredAttachment["kind"],
        mediaType: typeof mediaType === "string" ? mediaType : "",
        name,
        size: typeof size === "number" && Number.isFinite(size) && size > 0 ? Math.floor(size) : 0,
        ...(page !== undefined && { pageNote: page }),
        ...(isVoiceNote(voiceNote) && { voiceNote: { transcript: voiceNote.transcript, ...(voiceNote.isCut === true && { isCut: true }) } }),
    };
};

/**
 * Serialises a queue for sessionStorage, or `undefined` when there is nothing worth keeping. An attachment is kept by its
 * uploaded file id (`toStored`); one without an id is counted as dropped. A prompt with neither text nor a kept attachment
 * has nothing to restore and is left out.
 */
export const serializePromptQueue = <A>(
    state: PromptQueueState<A>,
    toStored: (attachment: A) => StoredAttachment | undefined = () => undefined,
): string | undefined => {
    const items = state.items.flatMap((item) => {
        const attachments = item.attachments.flatMap((attachment) => toStored(attachment) ?? []);

        if (item.text.trim().length === 0 && attachments.length === 0) {
            return [];
        }

        // Lines of a file the person quoted stay in memory: the mirror is browser storage, and a file's text is kept out of it.
        if (carriesFileQuote(item.text)) {
            return [];
        }

        return [
            {
                ...(attachments.length > 0 && { attachments }),
                ...(item.draftFrom !== undefined && { draftFrom: item.draftFrom }),
                droppedAttachments: item.attachments.length - attachments.length + (item.droppedAttachments ?? 0),
                ...(item.heldAt !== undefined && { heldAt: item.heldAt }),
                id: item.id,
                ...(item.linesOf !== undefined && { linesOf: item.linesOf }),
                ...(item.media !== undefined && { media: item.media }),
                ...(item.model !== undefined && { model: item.model }),
                ...(item.own === true && { own: true as const }),
                ...(item.searchMode !== undefined && { searchMode: item.searchMode }),
                ...(item.steer && { steer: { id: item.steer.id, streamId: item.steer.streamId, ...(item.steer.teammate && { teammate: true }) } }),
                text: item.text,
                ...(item.tried && { tried: true as const }),
            },
        ];
    });

    return items.length > 0 ? JSON.stringify({ format: 2, items } satisfies StoredPromptQueue) : undefined;
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const MAX_STORED_REFERENCES = 16;

/** A queued media run read back from storage, which is untrusted: `undefined` (the item is dropped) unless every part of it is well formed. */
const readMedia = (value: unknown): MediaRunOverrides | undefined => {
    if (!isRecord(value)) {
        return undefined;
    }

    const { imageSettings, mode, model, references, videoSettings } = value;

    if (
        (mode !== "image" && mode !== "video") ||
        (model !== undefined && typeof model !== "string") ||
        !Array.isArray(references) ||
        references.length > MAX_STORED_REFERENCES
    ) {
        return undefined;
    }

    const kept = references.filter(
        (entry): entry is ReferenceSelection =>
            isRecord(entry) && typeof entry.id === "string" && typeof entry.mimeType === "string" && typeof entry.url === "string",
    );

    if (kept.length !== references.length) {
        return undefined;
    }

    const imageOk = imageSettings === undefined || (isRecord(imageSettings) && typeof imageSettings.aspectRatio === "string");
    const videoOk =
        videoSettings === undefined || (isRecord(videoSettings) && typeof videoSettings.aspectRatio === "string" && typeof videoSettings.duration === "number");

    // The settings of the run's own mode must be there: a run with none would send the server's defaults.
    if (!imageOk || !videoOk || (mode === "image" ? imageSettings : videoSettings) === undefined) {
        return undefined;
    }

    return {
        imageSettings: imageSettings as MediaRunOverrides["imageSettings"],
        mode,
        ...(model !== undefined && { model }),
        references: kept.map(({ id, mimeType, url }) => {
            return { id, mimeType, url };
        }),
        videoSettings: videoSettings as MediaRunOverrides["videoSettings"],
    };
};

const readSteer = (value: unknown): QueuedSteer | undefined => {
    const { id, streamId, teammate } = (value ?? {}) as { id?: unknown; streamId?: unknown; teammate?: unknown };

    return typeof id === "string" && typeof streamId === "string" ? { id, streamId, ...(teammate === true && { teammate: true }) } : undefined;
};

/**
 * The steered prompts the running reply has taken: every steer on `streamId`
 * whose id the stream reports delivered. Their chips go, and the message they
 * carried is in the thread.
 */
export const deliveredSteerItems = <A>(items: ReadonlyArray<QueuedPrompt<A>>, streamId: string, deliveredIds: ReadonlyArray<string>): string[] =>
    items.filter((item) => item.steer?.streamId === streamId && deliveredIds.includes(item.steer.id)).map((item) => item.id);

/**
 * `chat_steering.withdrawSteer`'s answer, or `chat_teammate_steering.withdrawHeldSteer`'s for a proposed message:
 * `vetoed` when the reply's owner kept it out, `lapsed` when the reply ended without taking it.
 */
export type SteerWithdrawal = "accepted" | "delivered" | "lapsed" | "unknown" | "vetoed" | "withdrawn";

/** What a reply says about the viewer's proposed messages (`getActiveStreamForThread`'s `ownSteers`). */
export interface ProposedSteerState {
    /** How long `remainingMs` stays true without another confirmation from the owner. */
    freshForMs?: number;
    /** Left of the owner's veto window when this was read; absent while no time is running. */
    remainingMs?: number;
    status: "delivered" | "held" | "lapsed" | "vetoed" | "withdrawn";
    steerId: string;
    /** The owner's veto window; `0` or absent when only their accept adds the message. */
    windowMs?: number;
}

/**
 * The queued chips a running reply has settled for their sender: `gone` it took, `vetoed` its owner kept out, `plain`
 * (by steer id) it will not take, so they are ordinary queued messages again.
 */
export const settledProposals = <A>(
    items: ReadonlyArray<QueuedPrompt<A>>,
    streamId: string,
    states: ReadonlyArray<ProposedSteerState>,
): { gone: string[]; plain: string[]; vetoed: QueuedPrompt<A>[] } => {
    const statusOf = (item: QueuedPrompt<A>): ProposedSteerState["status"] | undefined =>
        item.steer?.teammate === true && !item.steer.pending && item.steer.streamId === streamId
            ? states.find((state) => state.steerId === item.steer?.id)?.status
            : undefined;

    return {
        gone: items.filter((item) => statusOf(item) === "delivered").map((item) => item.id),
        plain: items.flatMap((item) => (statusOf(item) === "lapsed" && item.steer ? [item.steer.id] : [])),
        vetoed: items.filter((item) => statusOf(item) === "vetoed"),
    };
};

/**
 * The next prompt to send. A plain one leaves the queue and goes. A steered one
 * stays in its place until its run answers `withdrawSteer`: `delivered` means
 * the reply already has it, so it is dropped and the next one is tried;
 * `withdrawn` (never taken) and `unknown` (its stream is gone) send it. A
 * withdrawal that throws returns `failed` with the prompt still at the head, so
 * it is neither lost, reordered nor sent twice. A steer whose call is still out
 * (`pending`) holds the head: `blocked`. A prompt that left the queue
 * while the call was out (the reply's delivery retired it, or the user removed
 * it) is not ours to send.
 *
 * `canSend` is asked right before a prompt would leave the queue, after any
 * withdrawal has answered: false (a reply started meanwhile, say a message sent
 * from the composer) returns `blocked` with the prompt still at the head, where
 * the next finished reply finds it. Sending it then would run two turns at once;
 * putting it back after removing it would send it behind later prompts. A steer
 * left there after its withdrawal answered `withdrawn` or `unknown` is no longer
 * held by any run, so `plain` is told the head and turns a steered one into an
 * ordinary queued message: its chip must not claim to steer the reply that
 * started meanwhile.
 */
export const takeNextToSend = async <A>({
    canSend = () => true,
    peek,
    plain,
    remove,
    vetoed,
    withdraw,
}: {
    canSend?: () => boolean;
    peek: () => QueuedPrompt<A> | undefined;
    plain: (head: QueuedPrompt<A>) => void;
    remove: (id: string) => void;
    /** A proposed message the reply's owner kept out: it leaves the queue and is never sent by itself. */
    vetoed?: (head: QueuedPrompt<A>) => void;
    withdraw: (steer: QueuedSteer) => Promise<SteerWithdrawal>;
}): Promise<{ kind: "blocked" } | { kind: "failed" } | { kind: "send"; prompt: QueuedPrompt<A> } | undefined> => {
    for (let next = peek(); next; next = peek()) {
        // Its call is still out: nothing can be said about the run yet, and what
        // follows must not overtake it. The settling re-runs the queue.
        if (next.steer?.pending) {
            return { kind: "blocked" };
        }

        let outcome: SteerWithdrawal | undefined;

        if (next.steer) {
            try {
                outcome = await withdraw(next.steer);
            } catch {
                return { kind: "failed" };
            }

            if (peek()?.id !== next.id) {
                continue;
            }
        }

        if (outcome === "delivered") {
            remove(next.id);

            continue;
        }

        if (outcome === "vetoed") {
            remove(next.id);
            vetoed?.(next);

            continue;
        }

        if (!canSend()) {
            plain(next);

            return { kind: "blocked" };
        }

        remove(next.id);

        return { kind: "send", prompt: next };
    }

    return undefined;
};

/**
 * Parses a stored queue. Always paused; anything malformed reads as "no queue". `fromStored` turns a kept attachment back
 * into the composer's own shape; without it, kept attachments are counted as dropped.
 */
export const restorePromptQueue = <A = never>(
    raw: string | null | undefined,
    fromStored?: (attachment: StoredAttachment, index: number) => A,
): PromptQueueState<A> | undefined => {
    if (!raw) {
        return undefined;
    }

    let parsed: unknown;

    try {
        parsed = JSON.parse(raw);
    } catch {
        return undefined;
    }

    const rawItems = (parsed as Partial<StoredPromptQueue> | null)?.items;

    if (!Array.isArray(rawItems)) {
        return undefined;
    }

    // A queue stored before `tried` was kept says nothing of its sends: every message counts as tried, so Send now never stops
    // a turn one of them may have started.
    const legacy = (parsed as Partial<StoredPromptQueue> | null)?.format !== 2;

    const items: QueuedPrompt<A>[] = [];

    for (const candidate of rawItems as unknown[]) {
        const { attachments, draftFrom, droppedAttachments, heldAt, id, linesOf, media, model, own, searchMode, steer, text, tried } = (candidate ?? {}) as {
            attachments?: unknown;
            draftFrom?: unknown;
            droppedAttachments?: unknown;
            heldAt?: unknown;
            id?: unknown;
            linesOf?: unknown;
            media?: unknown;
            model?: unknown;
            own?: unknown;
            searchMode?: unknown;
            steer?: unknown;
            text?: unknown;
            tried?: unknown;
        };

        if (typeof id !== "string" || typeof text !== "string") {
            continue;
        }

        const clean = stripHiddenText(text).text;
        const stored = Array.isArray(attachments) ? attachments.flatMap((entry: unknown) => readStoredAttachment(entry) ?? []) : [];
        const kept = fromStored ? stored.map((entry, index) => fromStored(entry, index)) : [];

        // A text of nothing but hidden characters is empty once stripped: with no attachment either, sending it would be a blank prompt.
        if (!clean.trim() && kept.length === 0) {
            continue;
        }

        const stated = typeof droppedAttachments === "number" && droppedAttachments > 0 ? Math.floor(droppedAttachments) : 0;
        // Every stored entry not kept is lost, a malformed one too, so the chip says so.
        const dropped = stated + (Array.isArray(attachments) ? attachments.length : 0) - kept.length;
        const restoredSteer = readSteer(steer);
        const restoredMedia = media === undefined ? undefined : readMedia(media);

        // A media run whose stored settings cannot be read is dropped: sent without them it would run as the composer is.
        if (media !== undefined && restoredMedia === undefined) {
            continue;
        }

        // An unknown mark still marks: the message is not read as typed because its mark is unreadable.
        const mark = parseNotTypedDraft(draftFrom);
        const lines = linesOf === undefined ? pullRequestOfLines(clean) : String(linesOf);

        items.push({
            attachments: kept,
            ...(mark !== undefined && { draftFrom: mark ?? "promptLink" }),
            ...(dropped > 0 && { droppedAttachments: dropped }),
            ...(typeof heldAt === "number" && Date.now() - heldAt < HELD_FOR_MS && { heldAt }),
            id,
            ...(lines !== undefined && { linesOf: lines }),
            ...(restoredMedia && { media: restoredMedia }),
            ...readOverrides(model, searchMode),
            // Not once a mark says that others wrote in it.
            ...(own === true && mark === undefined && lines === undefined && { own: true }),
            ...(restoredSteer && { steer: restoredSteer }),
            text: clean,
            ...((tried === true || legacy) && { tried: true }),
        });
    }

    return items.length > 0 ? { items, paused: true } : undefined;
};
