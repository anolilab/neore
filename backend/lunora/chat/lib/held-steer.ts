/**
 * A message a teammate proposes for the reply the thread's OWNER is running (`chat/teammate-steering.ts`), as pure
 * transitions on the same `persistentStreams.steers` array `steer-queue.ts` keeps the owner's own steers in.
 *
 * An entry with `authorId` is a teammate's. It is `held` until the owner vetoes it (`vetoed`), its author takes it back
 * (`withdrawn`) or the run can no longer take it (`lapsed`); each of those keeps the id and the author as a text-free
 * marker, so a repeated proposal cannot hold it again. It is never `queued`: a run takes every queued entry, with no
 * say for the owner.
 *
 * Every time here is the server's. `seenAt` starts the owner's current unbroken viewing of the entry and `ackedAt` is
 * its latest confirmation; a gap longer than `ACK_FRESH_MS` starts the viewing again.
 *
 * No imports but types and the hidden-character strip: the web app may bundle this file.
 */
import { stripHiddenText } from "@neore/ai/utils";

import type { SteerEntry } from "./steer-queue";

/** Short enough that the owner is shown all of it at once. */
export const MAX_TEAMMATE_STEER_CHARS = 1000;
export const MAX_TEAMMATE_STEER_LINES = 20;

/** Waiting at once, per teammate and per reply, and every teammate entry of a reply with its markers. Apart from the owner's own caps. */
export const MAX_HELD_PER_SENDER = 1;
export const MAX_HELD_PER_RUN = 3;
export const MAX_TEAMMATE_STEERS_PER_RUN = 10;

/** How old the owner's last confirmation may be before the viewing counts as broken. */
export const ACK_FRESH_MS = 12_000;

export const DEFAULT_STEER_WINDOW_SECONDS = 8;
/** `0` means the owner must accept each message: no timer delivers it. */
export const MAX_STEER_WINDOW_SECONDS = 60;

/** Teammate ids are namespaced by sender, so none can collide with the owner's own or another sender's. */
export const heldSteerId = (authorId: string, steerId: string): string => `${authorId}:${steerId}`;

/** The id the sender chose, without the namespace. */
export const senderSteerId = (entry: Pick<SteerEntry, "authorId" | "id">): string => entry.id.slice((entry.authorId?.length ?? -1) + 1);

/** The owner's stored setting in ms: absent is the default, anything that is not a whole number in range asks for an explicit accept. */
export const steerWindowMs = (seconds: unknown): number => {
    if (seconds === undefined || seconds === null) {
        return DEFAULT_STEER_WINDOW_SECONDS * 1000;
    }

    return typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds >= 0 && seconds <= MAX_STEER_WINDOW_SECONDS ? seconds * 1000 : 0;
};

/** No hidden characters, and no runs of spaces or blank lines that could push part of the text out of view. */
export const tidyTeammateText = (raw: string): string => {
    const { text: visible } = stripHiddenText(raw);

    return visible
        .replaceAll(/\r\n?/g, "\n")
        .replaceAll(/[^\S\n]+/g, " ")
        .replaceAll(/ ?\n ?/g, "\n")
        .replaceAll(/\n{3,}/g, "\n\n")
        .trim();
};

/** A teammate's text as the owner is shown it. `undefined` with why when nothing is left or it is more than the owner can be shown. */
export const normalizeTeammateSteer = (raw: string): { problem?: "empty" | "too_long"; text?: string } => {
    const text = tidyTeammateText(raw);

    if (!text) {
        return { problem: "empty" };
    }

    return text.length > MAX_TEAMMATE_STEER_CHARS || text.split("\n").length > MAX_TEAMMATE_STEER_LINES ? { problem: "too_long" } : { text };
};

export const isTeammateEntry = (entry: Pick<SteerEntry, "authorId">): boolean => entry.authorId !== undefined;

const closed = (entry: SteerEntry, status: "lapsed" | "vetoed" | "withdrawn"): SteerEntry => {
    return { authorId: entry.authorId, id: entry.id, status };
};

/** `undefined` when the sender or the reply already holds as many as it may. */
export const holdSteer = (
    entries: ReadonlyArray<SteerEntry>,
    entry: { authorId: string; id: string; sentAt: number; text: string; windowMs: number },
): SteerEntry[] | undefined => {
    const teammates = entries.filter((item) => isTeammateEntry(item));
    const held = teammates.filter((item) => item.status === "held");

    if (
        held.filter((item) => item.authorId === entry.authorId).length >= MAX_HELD_PER_SENDER ||
        held.length >= MAX_HELD_PER_RUN ||
        teammates.length >= MAX_TEAMMATE_STEERS_PER_RUN
    ) {
        return undefined;
    }

    return [...entries, { ...entry, status: "held" }];
};

/**
 * The owner's client confirms it is showing these entries. A first confirmation, or one after a gap, starts the viewing.
 * `open` is what of them is still held.
 */
export const ackHeldSteers = (
    entries: ReadonlyArray<SteerEntry>,
    ids: ReadonlyArray<string>,
    now: number,
): { changed: boolean; entries: SteerEntry[]; open: { id: string; seenAt: number; windowMs: number }[] } => {
    const open: { id: string; seenAt: number; windowMs: number }[] = [];
    const next = entries.map((item) => {
        if (item.status !== "held" || !ids.includes(item.id)) {
            return item;
        }

        const unbroken = item.ackedAt !== undefined && now - item.ackedAt <= ACK_FRESH_MS;
        const seenAt = unbroken ? (item.seenAt ?? now) : now;

        open.push({ id: item.id, seenAt, windowMs: item.windowMs ?? 0 });

        return { ...item, ackedAt: now, seenAt };
    });

    return { changed: open.length > 0, entries: next, open };
};

/** What became of a teammate entry, or what the call just did to it. */
export type HeldSteerOutcome = "accepted" | "delivered" | "lapsed" | "unknown" | "vetoed" | "withdrawn";

/**
 * The owner's accept or veto, or the sender's withdrawal, of one teammate entry. Each entry leaves `held` once, so the
 * second of two calls is told what the first did.
 */
export const resolveHeldSteer = (
    entries: ReadonlyArray<SteerEntry>,
    id: string,
    action: "accept" | "veto" | "withdraw",
    now: number,
): { changed: boolean; entries: SteerEntry[]; outcome: HeldSteerOutcome } => {
    const entry = entries.find((item) => item.id === id && isTeammateEntry(item));
    const unchanged = { changed: false, entries: [...entries] };

    if (!entry || entry.status === "queued") {
        return { ...unchanged, outcome: "unknown" };
    }

    if (entry.status !== "held") {
        return { ...unchanged, outcome: entry.status };
    }

    if (action === "accept" && entry.acceptedAt !== undefined) {
        return { ...unchanged, outcome: "accepted" };
    }

    const outcome = ({ accept: "accepted", veto: "vetoed", withdraw: "withdrawn" } as const)[action];
    const replacement = outcome === "accepted" ? { ...entry, acceptedAt: now, seenAt: entry.seenAt ?? now } : closed(entry, outcome);

    return { changed: true, entries: entries.map((item) => (item === entry ? replacement : item)), outcome };
};

/**
 * Closes an id the sender withdraws before the reply holds it: its proposal may still be on the way (it is checked
 * outside the database first). `undefined` when the reply already keeps as many teammate entries as it may, which
 * refuses the late proposal anyway.
 */
export const markSteerWithdrawn = (entries: ReadonlyArray<SteerEntry>, entry: { authorId: string; id: string }): SteerEntry[] | undefined =>
    entries.filter((item) => isTeammateEntry(item)).length >= MAX_TEAMMATE_STEERS_PER_RUN ? undefined : [...entries, { ...entry, status: "withdrawn" }];

/** What is waiting for the owner's say, as their client shows it. */
export const heldForOwner = (
    entries: ReadonlyArray<SteerEntry> | undefined,
): { acceptedAt?: number; authorId: string; id: string; seenAt?: number; text: string; windowMs: number }[] =>
    (entries ?? []).flatMap((item) =>
        item.status === "held" && item.authorId !== undefined
            ? [
                  {
                      ...(item.acceptedAt !== undefined && { acceptedAt: item.acceptedAt }),
                      authorId: item.authorId,
                      id: item.id,
                      ...(item.seenAt !== undefined && { seenAt: item.seenAt }),
                      text: item.text ?? "",
                      windowMs: item.windowMs ?? 0,
                  },
              ]
            : [],
    );

/**
 * How long the owner may still stop a held timed message, as of `now`: nothing once they accepted it, else what is left of
 * the window of their current viewing. Empty while no viewing is running, or with no timer on the message.
 *
 * A viewing breaks by the owner saying nothing, which writes nothing and so reaches no reader: `freshForMs` tells the
 * sender how long this stays true unless confirmed again. `confirmedAt` differs on each confirmation, so each one is a
 * changed result and is sent.
 */
const vetoTime = (
    { acceptedAt, ackedAt, seenAt, status, windowMs = 0 }: SteerEntry,
    now: number,
): { confirmedAt?: number; freshForMs?: number; remainingMs?: number } => {
    if (status !== "held" || windowMs <= 0) {
        return {};
    }

    if (acceptedAt !== undefined) {
        return { remainingMs: 0 };
    }

    return seenAt !== undefined && ackedAt !== undefined && now - ackedAt <= ACK_FRESH_MS
        ? { confirmedAt: ackedAt, freshForMs: ackedAt + ACK_FRESH_MS - now, remainingMs: Math.max(0, seenAt + windowMs - now) }
        : {};
};

/** A sender's own entries: what became of each, by the id they chose, and no text (their client has it). */
export const steersOfSender = (
    entries: ReadonlyArray<SteerEntry> | undefined,
    authorId: string,
    now: number,
): {
    confirmedAt?: number;
    freshForMs?: number;
    remainingMs?: number;
    status: "delivered" | "held" | "lapsed" | "vetoed" | "withdrawn";
    steerId: string;
    windowMs?: number;
}[] =>
    (entries ?? []).flatMap((item) => {
        if (item.authorId !== authorId || item.status === "queued") {
            return [];
        }

        return [
            {
                ...vetoTime(item, now),
                status: item.status,
                steerId: senderSteerId(item),
                ...(item.windowMs !== undefined && { windowMs: item.windowMs }),
            },
        ];
    });

/**
 * Whether a run may take a held message now: the owner accepted it, or saw it for their whole window and confirmed
 * again after the window ended, recently. One early confirmation is never enough.
 */
export const isDueSteer = (entry: SteerEntry, now: number): boolean => {
    if (entry.status !== "held" || !isTeammateEntry(entry) || !entry.text) {
        return false;
    }

    if (entry.acceptedAt !== undefined) {
        return true;
    }

    const { ackedAt, seenAt, windowMs = 0 } = entry;

    return windowMs > 0 && seenAt !== undefined && ackedAt !== undefined && ackedAt >= seenAt + windowMs && now - ackedAt <= ACK_FRESH_MS;
};

/** The entry a take delivered: the id and author stay, the text goes. */
export const deliveredSteer = (entry: SteerEntry, row: { messageId: string; pendingMessageId: string }): SteerEntry => {
    return {
        authorId: entry.authorId,
        id: entry.id,
        messageId: row.messageId,
        pendingMessageId: row.pendingMessageId,
        status: "delivered",
        ...(entry.sentAt !== undefined && { sentAt: entry.sentAt }),
        textLength: (entry.text ?? "").length,
    };
};

/** The entries without what a sender still has waiting on them, for the sender's account erasure. `undefined` when there is none. */
export const withoutSender = (entries: ReadonlyArray<SteerEntry> | undefined, authorId: string): SteerEntry[] | undefined => {
    const kept = (entries ?? []).filter((item) => item.authorId !== authorId || item.status === "delivered");

    return kept.length === (entries ?? []).length ? undefined : kept;
};

/** The entries with every held one lapsed and its text dropped, for a run that can no longer take it. `undefined` when none is held. */
export const lapseHeldSteers = (entries: ReadonlyArray<SteerEntry> | undefined): SteerEntry[] | undefined =>
    entries?.some((item) => item.status === "held") ? entries.map((item) => (item.status === "held" ? closed(item, "lapsed") : item)) : undefined;
