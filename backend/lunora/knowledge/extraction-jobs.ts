/**
 * Reading a knowledge file through the container-backed jobs Worker (`services/document-jobs`) and indexing what it read in batches.
 *
 * Who may write a file's row, state by state, is the table "ROW WRITE RULES" above `updateFileStatus` in `knowledge/functions.ts`.
 */
import { v } from "lunorash/server";

import { internalAction } from "../_generated/server";
import { jobOutputPrefix } from "../agent/extraction-assemble";
import { DOCUMENT_JOBS_SECRET } from "../env";
import { deleteObjectsExcept } from "../lib/delete-objects-except";
import { isSafeJobPath } from "../lib/document-job-id";
import { createDocumentJobsClient } from "../lib/document-jobs-client";
import { isServiceBound, serviceFetch, type ServicesContext } from "../lib/services";

const canCallWorker = (ctx: ServicesContext): boolean => DOCUMENT_JOBS_SECRET !== "" && isServiceBound(ctx, "documentJobs");

const jobsClient = (ctx: ServicesContext) => createDocumentJobsClient(serviceFetch(ctx, "documentJobs"), DOCUMENT_JOBS_SECRET);

/**
 * Tells the Worker to stop a job and deletes what it wrote: `job` its own prefix (a failed run), `file` everything under the file's
 * `extracted/` prefix (the file is being removed). The prefix is emptied after the Worker answered; when it could not be reached this
 * throws after the purge, and the scheduler tries again (a job ends by itself within two hours).
 */
export const stopKnowledgeJob = internalAction
    .input({ fileRef: v.string(), jobId: v.string(), purge: v.union(v.literal("file"), v.literal("job")) })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        if (!isSafeJobPath(args.fileRef, args.jobId)) {
            return null;
        }

        const stopped = canCallWorker(ctx) ? await jobsClient(ctx).cancel(args.jobId) : true;

        await deleteObjectsExcept(ctx.storage, args.purge === "file" ? `extracted/${args.fileRef}/` : jobOutputPrefix(args.fileRef, args.jobId), null);

        if (!stopped) {
            throw new Error(`Could not tell the document-jobs Worker to stop job ${args.jobId}`);
        }

        return null;
    });
