/**
 * Memory Compression Pipeline
 *
 * When a thread accumulates many memories, consolidate related ones into
 * higher-level synthesized facts to prevent memory table bloat and surface
 * higher-signal knowledge.
 *
 * Inspired by claude-mem's session-end summarization approach.
 */
import { generateText, Output } from "ai";
import { v } from "lunorash/server";
import z from "zod/v4";

import { internal } from "../_generated/internal";
import type { Id } from "../_generated/dataModel";
import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { patchThread } from "../agent/table-writes";
import { loadModelFilterRules } from "../chat/lib/model-filter-rules";
import { jobPolicySpace, type PolicySpace } from "../chat/lib/policy-space";
import { gatewayFetch } from "../lib/services";
import { getUtilityModel } from "../lib/utility-model";
import { withUserSensitiveTerms } from "../chat/lib/sensitive-terms-read";
import { inOrganizationReach, vOrganizationReach } from "./organization-scope";
import { logRedaction, redactMemoryFacts } from "./redact";
import { MEMORY_TYPE_GUIDE, MEMORY_TYPES } from "./taxonomy";
import { factDatesOf, hasFactDates } from "./dates";
import { recentlyRestored } from "./reflection-logic";
import { rowScope, sameScope } from "./retrieve-ranking";

const COMPRESSION_SYSTEM_PROMPT = `You are a memory consolidation system. Given a list of related memories, synthesize them into a smaller set of high-quality, comprehensive facts.

Guidelines:
- Merge overlapping or complementary facts into single, richer statements
- Preserve specificity — don't make facts vaguer in order to merge them
- Keep separate facts that are genuinely distinct
- Output 3-6 consolidated facts maximum
- Write in third-person, present tense
- For each fact, list in "sources" the numbers of the memories it was built from

${MEMORY_TYPE_GUIDE}`;

// ============================================================================
// Types
// ============================================================================

export type ThreadMemory = {
    _id: string;
    confidence?: number | null;
    dated?: boolean;
    importance?: number | null;
    memory: string;
    pinned?: boolean;
    source?: string | null;
    type: string;
    updatedAt?: number | null;
};

// ============================================================================
// Config
// ============================================================================

/**
 * Minimum number of thread memories before compression is considered.
 */
const COMPRESSION_THRESHOLD = 15;

/**
 * Only compress memories that haven't been compressed recently (1 hour cooldown).
 */
const COMPRESSION_COOLDOWN_MS = 60 * 60 * 1000;

/**
 * How long a compression lock is held before it expires (allows crash recovery).
 * Shorter than the cooldown so a failed compression can be retried within the hour.
 */
const COMPRESSION_LOCK_MS = 15 * 60 * 1000; // 15 minutes

// ============================================================================
// Schema
// ============================================================================

const compressedFactSchema = z.object({
    confidence: z.int().min(50).max(100),
    importance: z.int().min(30).max(100),
    memory: z.string(),
    // 1-based numbers of the input memories the fact merges, for its evidence.
    sources: z.array(z.int()).optional(),
    type: z.enum(MEMORY_TYPES),
});

/**
 * The inputs a compressed fact names, whose newest quote becomes its evidence when it is saved, each with the text the
 * synthesis read (`memory`): a row revised since no longer backs the wording. Numbers out of range are ignored; a fact
 * that names none valid gets no quote, never a guess.
 */
export const compressedEvidenceSources = (
    sources: ReadonlyArray<number> | undefined,
    inputs: ReadonlyArray<ThreadMemory>,
): { id: Id<"memories">; memory: string }[] =>
    (sources ?? [])
        .filter((n) => n >= 1 && n <= inputs.length)
        .map((n) => {
            const input = inputs[n - 1]!;

            return { id: input._id as Id<"memories">, memory: input.memory };
        });

// ============================================================================
// Compression Lock (H1 race condition fix)
// ============================================================================

export const tryStartCompression = internalMutation
    .input({ threadId: v.id("threads") })
    .output(v.boolean())
    .mutation(async ({ args, ctx }) => {
        const thread = await ctx.db.get("threads", args.threadId);

        if (!thread) {
            return false;
        }

        if (thread.lastCompressionStartedAt) {
            const age = ctx.now - thread.lastCompressionStartedAt;

            if (age < COMPRESSION_LOCK_MS) {
                return false; // Lock still held by another concurrent run
            }
        }

        // Atomically claim the slot
        await patchThread(ctx.db, args.threadId, { lastCompressionStartedAt: ctx.now });

        return true;
    });

// ============================================================================
// Internal Query: fetch thread memories with metadata
// ============================================================================

export const getThreadMemoriesForCompression = internalQuery
    .input({
        botId: v.optional(v.string()),
        // Only the rows of the compressing run's own organization (or the person's own), as a write matches: a summary is a new
        // row of one organization and never folds in a row of another.
        ...vOrganizationReach,
        threadId: v.id("threads"),
        userId: v.string(),
    })
    .query(async ({ args, ctx }) => {
        const memories = await ctx.db
            .query("memories")
            .withIndex("threadId", (q) => q.eq("threadId", args.threadId))
            .take(500); // safety cap — prevents OOM on very long threads

        // Only active (non-superseded) memories from this thread
        return (
            memories
                // Only the same scope compresses together: a bot's memories with that bot's, the user's with the user's.
                // A row the person brought back recently stays as they chose it (`RESTORED_PROTECTION_MS`).
                .filter(
                    (m) =>
                        m.userId === args.userId &&
                        !m.supersededBy &&
                        !recentlyRestored(m, ctx.now) &&
                        sameScope(m, rowScope({ botId: args.botId })) &&
                        inOrganizationReach(m, { ...args, organizationOnly: true }),
                )
                .map((m) => {
                    return {
                        _id: m._id,
                        confidence: m.confidence,
                        // Compression rewrites text without dates, so a dated fact is kept as it is.
                        dated: hasFactDates(factDatesOf(m)),
                        importance: m.importance,
                        memory: m.memory,
                        pinned: m.pinned === true,
                        source: m.source,
                        type: m.type as string,
                        updatedAt: m.updatedAt,
                    };
                })
        );
    });

// ============================================================================
// Main Actions
// ============================================================================

export const maybeCompressThreadMemories = internalAction
    .input({
        botId: v.optional(v.string()),
        /** The space the extraction resolved (`organizationId`) and the chat's owner (`policyUserId`): this job runs where the chat may not be. */
        organizationId: v.optional(v.string()),
        policyUserId: v.optional(v.string()),
        threadId: v.id("threads"),
        userId: v.string(),
    })
    .action(async ({ args, ctx }) => {
        const threadMemories = (await ctx.runQuery(internal.memory.compress.getThreadMemoriesForCompression, {
            botId: args.botId,
            ...(args.organizationId && { organizationId: args.organizationId }),
            threadId: args.threadId,
            userId: args.userId,
        })) as ThreadMemory[];

        if (threadMemories.length < COMPRESSION_THRESHOLD) {
            return;
        }

        // Check if we've compressed this thread recently
        const mostRecentCompressed = threadMemories
            .filter((m: ThreadMemory) => m.source === "compressed")
            .toSorted((a: ThreadMemory, b: ThreadMemory) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];

        if (mostRecentCompressed?.updatedAt) {
            const timeSinceLastCompression = Date.now() - mostRecentCompressed.updatedAt;

            if (timeSinceLastCompression < COMPRESSION_COOLDOWN_MS) {
                return;
            }
        }

        await ctx.runAction(internal.memory.compress.compressThreadMemories, {
            botId: args.botId,
            ...(args.organizationId && { organizationId: args.organizationId }),
            ...(args.policyUserId && { policyUserId: args.policyUserId }),
            threadId: args.threadId,
            userId: args.userId,
        });
    });

export const compressThreadMemories = internalAction
    .input({
        botId: v.optional(v.string()),
        /** The space the extraction resolved and the chat's owner: this job runs where the chat may not be (`jobPolicySpace`). */
        organizationId: v.optional(v.string()),
        policyUserId: v.optional(v.string()),
        threadId: v.id("threads"),
        userId: v.string(),
    })
    .action(async ({ args, ctx }) => {
        // Acquire atomic lock to prevent concurrent compression runs on the same thread (H1).
        // The runtime's optimistic concurrency guarantees only one caller wins the read-then-write in tryStartCompression.
        const claimed = await ctx.runMutation(internal.memory.compress.tryStartCompression, {
            threadId: args.threadId,
        });

        if (!claimed) {
            return; // Another compression is already in progress
        }

        // The chat's own space decides the rules the rows are sent under and the organization of the rows folded together and of the summary.
        let space: PolicySpace;

        try {
            space = await jobPolicySpace(ctx, args.threadId, args);
        } catch (error) {
            console.error("[memory/compress] The chat's space could not be read:", error);

            return;
        }

        const threadMemories = (await ctx.runQuery(internal.memory.compress.getThreadMemoriesForCompression, {
            botId: args.botId,
            ...(space.organizationId && { organizationId: space.organizationId }),
            threadId: args.threadId,
            userId: args.userId,
        })) as ThreadMemory[];

        // Skip manually-added, pinned and dated memories; only compress undated auto-extracted ones. A row saved before redaction
        // existed goes to the model redacted, and one that is nothing but a secret stays out: it is neither sent nor
        // superseded, so the model never restates it and one such row cannot block every later run.
        const autoMemories = redactMemoryFacts(threadMemories.filter((m: ThreadMemory) => m.source === "auto" && !m.pinned && !m.dated)).facts;

        if (autoMemories.length < COMPRESSION_THRESHOLD) {
            return;
        }

        const memoriesList = autoMemories.map((m: ThreadMemory, index) => `${index + 1}. [${m.type}] ${m.memory}`).join("\n");

        // LLM synthesis
        let synthesizedFacts: z.infer<typeof compressedFactSchema>[] = [];
        let usage: { inputTokens?: number; outputTokens?: number };

        try {
            const model = await withUserSensitiveTerms(
                ctx,
                args.userId,
                await getUtilityModel(gatewayFetch(ctx), {
                    rules: await loadModelFilterRules(ctx, args.userId, space),
                    threadId: args.threadId,
                    userId: args.userId,
                }),
            );
            const result = await generateText({
                model,
                output: Output.object({
                    schema: z.object({
                        facts: z.array(compressedFactSchema),
                    }),
                }),
                prompt: `MEMORIES TO CONSOLIDATE:\n${memoriesList}\n\nSynthesize these into a smaller set of high-quality facts.`,
                system: COMPRESSION_SYSTEM_PROMPT,
            });

            usage = result.usage;

            if (result.output?.facts) {
                const redaction = redactMemoryFacts(result.output.facts);

                logRedaction(ctx.log, "compress", redaction);
                // A fact dropped as nothing but a secret would leave the rows it replaces retired with nothing in their place.
                synthesizedFacts = redaction.dropped > 0 ? [] : redaction.facts;
            }
        } catch (error) {
            console.error("[memory/compress] LLM compression failed:", error);

            return;
        }

        ctx.log.event("memory.compress_thread", {
            inputMemories: autoMemories.length,
            inputTokens: usage.inputTokens,
            outputFacts: synthesizedFacts.length,
            outputTokens: usage.outputTokens,
        });

        if (synthesizedFacts.length === 0 || synthesizedFacts.length >= autoMemories.length) {
            // No compression gain
            return;
        }

        // Mark all original auto-memories as superseded by the first new memory (chain anchor)
        // then save the synthesized set
        const oldIds = autoMemories.map((m: ThreadMemory) => m._id as Id<"memories">);

        // Save compressed memories
        await ctx.runMutation(internal.memory.functions.saveMemoryBatch, {
            // The originals are checked and retired in the same write as the facts that replace them.
            compressedFrom: oldIds,
            // `supersedes: undefined` is explicit — a nested `v.optional()`
            // renders as a required key.
            memories: synthesizedFacts.map((f) => {
                return {
                    botId: args.botId,
                    confidence: f.confidence,
                    // Read at save time from the rows themselves: a quote cleared or a row deleted during synthesis stays gone.
                    evidence: undefined,
                    evidenceFrom: compressedEvidenceSources(f.sources, autoMemories),
                    importance: f.importance,
                    memory: f.memory,
                    // The summary belongs to the organization of the rows it folds (all of the chat's own).
                    ...(space.organizationId && { organizationId: space.organizationId }),
                    source: "compressed" as const,
                    supersedes: undefined,
                    threadId: args.threadId,
                    type: f.type,
                    userId: args.userId,
                };
            }),
        });
    });
