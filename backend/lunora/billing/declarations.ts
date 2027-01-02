/**
 * Cancelling or withdrawing from a paid plan on the website, without signing in (§ 312k and § 356a BGB).
 *
 * {@link declareContractEnd} takes the declaration from anybody, stores it with the moment it arrived, and queues two mails: the
 * confirmation the law asks for, to the address the person gave, and the same text to the platform's administrators, who carry it
 * out at Creem. Nothing is cancelled by itself: the form proves nobody's identity, so a stranger could otherwise end a plan by
 * knowing its address. For the same reason the answer never says whether the address has an account or a plan.
 *
 * A row is a business letter that was received, so it is kept for six calendar years ({@link declarationExpiresAt}) and not erased
 * with an account.
 */
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { sendContractDeclaration } from "../email/functions";
import { DEFAULT_EMAIL_LOCALE, emailLocaleOf } from "../email/locale";
import { ADMIN } from "../env";
import { publicAction, rateLimit } from "../lib/crpc";
import { enqueueJobAfterCommit } from "../lib/job-queue";
import { logger } from "../lib/logger";
import { withoutUndefined } from "../lib/patch";
import { ROOT_SHARD_KEY } from "../lib/shard-context";
import { vDeclarationKind } from "./declaration-validators";

const declarationLogger = logger.scope("contract-declaration");

const DAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_YEARS = 6;
const SWEEP_PAGE = 20;

/** Declarations one address can be named in within a day: each sends a mail to it, and anybody can type it in. */
export const MAX_DECLARATIONS_PER_ADDRESS = 5;

const EMAIL = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/u;
const DATE = /^\d{4}-\d{2}-\d{2}$/u;
const SPACES = /\s+/gu;

/** Pure: a row is due for deletion once the sixth calendar year after the year it arrived in is over. */
export const declarationExpiresAt = (createdAt: number): number => Date.UTC(new Date(createdAt).getUTCFullYear() + RETENTION_YEARS + 1, 0, 1);

/** Pure: the addresses in `ADMIN`, which is a list separated by commas. */
export const administratorsOf = (admin: string | undefined): string[] =>
    (admin ?? "")
        .split(",")
        .map((address) => address.trim())
        .filter((address) => EMAIL.test(address));

const oneLine = (text: string): string => text.replaceAll(SPACES, " ").trim();

const isCalendarDate = (text: string): boolean => {
    const time = DATE.test(text) ? Date.parse(`${text}T00:00:00Z`) : NaN;

    return !Number.isNaN(time) && new Date(time).toISOString().startsWith(text);
};

const vReceipt = v.object({ receivedAt: v.number(), reference: v.string() });

/** Stores the declaration and queues its two mails, in one transaction. */
export const recordDeclaration = internalMutation
    .input({
        contract: v.string(),
        email: v.string(),
        endDate: v.optional(v.string()),
        kind: vDeclarationKind,
        locale: v.string(),
        name: v.string(),
        reason: v.optional(v.string()),
        reference: v.string(),
    })
    .output(vReceipt)
    .mutation(async ({ args, ctx }) => {
        const { page: recent } = await ctx.db.contractDeclarations.findMany({
            consistency: "primary",
            limit: MAX_DECLARATIONS_PER_ADDRESS,
            where: { createdAt: { gt: ctx.now - DAY_MS }, email: args.email },
        });

        if (recent.length >= MAX_DECLARATIONS_PER_ADDRESS) {
            throw new LunoraError("TOO_MANY_REQUESTS", "Too many declarations for this address today");
        }

        const declarationId = String(await ctx.db.insert("contractDeclarations", withoutUndefined({ ...args, createdAt: ctx.now })));

        await enqueueJobAfterCommit(
            ctx,
            internal.billing.declarations.confirmDeclaration,
            { declarationId },
            { once: { jobId: `declaration-confirm:${declarationId}` }, shardKey: ROOT_SHARD_KEY },
        );
        await enqueueJobAfterCommit(
            ctx,
            internal.billing.declarations.announceDeclaration,
            { declarationId },
            { once: { jobId: `declaration-announce:${declarationId}` }, shardKey: ROOT_SHARD_KEY },
        );

        return { receivedAt: ctx.now, reference: args.reference };
    });

/** Cancels (`cancel`, `terminate` for an important reason) or withdraws from a contract, for anybody. Answers with the moment it arrived. */
export const declareContractEnd = publicAction
    .input({
        contract: v.string().max(200),
        email: v.string().max(254),
        /** The day the contract is to end, `YYYY-MM-DD`. Without one it ends as early as it can. */
        endDate: v.optional(v.string().max(10)),
        kind: vDeclarationKind,
        /** The language of the page, for the confirmation. */
        locale: v.string().max(35),
        name: v.string().max(120),
        /** Only asked for when a contract is ended for an important reason. */
        reason: v.optional(v.string().max(500)),
    })
    .use(rateLimit("billing/declaration"))
    .output(vReceipt)
    .action(async ({ args, ctx }) => {
        const contract = oneLine(args.contract);
        const email = args.email.trim().toLowerCase();
        const name = oneLine(args.name);
        const endDate = args.kind === "withdraw" ? undefined : args.endDate || undefined;
        const reason = args.kind === "terminate" ? oneLine(args.reason ?? "") || undefined : undefined;

        if (contract === "" || name === "" || !EMAIL.test(email) || (endDate !== undefined && !isCalendarDate(endDate))) {
            throw new LunoraError("BAD_REQUEST", "Name, email address and contract are needed");
        }

        const receipt = await ctx.runMutation(internal.billing.declarations.recordDeclaration, {
            contract,
            email,
            endDate,
            kind: args.kind,
            locale: emailLocaleOf(args.locale) ?? DEFAULT_EMAIL_LOCALE,
            name,
            reason,
            reference: `NE-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
        });

        ctx.log.event("billing.contract_declaration", { kind: args.kind });

        return receipt;
    });

const vDeclaration = v.object({
    contract: v.string(),
    createdAt: v.number(),
    email: v.string(),
    endDate: v.optional(v.string()),
    kind: vDeclarationKind,
    locale: v.string(),
    name: v.string(),
    reason: v.optional(v.string()),
    reference: v.string(),
});

export const readDeclaration = internalQuery
    .input({ declarationId: v.string() })
    .output(v.union(vDeclaration, v.null()))
    .query(async ({ args: { declarationId }, ctx }) => {
        const row = await ctx.db.contractDeclarations.findFirst({
            consistency: "primary",
            where: { _id: ctx.db.asId("contractDeclarations", declarationId) },
        });

        if (!row) {
            return null;
        }

        const { contract, createdAt, email, endDate, kind, locale, name, reason, reference } = row;

        return { contract, createdAt, email, kind, locale, name, reference, ...(endDate && { endDate }), ...(reason && { reason }) };
    });

/** What is known here about the address, for the administrator only: it is no proof that the person who wrote is its owner. */
export const readAccountOf = internalQuery
    .input({ email: v.string() })
    .output(v.union(v.object({ subscriptionId: v.union(v.string(), v.null()), tier: v.string(), userId: v.string() }), v.null()))
    .query(async ({ args: { email }, ctx }) => {
        const user = await ctx.db.user.findFirst({ where: { email } });

        return user ? { subscriptionId: user.creemSubscriptionId ?? null, tier: user.baseTier ?? "free", userId: String(user._id) } : null;
    });

/** The confirmation the person gets, in the language of the page they used. */
export const confirmDeclaration = internalAction
    .input({ declarationId: v.string(), jobId: v.optional(v.string()) })
    .output(v.null())
    .action(async ({ args: { declarationId }, ctx }) => {
        const declaration = await ctx.runQuery(internal.billing.declarations.readDeclaration, { declarationId });

        if (declaration) {
            await sendContractDeclaration({ declaration, locale: emailLocaleOf(declaration.locale) ?? DEFAULT_EMAIL_LOCALE, to: declaration.email });
        }

        return null;
    });

/** The same declaration to every administrator, in German, with what the account says. */
export const announceDeclaration = internalAction
    .input({ declarationId: v.string(), jobId: v.optional(v.string()) })
    .output(v.null())
    .action(async ({ args: { declarationId }, ctx }) => {
        const declaration = await ctx.runQuery(internal.billing.declarations.readDeclaration, { declarationId });

        if (!declaration) {
            return null;
        }

        const administrators = administratorsOf(ADMIN);

        if (administrators.length === 0) {
            // Nobody would learn of it, and the person already has a confirmation: this must be seen in the logs.
            declarationLogger.error("A contract declaration reached nobody: ADMIN names no address", { declarationId, reference: declaration.reference });

            return null;
        }

        const account = await ctx.runQuery(internal.billing.declarations.readAccountOf, { email: declaration.email });
        const note = account
            ? `Konto mit dieser Adresse: ${account.userId}, Tarif ${account.tier}, Abo ${account.subscriptionId ?? "keines"}. Team-Abos stehen bei der Organisation. Identität prüfen, dann bei Creem ausführen.`
            : "Kein Konto mit dieser Adresse. Bei Creem nach Name und Adresse suchen.";

        for (const to of administrators) {
            await sendContractDeclaration({ declaration, locale: "de", operatorNote: note, to });
        }

        return null;
    });

/** Deletes rows whose six years are over, a page at a time. Safe to run twice. */
export const sweepExpiredDeclarations = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        const { page } = await ctx.db.contractDeclarations.findMany({ consistency: "primary", limit: SWEEP_PAGE, orderBy: [{ createdAt: "asc" }] });
        const due = page.filter((row) => declarationExpiresAt(row.createdAt) <= ctx.now);

        for (const row of due) {
            await ctx.db.delete("contractDeclarations", row._id);
        }

        if (due.length >= SWEEP_PAGE) {
            await ctx.scheduler.runAfter(0, internal.billing.declarations.sweepExpiredDeclarations, {});
        }

        return null;
    });
