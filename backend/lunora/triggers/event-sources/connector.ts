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
import type { EventState } from "../validators";
import type { EventSource } from "./types";
import { MINUTE_MS } from "./types";

/** Messages one firing carries: all are shown to the run, the rest are offered at the next firing. */
export const CONNECTOR_MAX_PER_FIRING = 5;
/** Twice what one check can read, so a message that stays in the window never looks new because an id was dropped. */
export const CONNECTOR_SEEN_CAP = GMAIL_INBOX_MAX_ITEMS * 2;
/** A firing nobody settled holds its mail this long, then the mail is offered again. Longer than a queued run can wait (`EVENT_PENDING_RUN_HORIZON_MS`). */
export const CONNECTOR_HOLD_TTL_MS = 3 * 60 * MINUTE_MS;

const MAX_SENDER = 80;
const MAX_SUBJECT = 120;
const MAX_EXCERPT = 160;

/** One field of a message, as the run reads it: secret-looking text removed, one line, cut short. */
const oneLine = (value: string, max: number): string => redactSecrets(value).replaceAll(/\s+/gu, " ").trim().slice(0, max);

const describe = (item: InboxItem): string =>
    [`From: ${oneLine(item.sender, MAX_SENDER)}`, `Subject: ${oneLine(item.subject, MAX_SUBJECT)}`, `Excerpt: ${oneLine(item.snippet, MAX_EXCERPT)}`].join(
        "\n",
    );

export const connectorSource: EventSource<{ connectionId: string; filter?: string; kind: "connector"; provider: "gmail" }> = {
    check: async (ctx, config, state) => {
        const items = await ctx.readInbox({ connectionId: config.connectionId, ...(config.filter && { filter: config.filter }) });

        // First look: what is in the inbox now is the baseline, never a firing.
        if (state.seen === undefined) {
            return { fired: false, state: { ...state, seen: items.map((item) => item.id).slice(0, CONNECTOR_SEEN_CAP) } };
        }

        const held = state.inFlight !== undefined && ctx.now - state.inFlight.firing < CONNECTOR_HOLD_TTL_MS;
        // A hold past its lifetime is let go here, so its mail is offered again instead of waiting for a run that is gone.
        const rest: EventState = { ...state };

        if (!held) {
            delete rest.inFlight;
        }

        const known = new Set(state.seen);
        // Oldest first: the mail closest to leaving the search window goes first. By date when every message has one; otherwise the
        // listing reversed (Gmail lists newest first, which is not verified).
        const unseen = items.filter((item) => !item.own && !known.has(item.id));
        const dated = unseen.every((item) => item.date !== undefined);
        const oldestFirst = dated ? unseen.toSorted((a, b) => a.date!.localeCompare(b.date!)) : unseen.toReversed();
        const fresh = held ? [] : oldestFirst;
        const batch = fresh.slice(0, CONNECTOR_MAX_PER_FIRING);
        const newest = batch[0];

        if (newest === undefined) {
            return { fired: false, state: rest };
        }

        const waiting = fresh.length - batch.length;

        return {
            excerpt: batch.map((item) => describe(item)).join("\n\n"),
            fired: true,
            fireKey: normalizedEventKey({ account: config.connectionId, event: "received", id: newest.id, object: "message", provider: config.provider }),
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

    return commit ? { ...rest, seen: [...new Set([...inFlight.ids, ...(rest.seen ?? [])])].slice(0, CONNECTOR_SEEN_CAP) } : rest;
};
