/**
 * Gives back the files of messages that were deleted or edited, once the write that removed the reference has committed.
 *
 * A message row is in the shard's transaction, its file's count (`chatFiles.refcount`) is in D1 (`.global()`): a release made inside the
 * writing mutation stays when a later step of that mutation throws, and the rows come back. So the mutation schedules ONE job for its
 * rows, held in the shard's own outbox until the mutation commits (a throw drops it with the rows), and the job:
 *
 * 1. takes a claim for each message (`claimFileReleases`, shard rows only), in a transaction of its own that commits first,
 * 2. then takes the claimed messages' files off their counts (`applyFileReleases`), one conditional write for each file.
 *
 * A claim and a count are not one transaction, so the order is the whole point: a job killed between the two leaves those files counted too
 * long (never too low), and a job that runs again finds the claims taken and releases only what no earlier run took. The work is cut into
 * chunks so that a kill costs at most one chunk. The job reads nothing of the thread, the message or the account: a chat or an account that
 * is gone by then changes nothing. Reasoning and limits: `docs/agents/backend-lunora.md#file-counts-are-never-too-low`.
 */
import { v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import { internalAction, internalMutation, type MutationCtx as MutationContext } from "../_generated/server";
import { claimOnce } from "../lib/claim-once";
import { runAfterWithRetry } from "../lib/shard-scheduler";
import { releaseRefcounts } from "./files";

/** `idempotencyClaims` scope of a release: one row for each message that named a file, or for each edit that dropped one. */
export const FILE_RELEASE_SCOPE = "file-release";

/**
 * How long a claim lives. It must outlast every run of its job: the job is retried {@link FILE_RELEASE_RETRY} times over about half an hour,
 * so a week leaves room for a parked job run by hand. Past it a run would find no claim and release again. The shard's hourly sweep reaps it
 * (`purgeExpiredClaims`). No `userId` on the row: the account erasure deletes claims tagged with one, and a job may still be waiting then.
 */
export const FILE_RELEASE_CLAIM_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** The job's retries: bounded, because a claim outlives them (see {@link FILE_RELEASE_CLAIM_TTL_MS}). A job past them is parked and its files stay counted. */
export const FILE_RELEASE_RETRY = { backoff: "exponential", baseMs: 60_000, maxAttempts: 5 } as const;

/** Messages one claim call takes: shard rows only, so no D1 statement. */
export const FILE_CLAIMS_PER_CALL = 50;

/** Files one release call writes: two D1 statements each and one read a batch, inside the invocation's 50. */
export const FILES_RELEASED_PER_CALL = 20;

/** Shard calls one run of the job may make: an action's budget is 40 (`SWEEP_CALL_BUDGET`, under the 50 subrequests of a Free-plan invocation). What is left goes to a job of its own. */
export const FILE_RELEASE_CALLS_PER_RUN = 30;

/** What one message (or one edit of it) held: `key` says which, and the files are those it no longer names. */
export interface FileRelease {
    fileIds: Id<"chatFiles">[];
    key: string;
}

const vFileRelease = v.object({ fileIds: v.array(v.id("chatFiles")), key: v.string() });

const vFileCount = v.object({ count: v.number(), fileId: v.id("chatFiles") });

/**
 * Schedules the job for the releases of one write, from the mutation that removed the rows: one job however many messages, none when no
 * message held a file. It runs after the mutation commits and not at all when the mutation throws.
 */
export const scheduleFileReleases = async (context: Pick<MutationContext, "scheduler">, releases: FileRelease[]): Promise<void> => {
    const held = releases.filter((release) => release.fileIds.length > 0);

    if (held.length === 0) {
        return;
    }

    await runAfterWithRetry(context.scheduler, 0, internal.agent.file_release.releaseDeletedFiles, { releases: held }, FILE_RELEASE_RETRY);
};

/** The chunks the job takes one after the other: up to {@link FILE_CLAIMS_PER_CALL} messages, and no more files than one release call writes unless one message alone names more. */
export const releaseChunks = (releases: FileRelease[]): FileRelease[][] => {
    const chunks: FileRelease[][] = [];
    let chunk: FileRelease[] = [];
    let files = new Set<string>();

    for (const release of releases) {
        const joined = new Set([...files, ...release.fileIds]);

        if (chunk.length > 0 && (chunk.length >= FILE_CLAIMS_PER_CALL || joined.size > FILES_RELEASED_PER_CALL)) {
            chunks.push(chunk);
            chunk = [];
            files = new Set();
        }

        chunk.push(release);

        for (const fileId of release.fileIds) {
            files.add(fileId);
        }
    }

    if (chunk.length > 0) {
        chunks.push(chunk);
    }

    return chunks;
};

/**
 * The chunks one run takes and the releases it leaves to the next: chunks while their calls (one claim and at most one release call for each
 * {@link FILES_RELEASED_PER_CALL} files) fit {@link FILE_RELEASE_CALLS_PER_RUN}, and always the first, so every run makes progress.
 */
export const planRun = (releases: FileRelease[]): { rest: FileRelease[]; run: FileRelease[][] } => {
    const chunks = releaseChunks(releases);
    const run: FileRelease[][] = [];
    let calls = 0;

    for (const chunk of chunks) {
        const files = new Set(chunk.flatMap((release) => release.fileIds)).size;
        const cost = 1 + Math.ceil(files / FILES_RELEASED_PER_CALL);

        if (run.length > 0 && calls + cost > FILE_RELEASE_CALLS_PER_RUN) {
            break;
        }

        run.push(chunk);
        calls += cost;
    }

    return { rest: chunks.slice(run.length).flat(), run };
};

/** Takes the claim of each message in the chunk; answers, for the messages it won, how many of them named each file. A claim held already is a release made. */
export const claimFileReleases = internalMutation
    .input({ releases: v.array(vFileRelease) })
    .output(v.array(vFileCount))
    .mutation(async ({ args, ctx }) => {
        const counts = new Map<Id<"chatFiles">, number>();

        for (const release of args.releases) {
            if (!(await claimOnce(ctx, FILE_RELEASE_SCOPE, release.key, FILE_RELEASE_CLAIM_TTL_MS))) {
                continue;
            }

            const distinct = new Set(release.fileIds);

            for (const fileId of distinct) {
                counts.set(fileId, (counts.get(fileId) ?? 0) + 1);
            }
        }

        return [...counts].map(([fileId, count]) => {
            return { count, fileId };
        });
    });

/** Takes each file's count off its row. D1 only: a failure here is logged and leaves the count too high. */
export const applyFileReleases = internalMutation
    .input({ counts: v.array(vFileCount) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await releaseRefcounts(ctx, new Map(args.counts.map(({ count, fileId }) => [fileId, count])));

        return null;
    });

/**
 * The job {@link scheduleFileReleases} schedules. Safe to run again: a message whose claim is taken is skipped. A run takes the chunks that fit
 * its calls ({@link planRun}) and, last, schedules a job for the rest: a run cut off before that is tried again with the same releases.
 */
export const releaseDeletedFiles = internalAction
    .input({ releases: v.array(vFileRelease) })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        const { rest, run } = planRun(args.releases);

        for (const chunk of run) {
            const won = await ctx.runMutation(internal.agent.file_release.claimFileReleases, { releases: chunk });

            for (let start = 0; start < won.length; start += FILES_RELEASED_PER_CALL) {
                await ctx.runMutation(internal.agent.file_release.applyFileReleases, { counts: won.slice(start, start + FILES_RELEASED_PER_CALL) });
            }
        }

        if (rest.length > 0) {
            await runAfterWithRetry(ctx.scheduler, 0, internal.agent.file_release.releaseDeletedFiles, { releases: rest }, FILE_RELEASE_RETRY);
        }

        return null;
    });
