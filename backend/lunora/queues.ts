/**
 * The jobs queue (`@lunora/queue`): agent runs, task rounds, eval cases and
 * coding-agent steps, enqueued with `lib/job-queue.ts:enqueueJob`.
 *
 * Why a queue at all: a `ctx.scheduler` job is dispatched by a SchedulerDO whose
 * alarm keeps at most six in flight and awaits each to the end (`backend/AGENTS.md`,
 * "Scheduler lanes"; anolilab/lunora#793 lifted it from one). A queue consumer instead
 * runs up to `maxConcurrency` invocations at once, so one user's agent run no
 * longer holds up everyone else's.
 *
 * The tuning below is what codegen can read (static literals only) and what
 * `lunora dev` reconciles into `wrangler.jsonc`; `alchemy.run.ts` reads the same
 * fields off these exports for the deploy. Batch size and batch wait are NOT
 * declared here: they differ between dev and the deploy on purpose, and a
 * declared field is rewritten on every `lunora dev`. Concurrency is not either,
 * only because the deploy reads it elsewhere (`lib/job-queue-config.ts`).
 *
 * - `maxRetries: 2` — delivery is at-least-once and a failed dispatch is
 *   retried; every job the queue carries is idempotent under redelivery (see
 *   `lib/job-queue.ts`). Cloudflare moves the message to the DLQ after
 *   `maxRetries + 1` deliveries, so this number is the whole policy.
 *   `@lunora/queue` also reads it to spot a message's last delivery.
 * - A dispatch that fails DETERMINISTICALLY (the function answered 400, 403,
 *   404 or 422) is acked and logged by `@lunora/queue` rather than retried
 *   into the DLQ — a retry would fail identically.
 */
import { defineQueue } from "@lunora/queue";
import type { QueueMessage } from "@lunora/queue";

import { isSafeJobPath } from "./lib/document-job-id";
import { CONSUME_EXTRACTION_MESSAGE_REF, CONSUME_KNOWLEDGE_MESSAGE_REF } from "./lib/document-jobs-refs";
import { withTransportRetry } from "./lib/job-dispatch";
import { LAPSE_UNCLAIMED_JOB_REF, RUN_JOB_ONCE_REF } from "./lib/job-once-refs";
import { JOB_DISPATCH_TIMEOUT_MS } from "./lib/job-queue-config";

/** One job: the function to dispatch, its args, and the shard it runs on (`__root__` when unset). */
export interface JobMessage {
    args: Record<string, unknown>;
    functionPath: string;
    shardKey?: string;
}

/**
 * Dispatches each message through `/_lunora/scheduler/dispatch` — the path the SchedulerDO uses — on the shard it
 * names, and acks it on success. A batch's messages run concurrently. Every message is settled before the first failure
 * is rethrown, so one slow job cannot be cut short by a sibling's error; the rethrow is what lets `@lunora/queue` retry
 * it (or ack it, for a deterministic failure).
 */
const dispatchBatch = async (batch: { messages: ReadonlyArray<QueueMessage<JobMessage>> }): Promise<void> => {
    const results = await Promise.allSettled(
        batch.messages.map(async (message) => {
            const { args, functionPath, shardKey } = message.body;

            await withTransportRetry(
                // `message.run`, not `ctx.run`: it pins the call to this message
                // (failure attribution, replay dedup). The 30s default timeout
                // would cut a long agent run short.
                async () =>
                    await message.run({ __lunoraRef: functionPath }, args, {
                        timeoutMs: JOB_DISPATCH_TIMEOUT_MS,
                        ...(shardKey !== undefined && { shardKey }),
                    }),
                `${functionPath} (message ${message.id})`,
            );
            message.ack();
        }),
    );
    const failure = results.find((result) => result.status === "rejected");

    if (failure) {
        throw failure.reason;
    }
};

export const jobs = defineQueue<JobMessage>({
    deadLetterQueue: "neore-backend-jobs-dlq",
    handler: async (_ctx, batch) => await dispatchBatch(batch),
    maxRetries: 2,
    name: "neore-backend-jobs",
    retryDelay: 5,
});

/**
 * One-shot and worker sub-agent runs (`sub-agents/execute.ts`), apart from `jobs` because a lead may wait for them from
 * inside a `jobs` invocation (`chat/tools/wait-for-sub-agents.ts`). Nothing on this queue waits for another job.
 */
export const subAgents = defineQueue<JobMessage>({
    deadLetterQueue: "neore-backend-jobs-dlq",
    handler: async (_ctx, batch) => await dispatchBatch(batch),
    maxRetries: 2,
    name: "neore-backend-sub-agents",
    retryDelay: 5,
});

/**
 * What to run for a dead-lettered `runJobOnce` message (`lib/job-once.ts`): `lapseUnclaimedJob` with the job's id and its `onLapse`, which
 * takes the job's claim first and runs the lapse handler only when no delivery ever claimed the job. A job the queue gave up on before ANY
 * delivery claimed it has no lease, so the reaper never sees it and its media charge (`chat/media-refund.ts`) would stay spent for nothing.
 * `undefined` for any other message.
 */
export const lapseOfDeadJob = (body: JobMessage | undefined): { args: Record<string, unknown>; target: string } | undefined => {
    if (body?.functionPath !== RUN_JOB_ONCE_REF) {
        return undefined;
    }

    const { jobId, onLapse, userId } = body.args as { jobId?: unknown; onLapse?: { args?: unknown; target?: unknown }; userId?: unknown };

    if (typeof jobId !== "string" || typeof onLapse?.target !== "string") {
        return undefined;
    }

    return {
        args: {
            jobId,
            onLapse: { ...(typeof onLapse.args === "string" && { args: onLapse.args }), target: onLapse.target },
            ...(typeof userId === "string" && { userId }),
        },
        target: LAPSE_UNCLAIMED_JOB_REF,
    };
};

/**
 * The DLQ: logs what gave up and runs the lapse of a once-job no delivery claimed (`lapseOfDeadJob`), then acks. A lapse whose dispatch fails
 * is retried, not acked: nothing else would ever see that job (it has no lease for the reaper), so its refund and failed reply would be lost.
 * A replay is safe (`lapseUnclaimedJob` takes the job's claim, so it runs once). After `maxRetries` it is dropped, with the error logged.
 */
export const jobsDeadLetters = defineQueue<JobMessage>({
    handler: async (_ctx, batch) => {
        for (const message of batch.messages) {
            console.error(`[jobs] dead-lettered ${message.body?.functionPath ?? "<unknown>"} (message ${message.id})`);

            const lapse = lapseOfDeadJob(message.body);

            if (lapse) {
                try {
                    await message.run({ __lunoraRef: lapse.target }, lapse.args, {
                        timeoutMs: JOB_DISPATCH_TIMEOUT_MS,
                        ...(message.body.shardKey !== undefined && { shardKey: message.body.shardKey }),
                    });
                } catch (error) {
                    console.error(`[jobs] the lapse handler of a dead-lettered job failed (message ${message.id}); trying again:`, error);
                    message.retry();

                    continue;
                }
            }

            message.ack();
        }
    },
    maxRetries: 3,
    name: "neore-backend-jobs-dlq",
    retryDelay: 30,
});

/** What the document-jobs Worker sends (`services/document-jobs/src/messages.ts`), read as far as the backend uses it. */
export interface DocumentExtractionMessage {
    fileId: string;
    jobId: string;
    pagesDone: number;
    pagesTotal: number;
    reason?: string;
    type: "done" | "failed" | "progress";
}

const TYPES: ReadonlySet<unknown> = new Set(["done", "failed", "progress"]);

/** A knowledge file's id to the Worker: `knowledge:<userId>:<knowledgeFileId>`. Every other id is a chat file's. */
const KNOWLEDGE_FILE_REF = /^knowledge:([\w-]{1,64}):([\w-]{1,64})$/u;

/**
 * The function a message goes to, its args, and the shard it runs on: a chat file's on the root shard, a knowledge file's on its
 * uploader's, which holds its row.
 */
export const extractionDispatchOf = (message: DocumentExtractionMessage): { args: Record<string, unknown>; ref: string; shardKey?: string } => {
    const knowledge = KNOWLEDGE_FILE_REF.exec(message.fileId);

    if (!knowledge) {
        return { args: { ...message }, ref: CONSUME_EXTRACTION_MESSAGE_REF };
    }

    const [fileRef, userId, fileId] = knowledge;

    return { args: { ...message, fileId, fileRef }, ref: CONSUME_KNOWLEDGE_MESSAGE_REF, shardKey: userId };
};

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** The message, or `undefined` for a body that is not one: nothing is applied from it. */
export const parseDocumentExtractionMessage = (body: unknown): DocumentExtractionMessage | undefined => {
    if (typeof body !== "object" || body === null) {
        return undefined;
    }

    const { fileId, jobId, pagesDone, pagesTotal, reason, type } = body as Record<string, unknown>;

    if (
        typeof fileId !== "string" ||
        typeof jobId !== "string" ||
        !isSafeJobPath(fileId, jobId) ||
        !TYPES.has(type) ||
        !isCount(pagesDone) ||
        !isCount(pagesTotal) ||
        (reason !== undefined && typeof reason !== "string")
    ) {
        return undefined;
    }

    return {
        fileId,
        jobId,
        pagesDone,
        pagesTotal,
        ...(reason !== undefined && { reason: reason.slice(0, 64) }),
        type: type as DocumentExtractionMessage["type"],
    };
};

/**
 * Progress, done and failed messages of the document-jobs Worker (`services/document-jobs`), at least once and not in order. Each valid message
 * is handed to `agent/extraction-jobs.ts#consumeExtractionMessage`, or for a knowledge file to
 * `knowledge/extraction-jobs.ts#consumeKnowledgeExtractionMessage` on its uploader's shard ({@link extractionDispatchOf}); each applies it in
 * one mutation that drops what is not for the row's current job; a malformed body is logged and acked, since nothing can be applied from it and a retry would be the same. The queue exists only where the
 * Worker is deployed (`alchemy.run.ts`, `DOCUMENT_JOBS_ENABLED`), and its consumer and dead-letter queue are declared there, not here: the
 * messages are the Worker's, not Lunora's, so there is no `JobMessage` and no `runJobOnce` around them.
 */
export const documentExtractions = defineQueue<unknown>({
    handler: async (_ctx, batch) => {
        const results = await Promise.allSettled(
            batch.messages.map(async (message) => {
                const parsed = parseDocumentExtractionMessage(message.body);

                if (parsed === undefined) {
                    console.error(`[document-extractions] dropped a malformed message (message ${message.id})`);
                    message.ack();

                    return;
                }

                const { args, ref, shardKey } = extractionDispatchOf(parsed);

                await withTransportRetry(
                    async () =>
                        await message.run({ __lunoraRef: ref }, args, { timeoutMs: JOB_DISPATCH_TIMEOUT_MS, ...(shardKey !== undefined && { shardKey }) }),
                    `${ref} (message ${message.id})`,
                );
                message.ack();
            }),
        );
        const failure = results.find((result) => result.status === "rejected");

        if (failure) {
            throw failure.reason;
        }
    },
    maxRetries: 3,
    // A literal, as codegen reads it: the name `alchemy.run.ts` creates the queue under (`deploy-env-bindings.test.ts` pins them together).
    name: "document-extractions",
    retryDelay: 10,
});
