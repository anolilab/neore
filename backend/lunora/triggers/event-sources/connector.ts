/**
 * "New mail in a connected account": a watcher polls the person's own Gmail connection (`connectors/gmail-feed.ts`)
 * and fires when a message appears that it has not handed to a run yet.
 *
 * The cursor is the set of message ids already given to a COMPLETED run (`eventState.seen`), not a date: Gmail's
 * search is day-granular, so the id decides what is new. The first look records what is in the inbox and fires nothing.
 * A firing takes its messages with it as `eventState.inFlight`, and they join `seen` only when that run completes
 * (`settleHold`, from `updateExecution`): a run that fails or never starts leaves them unseen, so they are offered
 * again. While a hold stands no second firing starts, so a re-polled message is never handed out twice.
 *
 * What a run is shown is the sender, the subject and a short excerpt, redacted, as `<event-data>` (the excerpt of
 * the result; the summary carries no mail text). Never the body.
 */
import { normalizedEventKey } from "../../connectors/event-key";
import type { InboxItem } from "../../connectors/gmail-feed";
import { GMAIL_INBOX_MAX_ITEMS } from "../../connectors/gmail-feed";
import { redactSecrets } from "../../lib/secret-redaction";
import { sliceUnits } from "../webhook-template";
import type { EventState } from "../validators";
import type { EventSource } from "./types";
import { fitsEventExcerpt, MAX_INPUT_EXCERPT, MINUTE_MS } from "./types";

/** Messages one firing carries: all are shown to the run, the rest are offered at the next firing. */
export const CONNECTOR_MAX_PER_FIRING = 5;
/** A safety bound: the cursor is pruned to what the inbox still shows (at most `GMAIL_INBOX_MAX_ITEMS`), so this is never reached in practice. */
export const CONNECTOR_SEEN_CAP = GMAIL_INBOX_MAX_ITEMS * 2;
/** A firing nobody settled holds its mail this long; after it the mail is offered again unless the run can still settle. Longer than a queued run can wait (`EVENT_PENDING_RUN_HORIZON_MS`). */
export const CONNECTOR_HOLD_TTL_MS = 3 * 60 * MINUTE_MS;
/** An execution still "running" this long after it started is dead, and no longer keeps its firing's mail held. */
export const CONNECTOR_RUN_GRACE_MS = 6 * 60 * MINUTE_MS;

const MAX_SENDER = 80;
const MAX_SUBJECT = 120;
const MAX_EXCERPT = 160;

/** One field of a message, as the run reads it: secret-looking text removed, one line, cut short. */
const oneLine = (value: string, max: number): string => sliceUnits(redactSecrets(value).replaceAll(/\s+/gu, " ").trim(), max);

/**
 * The most one message may take of what a run receives, once its `<` are escaped (each becomes four characters): the room for a firing, less
 * the blank lines between its messages, shared by the most messages it carries. So a firing always fits all of its messages, however many
 * `<` they hold, and the throughput the interval bound is built on (`CONNECTOR_MAX_PER_FIRING` a firing) does not depend on what the mail says.
 */
const MAX_ESCAPED_PER_MESSAGE = Math.floor((MAX_INPUT_EXCERPT - 2 * (CONNECTOR_MAX_PER_FIRING - 1)) / CONNECTOR_MAX_PER_FIRING);

/** `text` cut so that it is no longer than `max` once its `<` are escaped, counted as the payload counts (UTF-16 units). */
const cutEscaped = (text: string, max: number): string => {
    let room = max;
    let kept = 0;

    for (const character of text) {
        // In the units the budget is counted in (`String#length`): a `<` is four, and a character outside the basic plane (an emoji) is two.
        room -= character === "<" ? 4 : character.length;

        if (room < 0) {
            break;
        }

        kept += character.length;
    }

    return text.slice(0, kept);
};

/**
 * What each field of a description may take once escaped: the room of a message less the three labels, shared out so that a long sender or
 * subject full of `<` cannot use up the room of the excerpt. A field without `<` is never cut by this (its own bound above is smaller).
 */
const LABELS = "From: \nSubject: \nExcerpt: ";
const ESCAPED_SENDER = 90;
const ESCAPED_SUBJECT = 120;
const ESCAPED_EXCERPT = MAX_ESCAPED_PER_MESSAGE - LABELS.length - ESCAPED_SENDER - ESCAPED_SUBJECT;

const describe = (item: InboxItem): string =>
    [
        `From: ${cutEscaped(oneLine(item.sender, MAX_SENDER), ESCAPED_SENDER)}`,
        `Subject: ${cutEscaped(oneLine(item.subject, MAX_SUBJECT), ESCAPED_SUBJECT)}`,
        `Excerpt: ${cutEscaped(oneLine(item.snippet, MAX_EXCERPT), ESCAPED_EXCERPT)}`,
    ].join("\n");

export const connectorSource: EventSource<{ connectionId: string; filter?: string; kind: "connector"; provider: "gmail" }> = {
    check: async (ctx, config, state) => {
        const items = await ctx.readInbox({ connectionId: config.connectionId, ...(config.filter && { filter: config.filter }) });

        // First look: what is in the inbox now is the baseline, never a firing.
        if (state.seen === undefined) {
            return { fired: false, state: { ...state, seen: items.map((item) => item.id).slice(0, CONNECTOR_SEEN_CAP) } };
        }

        // An old hold is let go, so its mail is offered again, only once nothing can settle it: its run neither waits for the queue
        // nor runs. A run the queue has accepted always delivers or dead-letters within minutes, so a hold past its lifetime with
        // neither is an orphan.
        const held = state.inFlight !== undefined && (ctx.now - state.inFlight.firing < CONNECTOR_HOLD_TTL_MS || (await ctx.holdLive(state.inFlight.firing)));
        // The cursor keeps only what the inbox still shows, so it holds what can still be offered and an id that is still shown is never the one cut.
        const visible = new Set(items.map((item) => item.id));
        const rest: EventState = { ...state, seen: state.seen.filter((id) => visible.has(id)) };

        if (!held) {
            delete rest.inFlight;
            delete rest.acceptedFiring;
        }

        const known = new Set(state.seen);
        // Oldest first, by the time it arrived: the mail closest to leaving the search window goes first.
        const unseen = items.filter((item) => !item.own && !known.has(item.id));
        const fresh = held ? [] : unseen.toSorted((a, b) => a.receivedAt - b.receivedAt);
        // Only mail the run is shown is held: the descriptions, escaped, must fit what the run receives (`buildEventPayload` cuts the rest). A
        // message that would not fit stays out of the batch and unheld, so it is offered at the next firing and never marked seen unread.
        const batch: InboxItem[] = [];

        for (const item of fresh.slice(0, CONNECTOR_MAX_PER_FIRING)) {
            if (batch.length > 0 && !fitsEventExcerpt([...batch, item].map((entry) => describe(entry)).join("\n\n"))) {
                break;
            }

            batch.push(item);
        }

        const oldest = batch[0];

        if (oldest === undefined) {
            return { fired: false, state: rest };
        }

        const waiting = fresh.length - batch.length;

        return {
            excerpt: batch.map((item) => describe(item)).join("\n\n"),
            fired: true,
            fireKey: normalizedEventKey({ account: config.connectionId, event: "received", id: oldest.id, object: "message", provider: config.provider }),
            holds: batch.map((item) => item.id),
            state: rest,
            summary: `${String(batch.length)} new message${batch.length === 1 ? "" : "s"} in your Gmail inbox${waiting > 0 ? ` (${String(waiting)} more waiting)` : ""}.`,
        };
    },
};

/**
 * The state after the run of `firing` ended, or `undefined` when the hold is not that firing's (a stale settle changes nothing).
 * `commit`: the run completed, so its mail is seen. Otherwise the hold is only let go, and the mail is offered again.
 */
export const settleHold = (state: EventState | undefined, firing: number | undefined, commit: boolean): EventState | undefined => {
    if (firing === undefined || state?.inFlight?.firing !== firing) {
        return undefined;
    }

    const { inFlight, ...rest } = state;

    delete rest.acceptedFiring;

    return commit ? { ...rest, seen: [...new Set([...inFlight.ids, ...(rest.seen ?? [])])].slice(0, CONNECTOR_SEEN_CAP) } : rest;
};
