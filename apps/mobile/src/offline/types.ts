import type { DraftFrom } from "@neore/backend/not-typed-text";
import type { SnoozeWake } from "@neore/client-runtime";

import type { ChatFile } from "@/chat/files/chat-files";

/** A row as the cache hands it back: `syncedAt` is when this device last read it from the server. */
export type Synced<T> = T & { syncedAt: number };

export interface CachedThread {
    /** A run is waiting for the person's answer. Saved rows from before this field read as not asking. */
    awaitingInput?: "approval" | "question";
    /** The collection the chat is filed in. A row saved before collections existed reads as uncollected. */
    collectionId?: string;
    id: string;
    /** Until when a command the assistant left running on the person's computer waits for them (`isCommandWaiting`). */
    inputNeededUntil?: number;
    /** Set on a live row the server lists as a locked stub. Never saved: a locked chat is not cached. */
    isLocked?: true;
    lastReplyAt?: number;
    lastViewedAt?: number;
    /** "host" for a thread run on a paired computer. */
    runner?: "host";
    snoozedUntil?: number;
    /** The snooze ends when a pull request of the chat changes; `snoozedUntil` is the latest it may last. */
    snoozePullRequestSince?: number;
    status: string;
    title: string;
    updatedAt: number;
}

/** A collection of the person's own chats, as the list saves it. The name is text the person typed, like a chat title. */
export interface CachedCollection {
    color: string;
    id: string;
    name: string;
    pinnedAt?: number;
    updatedAt: number;
}

export interface CachedMessage {
    createdAt: number;
    /** The message's files, on a live row only: their signed addresses end, so a save keeps a label in the text instead. */
    files?: ChatFile[];
    id: string;
    /** On the reader's own prompt alone: what they typed, or what the message is when they typed nothing (`own-messages/own-text.ts`). */
    ownText?: string;
    role: string;
    /** The text parts only, for the share sheet. `text` also carries labels for attachments. */
    shareText: string;
    status: string;
    text: string;
    threadId: string;
    /** The message's own version stamp; the creation time when the server gives none. */
    updatedAt?: number;
    /** What the message's voice note says, on a live row only: a save adds it to the text. */
    voiceTranscript?: string;
}

export interface CachedStatus {
    id: string;
    kind: "host" | "worker";
    label: string;
    /** The device's last heartbeat for a host, the last event for a worker run. */
    lastSeenAt?: number;
    status: string;
    threadId?: string;
    updatedAt: number;
}

export type ThreadRow = Synced<CachedThread> & {
    /** What the settle rule reads and the saved copy does not hold: set on a row a live read answered, and only there (`chat/settled.ts`). */
    settle?: { isPinned: boolean; lastUserMessageAt?: number; pullRequestEventAt?: number };
    /** Why its pull request brought the chat back, until the person opens it. On a live row only: a saved copy cannot say it still holds. */
    snoozeWake?: SnoozeWake;
};
export type CollectionRow = Synced<CachedCollection>;
export type MessageRow = Synced<CachedMessage> & { updatedAt: number };
export type StatusRow = Synced<CachedStatus>;
/** A status as a screen shows it: `fromCache` is true until a live read has replaced the saved copy. */
export type ShownStatus = StatusRow & { fromCache: boolean };

/** The words a person typed in a chat's message box and did not send. A secret in them is a token, never its value (`chat/secrets`). */
export interface SavedDraft {
    /** Where the words came from when the person did not type them (a share, a suggestion). */
    draftFrom?: DraftFrom;
    text: string;
}

/** A message that did not go out, as the phone keeps it (`chat/unsent-keeper.ts`, which reads and writes `value`). */
export interface StoredPrompt {
    /** The chat it is shown in: a thread's id, or the key of a new chat that has none yet. */
    chatKey: string;
    createdAt: number;
    id: string;
    value: string;
}
