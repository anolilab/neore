/**
 * Learned procedures: short procedures the assistant saves after a multi-step or corrected run, kept per scope (the
 * user's own, one bot's or one project's) on the user's shard. They are untrusted text the assistant wrote: every write
 * scrubs them, a locked one (the owner edited it) is never rewritten, and each scope and the user keep a bounded number.
 */
import { LunoraError } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { readThreadSetting } from "../auth/lib/run-settings";
import { patchRow } from "../lib/patch";
import { REDACTED } from "../lib/secret-redaction";
import { mentionsHealth } from "../memory/evidence";
import { isAccountDeletionUnderway } from "../gdpr/deletion-guard";
import { redactMemoryText } from "../memory/redact";
import { LEARNED_LIMITS } from "./constants";

// The caps live in `constants.ts`, which the web app also imports; this stays the name the backend reads them by.
export { LEARNED_LIMITS } from "./constants";

export interface LearnedDraft {
    botId?: Id<"bots">;
    /** The organization the run started in: the space of a thread with none of its own (`policyOrganizationOf`). */
    organizationId?: string;
    projectId?: Id<"projects">;
    source: Doc<"learnedSkills">["source"];
    steps: string;
    title: string;
    userId: string;
    whenToUse: string;
}

export type LearnedSaveOutcome =
    | { id: Id<"learnedSkills">; kind: "added" | "updated" }
    | { kind: "dropped"; reason: "deleting" | "health" | "locked" | "off" | "scrubbed" }
    | { kind: "full" };

/**
 * Invisible characters (zero-width spaces and joiners, soft hyphens, variation selectors), as memory's evidence check reads
 * them: one inside a token or a label would hide it from redaction.
 */
const INVISIBLE_RE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

/** Control characters other than a line break and a tab: they have no place in a procedure, and JSON writes each in six bytes. */
const CONTROL_RE = /[^\P{Cc}\n\t]/gu;

/** The text without a redaction marker the cut to length left open (`«reda`), which would read as a label with nothing after it. */
const withoutOpenMarker = (text: string): string => {
    const open = text.lastIndexOf("«");
    const tail = text.slice(open);

    // Only the marker's own start: an ordinary « quote the cut split keeps its words.
    return open !== -1 && tail.length < REDACTED.length && REDACTED.startsWith(tail) ? text.slice(0, open) : text;
};

/** A US social security number, an IBAN, or a run of 13 to 19 digits (spaces or dashes between them) that may be a card number. */
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/gu;
// 15 characters (Norway) to 34, in either case: a pasted IBAN is not always in capitals.
const IBAN_RE = /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?\b/giu;
const DIGIT_RUN_RE = /\b\d(?:[ -]?\d){12,18}\b/gu;

/** Whether a run of digits passes the Luhn check every card number passes (a timestamp or a count mostly does not). */
const passesLuhn = (digits: string): boolean => {
    let sum = 0;

    for (let index = 0; index < digits.length; index += 1) {
        let digit = Number(digits[digits.length - 1 - index]);

        if (index % 2 === 1) {
            digit *= 2;
            digit = digit > 9 ? digit - 9 : digit;
        }

        sum += digit;
    }

    return sum % 10 === 0;
};

/**
 * The text with an identity or account number replaced by the redaction marker: a social security number, an IBAN, or a card
 * number (a digit run that passes the Luhn check). Secret redaction leaves these values in, and a procedure never needs one.
 */
const redactIdentifiers = (text: string): string =>
    text
        .replaceAll(SSN_RE, () => REDACTED)
        .replaceAll(IBAN_RE, () => REDACTED)
        .replaceAll(DIGIT_RUN_RE, (run) => (passesLuhn(run.replaceAll(/[ -]/gu, "")) ? REDACTED : run));

/**
 * A field as it may be stored: invisible characters dropped, secrets and identity or account numbers redacted, cut to its
 * length. `null` when nothing would be left but redaction markers, or when it names a health condition, which a procedure
 * never keeps.
 */
export const scrubLearnedText = (text: string, max: number): string | null => {
    // Well-formed first: a lone surrogate would be stored as an escape six bytes long, and it is no character anyone wrote.
    const secretsRedacted = redactMemoryText(text.toWellFormed().replaceAll(INVISIBLE_RE, "").replaceAll(CONTROL_RE, "").trim());
    const redacted = secretsRedacted === null ? null : redactIdentifiers(secretsRedacted);

    if (redacted === null || redacted.replaceAll(REDACTED, "").trim() === "" || mentionsHealth(redacted)) {
        return null;
    }

    // Cut by code point, never inside a surrogate pair (an emoji past the limit goes whole).
    const cut = withoutOpenMarker([...redacted].slice(0, max).join("")).trim();

    // Checked again after the cut: one that leaves only markers states nothing.
    return cut.replaceAll(REDACTED, "").trim() === "" ? null : cut;
};

/** The three fields scrubbed, or `null` when any one of them may not be kept. */
export const scrubLearnedDraft = (draft: Pick<LearnedDraft, "steps" | "title" | "whenToUse">): Pick<LearnedDraft, "steps" | "title" | "whenToUse"> | null => {
    const title = scrubLearnedText(draft.title, LEARNED_LIMITS.title);
    const whenToUse = scrubLearnedText(draft.whenToUse, LEARNED_LIMITS.whenToUse);
    const steps = scrubLearnedText(draft.steps, LEARNED_LIMITS.steps);

    return title === null || whenToUse === null || steps === null ? null : { steps, title, whenToUse };
};

const WORD_RE = /[\p{L}\p{N}]{3,}/gu;

/** The words of a text as compared: composed (NFC), so `De\u0301ployer` and `Déployer` are one word, and in lower case. */
const wordsOf = (text: string): Set<string> => new Set(text.normalize("NFC").toLowerCase().match(WORD_RE));

/** How alike two procedures' title and "when to use" lines read, as the share of words they have in common (0 to 1). */
export const procedureLikeness = (a: Pick<LearnedDraft, "title" | "whenToUse">, b: Pick<LearnedDraft, "title" | "whenToUse">): number => {
    const left = wordsOf(`${a.title} ${a.whenToUse}`);
    const right = wordsOf(`${b.title} ${b.whenToUse}`);
    const shared = [...left].filter((word) => right.has(word)).length;
    const all = new Set([...left, ...right]).size;

    return all === 0 ? 0 : shared / all;
};

/** At or above this likeness a draft is the same procedure, and updates it rather than adding another. */
export const SAME_PROCEDURE_LIKENESS = 0.6;

/** The least recently used procedure the cap may archive: never a locked one. */
const evictable = (rows: ReadonlyArray<Doc<"learnedSkills">>): Doc<"learnedSkills"> | undefined =>
    rows.filter((row) => row.lockedAt === undefined).toSorted((a, b) => a.lastUsedAt - b.lastUsedAt)[0];

export const activeInScope = async (ctx: Pick<MutationCtx, "db">, userId: string, botId: Id<"bots"> | undefined, projectId: Id<"projects"> | undefined) =>
    await ctx.db
        .query("learnedSkills")
        .withIndex("by_userId_scope_lastUsed", (q) =>
            q
                .eq("userId", userId)
                .eq("botId", botId ?? null)
                .eq("projectId", projectId ?? null)
                .eq("status", "active"),
        )
        .take(LEARNED_LIMITS.activePerScope + 1);

/** Deletes the oldest archived procedures past `archivedPerUser`, never `spare` (one the owner just archived). */
const pruneArchived = async (ctx: MutationCtx, userId: string, spare: Id<"learnedSkills"> | undefined): Promise<void> => {
    const archived = await ctx.db
        .query("learnedSkills")
        .withIndex("by_userId_status", (q) => q.eq("userId", userId).eq("status", "archived"))
        .order("desc")
        .take(LEARNED_LIMITS.archivedPerUser + 10);

    const excess = archived.length - LEARNED_LIMITS.archivedPerUser;

    if (excess <= 0) {
        return;
    }

    // Every archived row counts, but a locked one, the owner's edited procedure, is never deleted to make room: the oldest
    // unlocked ones go.
    const oldestUnlocked = archived.filter((row) => row.lockedAt === undefined && row._id !== spare).slice(-excess);

    for (const row of oldestUnlocked) {
        await ctx.db.delete("learnedSkills", row._id);
    }
};

/**
 * Archives a procedure (pushed out by the cap, or by its owner), then keeps the archive to its own cap. One the owner
 * archived is kept, so they can bring it back; one the cap pushed out may be the oldest, and then it goes at once.
 */
export const archiveLearnedRow = async (ctx: MutationCtx, row: Doc<"learnedSkills">, now: number, reason: "evicted" | "owner"): Promise<void> => {
    await ctx.db.patch("learnedSkills", row._id, { archivedReason: reason, status: "archived", updatedAt: now });
    await pruneArchived(ctx, row.userId, reason === "owner" ? row._id : undefined);
};

/**
 * Saves a drafted procedure in its scope, in the calling mutation. A draft like an active procedure of the same scope
 * updates it, unless that one is locked: then the draft is dropped. A new one that would pass a cap archives the least
 * recently used unlocked procedure of the scope (or of the user); when every one there is locked, nothing is saved
 * (`full`).
 */
export const saveLearnedSkill = async (ctx: MutationCtx, draft: LearnedDraft, now: number): Promise<LearnedSaveOutcome> => {
    if (draft.botId !== undefined && draft.projectId !== undefined) {
        throw new LunoraError("INVALID_INPUT", "A learned procedure belongs to a bot or to a project, never to both");
    }

    // Checked in the write itself: a capture planned before the person turned it (or memory) off stores nothing.
    const settings = await ctx.db
        .query("userSettings")
        .withIndex("by_userId", (q) => q.eq("userId", draft.userId))
        .unique();

    const memoryOn = await readThreadSetting(ctx, draft.userId, draft.source.threadId, draft.organizationId, "memoryEnabled", settings?.memoryEnabled);

    if (settings?.learnedSkillsEnabled !== true || memoryOn !== true) {
        return { kind: "dropped", reason: "off" };
    }

    // A capture that ends while the account is being erased writes nothing the erasure has already passed.
    if (await isAccountDeletionUnderway(ctx, draft.userId)) {
        return { kind: "dropped", reason: "deleting" };
    }

    const fields = scrubLearnedDraft(draft);

    if (fields === null) {
        // Told apart for the count the capture logs: a health detail, or a field that was only a secret or a number.
        const health = [draft.title, draft.whenToUse, draft.steps].some((field) => mentionsHealth(field));

        return { kind: "dropped", reason: health ? "health" : "scrubbed" };
    }

    const scope = await activeInScope(ctx, draft.userId, draft.botId, draft.projectId);
    // The most alike of the near copies, so a locked older one never stands in for an unlocked closer one.
    const nearCopies = scope
        .map((row) => {
            return { likeness: procedureLikeness(row, fields), row };
        })
        .filter((candidate) => candidate.likeness >= SAME_PROCEDURE_LIKENESS)
        .toSorted((a, b) => b.likeness - a.likeness);
    const same = nearCopies[0]?.row;

    if (same) {
        if (same.lockedAt !== undefined) {
            return { kind: "dropped", reason: "locked" };
        }

        // The text is the assistant's again: an admin's earlier edit no longer stands.
        await patchRow(ctx.db, "learnedSkills", same, {
            ...fields,
            editedByImpersonator: undefined,
            lastUsedAt: now,
            source: draft.source,
            updatedAt: now,
            version: same.version + 1,
        });

        return { id: same._id, kind: "updated" };
    }

    if (scope.length >= LEARNED_LIMITS.activePerScope) {
        const out = evictable(scope);

        if (!out) {
            return { kind: "full" };
        }

        await archiveLearnedRow(ctx, out, now, "evicted");
    } else {
        const all = await ctx.db
            .query("learnedSkills")
            .withIndex("by_userId_status", (q) => q.eq("userId", draft.userId).eq("status", "active"))
            .take(LEARNED_LIMITS.activePerUser + 1);

        if (all.length >= LEARNED_LIMITS.activePerUser) {
            const out = evictable(all);

            if (!out) {
                return { kind: "full" };
            }

            await archiveLearnedRow(ctx, out, now, "evicted");
        }
    }

    const id = await ctx.db.insert("learnedSkills", {
        ...(draft.botId && { botId: draft.botId }),
        ...(draft.projectId && { projectId: draft.projectId }),
        ...fields,
        createdAt: now,
        lastUsedAt: now,
        source: draft.source,
        status: "active",
        updatedAt: now,
        useCount: 0,
        userId: draft.userId,
        version: 1,
    });

    return { id, kind: "added" };
};
