/**
 * What the server and every client hold about unsent text that follows a person to their other devices. Pure and without imports of the
 * backend: the web app and the phone read it too (`@neore/backend/drafts/rules`). What a client decides by itself (when to save, what to
 * do with what arrives) is `draft-sync.ts` of `@neore/client-runtime`.
 */

/** Whether unsent text follows a person who never chose. The one value to change when it is to be on by default. */
export const DRAFT_SYNC_DEFAULT = false;

/** The box of a chat that has no thread yet. Every other slot is a thread's id. */
export const NEW_CHAT_SLOT = "new";

/** The longest text a draft holds, as the web's copy on the device (`stored-drafts.ts`). A longer one stays on its device. */
export const MAX_DRAFT_CHARS = 100_000;

/** Unsent messages for new chats kept beside each other: each device may have begun one of its own. */
export const MAX_NEW_CHAT_DRAFTS = 5;

/** Open drafts of one person. Past it the oldest leaves the server; the device it was typed on keeps its copy. */
export const MAX_OPEN_DRAFTS = 200;

/**
 * Days after its last change an open draft may still be read. The sweep that deletes it comes at least once a day while its person was here
 * in the last 30 days, and a save counts as being here (`noteShardActivity`), so with 29 it is gone from the server within the 30 days
 * people are told.
 */
export const OPEN_DRAFT_DAYS = 29;

/**
 * Days the server remembers that a draft has ended (no text), so a device that was away for long learns of it. The row of a person who does
 * not come back is deleted at their next visit, or with their account.
 */
export const ENDED_DRAFT_DAYS = 90;

/** How much of a draft for a new chat another device is offered before the person takes it. */
export const DRAFT_EXCERPT_CHARS = 160;

/** Drafts a device may ask about in one read: what it holds of one box. */
export const MAX_KNOWN_DRAFTS = 10;

/** Another device counts as in use when it wrote or ended a draft in the last days. */
export const OTHER_DEVICE_DAYS = 7;

/** What a person calls the device, and all another device or anyone looking at its screen is told of it. */
export type DraftDeviceKind = "computer" | "phone" | "tablet";

/** Why a draft is over: its message was sent, the person emptied the box, or they chose another version of it. */
export type DraftEnd = "emptied" | "replaced" | "sent";

/** What a device knows of the stored draft its text was typed on. */
export interface DraftBase {
    /** The revision its text began from; absent for a draft it never got an answer about. */
    revision?: number;
    /** The id of its own last save that was never answered: that save may have been taken. */
    unanswered?: string;
}

/**
 * Whether the stored draft is the one `base` was typed on, so that a write over it loses nothing. Revisions, never clocks. A device whose
 * answer was lost knows the save it had sent, by its id.
 */
export const isBaseOf = (stored: { revision: number; saveId: string }, base: DraftBase): boolean =>
    stored.revision === base.revision || (base.unanswered !== undefined && stored.saveId === base.unanswered);

const DAY_MS = 24 * 60 * 60 * 1000;

/** The start of the UTC day a draft expires on. */
export const draftExpiry = (state: "ended" | "open", now: number): number =>
    (Math.floor(now / DAY_MS) + (state === "open" ? OPEN_DRAFT_DAYS : ENDED_DRAFT_DAYS)) * DAY_MS;

/** Whether the person has it on. An organization can only take it away (`drafts/policy.ts`), never turn it on for them. */
export const isDraftSyncChosen = (stored: boolean | undefined): boolean => stored ?? DRAFT_SYNC_DEFAULT;
