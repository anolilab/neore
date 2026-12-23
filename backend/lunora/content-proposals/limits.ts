/** The caps of the suggestion queue. Every pending suggestion is a `.global()` row in someone's inbox. */

import { SHARING_EVENT_RETENTION_MS } from "../sharing-history/events";

const DAY = 24 * 60 * 60 * 1000;

/** Pending suggestions one item holds, from all people together. */
export const PENDING_PER_ITEM = 20;

/** Pending suggestions one person has, across all items. One per person per item: a new one withdraws the old. */
export const PENDING_PER_PERSON = 50;

/** A pending suggestion nobody decided expires after this long. */
export const PENDING_TTL_MS = 30 * DAY;

/** How long an accept's claim holds. Past it the accept is taken for dead and the suggestion can be decided again. */
export const CLAIM_TTL_MS = 60 * 1000;

/** How long the suggested text is kept after a decision. */
export const BODY_KEEP_MS = 30 * DAY;

/** A decided suggestion's header follows the sharing history's age. */
export const HEADER_RETENTION_MS = SHARING_EVENT_RETENTION_MS;

/** The most one suggestion's text takes, as stored JSON (the cap of a project's rule-file row). */
export const MAX_PROPOSAL_BODY_BYTES = 1_000_000;
