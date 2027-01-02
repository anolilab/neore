/**
 * GDPR data export.
 *
 * On `@lunora/workflow` — a real durable workflow over Cloudflare Workflows, not
 * the scheduler shim this file briefly used. Every `ctx.step.do(name, …)` is a
 * checkpoint: if the isolate dies between "collect files" and "generate export",
 * the retry resumes at "generate export" with the earlier results replayed from
 * the durable log rather than recollected.
 *
 * That matters here specifically. The collect steps are expensive reads over a
 * user's whole history, and `generateExportFile` writes to R2 — re-running the
 * whole thing on a transient failure would cost the reads again and risk a second
 * orphaned object.
 *
 * Step names are stable identifiers in the durable log. Renaming one makes
 * in-flight instances resume at the wrong place, so treat them as a contract.
 */
import type { WorkflowConfig } from "@lunora/workflow";
import { LunoraError } from "lunorash/server";

import { internal } from "../../_generated/internal";
import type { Id } from "../../_generated/dataModel";
import { gdprLogger } from "../../lib/logger";
import { onUserShard } from "../../lib/workflow-shard";
import { stepDedupId } from "./dedup-id";
import type { BrowserExportCursor } from "../../browser/gdpr";
import { browserExportPageKey, browserExportPrefix, storeAllBrowserPages } from "../../browser/export-pages";
import { type RevocationResume, revocationsExportObjectKey, revocationsExportPageKey, storeRevocationPages } from "../../public-api/export-pages";
import { GrantRevisionsExportError, grantRevisionsExportPageKey, storeAllGrantRevisionPages } from "../../agent/export-pages";
import { projectNotesExportKey } from "../../project-notes/limits";
import { contentProposalsExportKey } from "../../content-proposals/gdpr";
import { workflowsExportKey } from "../../workflow/export";
import { learnedSkillsExportKey } from "../../skills/gdpr";
import { collectAllCodingAgentRuns } from "../../coding-agents/export-pages";
import {
    collectAllFindings,
    collectAllGuides,
    collectAllPullRequestThreads,
    collectAllQueueSkips,
    collectAllReviewDrafts,
    collectAllViewedMarks,
} from "../../source-control/export-pages";
import { issueLinksExportKey } from "../../source-control/gdpr";
import { storeAllTaskSuggestionPages, taskSuggestionsExportPageKey } from "../../tasks/export-pages";
import { RECORD_SECTIONS, recordsExportKey } from "../records-export";
import { clearUsagePieces, collectUsageExport, UsageExportError, type UsageExportIo, type UsagePageSummary, usageObjectKey } from "../usage-export-steps";

export interface ExportParams {
    requestId: Id<"gdprRequests">;
    /** Set on a successor run: where the removed hosts' pages go on (the first run stored the pages before it). */
    resume?: RevocationResume;
    userEmail: string;
    userId: string;
}

/** The user-facing reason a failed export shows; never the raw error. */
export const exportFailureMessage = (error: unknown): string => {
    if (error instanceof UsageExportError && error.reason === "changed") {
        return "Your usage kept changing while the export was written; request the export again";
    }

    if (error instanceof UsageExportError && error.reason === "too-large") {
        return "Your usage history is too large to export in one file; contact support";
    }

    if (error instanceof GrantRevisionsExportError) {
        return "Your sharing history is too large to export in one file; contact support";
    }

    return error instanceof LunoraError && error.code === "PAYLOAD_TOO_LARGE"
        ? "Your export is larger than the 32 MB limit; contact support"
        : "Failed to generate export file";
};

export const dataExportWorkflowConfig: WorkflowConfig<ExportParams, void> = {
    handler: async (workflowContext): Promise<void> => {
        // Every step works on this user's rows, which live on their shard.
        const context = onUserShard(workflowContext, workflowContext.params.userId);
        const { requestId, userEmail, userId } = context.params;
        // Scoped to this instance, so a fresh instance for the same request collects again.
        const scope = `${requestId}:${context.event.instanceId}`;

        /**
         * Progress writes are deliberately NOT checkpointed — idempotent and cheap. A write is refused once the request is cancelled or
         * failed, so a cancelled export cannot be brought back; a completed request accepts its completion again, so a replay goes on to
         * the notice and the audit. The result is `false` when it was refused.
         */
        const progress = async (patch: {
            currentStep?: string;
            errorMessage?: string;
            progress?: number;
            revocationsStorageId?: Id<"_storage">;
            status?: "cancelled" | "completed" | "failed" | "pending" | "processing";
            storageId?: Id<"_storage">;
        }): Promise<boolean> =>
            // Keyed by its own content, not by its position: a replay that skips a cached step shifts later positional ids, which would
            // hand a refused completion an earlier write's result.
            (await context.run(
                internal.gdpr.functions.updateRequestProgress,
                { fromStatus: ["pending", "processing", "completed"], requestId, ...patch },
                { dedupId: stepDedupId(scope, `progress:${JSON.stringify(patch)}`) },
            )) as boolean;

        await progress({ currentStep: "collecting_profile", progress: 10, status: "processing" });
        // Where this run stores its browser pages (`browser/export-pages.ts`).
        const browserPrefix = browserExportPrefix(userId, scope);

        // `context.run` is typed `Promise<unknown>` — the runner does not thread a
        // function's return type through — so `step.do` infers `unknown` and the
        // guard below narrows it to `{}`. Cast at the boundary, same as
        // `chat-import/workflows/import-workflow.ts` does. The value is the R2
        // object key `generateExportFile` returns.
        // The run's usage object, found by the key the run derives. Deleted on every terminal path, by a step the runtime retries.
        const deleteUsageObject = async (): Promise<void> => {
            const key = usageObjectKey(scope);

            await context.step.do(
                "delete-usage-json",
                async () => await context.run(internal.gdpr.steps.deleteUsageJson, { key }, { dedupId: stepDedupId(scope, "delete-usage-json") }),
            );
        };

        const deleteRevocationsObject = async (): Promise<void> => {
            // An upload still open holds parts of the file: it is aborted (an abort that fails fails this step, which is retried).
            if (revocationsUploadId !== undefined && revocationsKey === undefined) {
                const uploadId = revocationsUploadId;

                await context.step.do(
                    "abort-revocations-upload",
                    async () =>
                        await context.run(
                            internal.public_api.gdpr.abortRevocationsExportUpload,
                            { requestId, uploadId, userId },
                            { dedupId: stepDedupId(scope, "abort-revocations-upload") },
                        ),
                );
            }

            if ((revocationsKey ?? revocationsPlannedKey) === undefined) {
                return;
            }

            // Both keys name the request's final object, so the delete is refused once the request has completed: a duplicate run's
            // failure must not take the published file away.
            await context.step.do(
                "delete-revocations-file",
                async () =>
                    await context.run(
                        internal.public_api.gdpr.deleteRevocationsExportFile,
                        { requestId, userId },
                        { dedupId: stepDedupId(scope, "delete-revocations-file") },
                    ),
            );
        };

        // Set when the run's browser pages could not be deleted: the run's record then stays, with its pieces, so the sweep removes the
        // pages through it (`usage/gdpr.ts`), as account erasure does under the user's prefix.
        let browserPagesLeft = false;

        // The run's stored browser pages, deleted once the export file's step has ended, either way. Best-effort: a cleanup that fails for
        // good is logged and left to the sweep, and never decides the export's outcome, so a finished file is still recorded and announced.
        const deleteBrowserPages = async (): Promise<void> => {
            try {
                await context.step.do(
                    "delete-browser-pages",
                    async () =>
                        await context.run(
                            internal.browser.gdpr.deleteBrowserExportPages,
                            { also: browserExportPrefix(userId, `revocations-${requestId}`), prefix: browserPrefix },
                            { dedupId: stepDedupId(scope, "delete-browser-pages") },
                        ),
                );
            } catch (error) {
                browserPagesLeft = true;
                gdprLogger.error(`Browser pages of export ${requestId} were not deleted; the sweep removes them`, error);
            }
        };

        // Clears the run's pieces, and with the last of them its record. Skipped while browser pages are left: the record is what the
        // sweep finds them by, and the sweep clears the pieces too.
        const clearRunPieces = async (): Promise<void> => {
            if (!browserPagesLeft) {
                await clearUsagePieces(usageIo);
            }
        };

        const failExport = async (message: string): Promise<void> => {
            const failed = await progress({ errorMessage: message, progress: 80, status: "failed" });

            // Refused once the export was cancelled: nothing is announced, and the usage is cleared all the same.
            if (failed === false) {
                await deleteRevocationsObject();
                await deleteUsageObject();
                await clearRunPieces();

                return;
            }

            await context.step.do(
                "notify-export-failed",
                async () =>
                    await context.run(
                        internal.notifications.functions.createNotification,
                        {
                            body: message,
                            dedupeKey: `data_export:${requestId}`,
                            link: "/dashboard/settings/privacy",
                            outcome: "failure",
                            title: "Data export",
                            type: "data_export",
                            userId,
                        },
                        { dedupId: stepDedupId(scope, "notify-export-failed") },
                    ),
            );

            // A failed export keeps nothing: its usage object and its pieces hold the user's usage, and no file was stored from them.
            // The object goes first, so a failed clear cannot leave it behind.
            await deleteRevocationsObject();
            await deleteUsageObject();
            await clearRunPieces();
        };

        let storageId: Id<"_storage"> | undefined;
        // The removed-hosts file the run wrote, deleted again if the export does not complete.
        let revocationsKey: string | undefined;
        // The file's key, known before assembly starts: a step that stores the object and then fails leaves it, and the failure path deletes it.
        let revocationsPlannedKey: string | undefined;
        // The id of the removed-hosts upload while it is open: a failed export aborts it.
        let revocationsUploadId: string | undefined;
        // The usage JSON the usage action stored for this run, deleted if the export fails.
        let usageKey: string | undefined;

        // The usage history, written a page at a time into this run's pieces (`gdpr/usage-export-steps.ts`). Each step is a
        // durable checkpoint, so a retry resumes at the first step that did not finish. The pieces are keyed by the run, not
        // the request, so two runs of one request never share them.
        const usageIo: UsageExportIo = {
            clear: async (name, keepRun) =>
                (await context.run(
                    internal.usage.gdpr.clearUsageExportPieces,
                    { keepRun, requestId: scope, userId },
                    { dedupId: stepDedupId(scope, name) },
                )) as {
                    hasMore: boolean;
                },
            clearVerified: async (name, pass) =>
                (await context.run(
                    internal.usage.gdpr.clearVerifiedUsagePieces,
                    { pass, requestId: scope, userId },
                    { dedupId: stepDedupId(scope, name) },
                )) as { hasMore: boolean },
            countRows: async (name, page) =>
                (await context.run(
                    internal.usage.gdpr.countUsageRowsPage,
                    { cursor: page.cursor, cutoff: page.cutoff, userId },
                    { dedupId: stepDedupId(scope, name) },
                )) as {
                    backfill: string;
                    closed: { cost: number; replies: number; rows: number; tokens: number };
                    cursor: string | null;
                },
            pause: async (name) => await context.step.sleep(name, "1 minute"),
            persistRows: async (name, page) =>
                (await context.run(
                    internal.usage.gdpr.persistUsageRowsPage,
                    { ...page, requestId: scope, userId },
                    { dedupId: stepDedupId(scope, name) },
                )) as UsagePageSummary,
            step: async (name, run) => await context.step.do(name, run),
            verifyTitles: async (name, group) =>
                (await context.run(
                    internal.usage.activity.verifyUsageTitles,
                    { ...group, requestId: scope, userId },
                    { dedupId: stepDedupId(scope, name) },
                )) as {
                    bytes: number;
                    done: boolean;
                    next: number;
                    titles: number;
                },
        };

        try {
            // The collect steps run inside the try, so one that fails for good fails the export as generation does, and the request
            // does not stay `processing` until the sweep.
            // The run's record comes first, before any page is stored, so a run killed at any point leaves pages the sweep finds
            // (`usage/gdpr.ts`).
            await context.step.do(
                "open-export-run",
                async () =>
                    await context.run(internal.usage.gdpr.openUsageExportRun, { requestId: scope, userId }, { dedupId: stepDedupId(scope, "open-export-run") }),
            );

            // The removed callback hosts (`public-api/gdpr.ts`) come first: a page per step, stored under a prefix of the request's own (not this
            // run's), so a successor run reads them. Past this run's page steps the walk is handed on: the successor starts at the next page and
            // goes through the rest of the export, and this run ends before it has created anything else. No page is repeated, and the file is
            // assembled once, from all the pages, below.
            const revocationPrefix = browserExportPrefix(userId, `revocations-${requestId}`);
            const walked = await storeRevocationPages(
                async (cursor, page) =>
                    (await context.step.do(
                        `collect-event-webhook-revocations-${String(page)}`,
                        async () =>
                            await context.run(
                                internal.public_api.gdpr.storeEventWebhookRevocationsExportPage,
                                { ...(cursor !== undefined && { cursor }), key: revocationsExportPageKey(revocationPrefix, page), runKey: scope, userId },
                                { dedupId: stepDedupId(scope, "collect-event-webhook-revocations", page) },
                            ),
                    )) as { next?: string },
                { resume: context.params.resume },
            );

            if ("resume" in walked) {
                // The successor is started by a step this run waits on, with an id drawn from this instance's: a retried step or a redelivered
                // start finds the same instance instead of making a second.
                const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(context.event.instanceId));
                const suffix = [...new Uint8Array(digest).slice(0, 6)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

                await context.step.do(
                    "continue-export-in-new-run",
                    async () =>
                        await context.run(
                            internal.gdpr.workflow_actions.startExportWorkflow,
                            { instanceId: `export-${String(requestId)}-${suffix}`.slice(0, 100), requestId, resume: walked.resume, userEmail, userId },
                            { dedupId: stepDedupId(scope, "continue-export-in-new-run") },
                        ),
                );

                return;
            }

            const eventWebhookRevocationPages = walked.pages;

            const profile = await context.step.do(
                "collect-profile",
                async () => await context.run(internal.gdpr.steps.collectProfile, { userId }, { dedupId: stepDedupId(scope, "collect-profile") }),
            );

            await progress({ currentStep: "collecting_settings", progress: 20 });
            const settings = await context.step.do(
                "collect-settings",
                async () => await context.run(internal.gdpr.steps.collectSettings, { userId }, { dedupId: stepDedupId(scope, "collect-settings") }),
            );

            await progress({ currentStep: "collecting_conversations", progress: 30 });
            const conversations = await context.step.do(
                "collect-conversations",
                async () => await context.run(internal.gdpr.steps.collectConversations, { userId }, { dedupId: stepDedupId(scope, "collect-conversations") }),
            );
            const sharedThreadPins = await context.step.do(
                "collect-shared-pins",
                async () => await context.run(internal.gdpr.steps.collectSharedPins, { userId }, { dedupId: stepDedupId(scope, "collect-shared-pins") }),
            );

            const heldMessages = await context.step.do(
                "collect-held-messages",
                async () => await context.run(internal.gdpr.steps.collectHeldMessages, { userId }, { dedupId: stepDedupId(scope, "collect-held-messages") }),
            );

            const madeSnapshots = await context.step.do(
                "collect-made-snapshots",
                async () => await context.run(internal.gdpr.steps.collectMadeSnapshots, { userId }, { dedupId: stepDedupId(scope, "collect-made-snapshots") }),
            );

            const snapshotPlaces = await context.step.do(
                "collect-snapshot-places",
                async () =>
                    await context.run(internal.gdpr.steps.collectSnapshotPlaces, { userId }, { dedupId: stepDedupId(scope, "collect-snapshot-places") }),
            );

            const sharingHistory = await context.step.do(
                "collect-sharing-history",
                async () =>
                    await context.run(internal.gdpr.steps.collectSharingHistory, { userId }, { dedupId: stepDedupId(scope, "collect-sharing-history") }),
            );

            const organizationAuditEvents = await context.step.do(
                "collect-organization-audit-events",
                async () =>
                    await context.run(
                        internal.gdpr.steps.collectOrganizationAuditEvents,
                        { userId },
                        { dedupId: stepDedupId(scope, "collect-organization-audit-events") },
                    ),
            );

            await progress({ currentStep: "collecting_files", progress: 50 });
            const files = await context.step.do(
                "collect-files",
                async () => await context.run(internal.gdpr.steps.collectFiles, { userId }, { dedupId: stepDedupId(scope, "collect-files") }),
            );

            await progress({ currentStep: "collecting_prompts", progress: 60 });
            const prompts = await context.step.do(
                "collect-prompts",
                async () => await context.run(internal.gdpr.steps.collectPrompts, { userId }, { dedupId: stepDedupId(scope, "collect-prompts") }),
            );

            const threadTags = await context.step.do(
                "collect-thread-tags",
                async () => await context.run(internal.gdpr.steps.collectThreadTags, { userId }, { dedupId: stepDedupId(scope, "collect-thread-tags") }),
            );

            const threadCollections = await context.step.do(
                "collect-thread-collections",
                async () =>
                    await context.run(internal.gdpr.steps.collectThreadCollections, { userId }, { dedupId: stepDedupId(scope, "collect-thread-collections") }),
            );

            const tasks = await context.step.do(
                "collect-tasks",
                async () => await context.run(internal.tasks.gdpr.collectTasksForExport, { userId }, { dedupId: stepDedupId(scope, "collect-tasks") }),
            );
            const memories = await context.step.do(
                "collect-memories",
                async () => await context.run(internal.memory.gdpr.collectMemoriesForExport, { userId }, { dedupId: stepDedupId(scope, "collect-memories") }),
            );
            const evals = await context.step.do(
                "collect-evals",
                async () => await context.run(internal.evals.gdpr.collectEvalsForExport, { userId }, { dedupId: stepDedupId(scope, "collect-evals") }),
            );
            // A page per step, so no checkpoint outgrows the log's size limit however many drafts there are. The first
            // step keeps the old name: an in-flight run's recorded result has no cursor and reads as the only page.
            const reviewDrafts = await collectAllReviewDrafts(async (cursor, page) => {
                const name = page === 0 ? "collect-review-drafts" : `collect-review-drafts-${String(page)}`;

                return await context.step.do(
                    name,
                    async () =>
                        await context.run(internal.source_control.gdpr.collectReviewDraftsForExport, { cursor, userId }, { dedupId: stepDedupId(scope, name) }),
                );
            });
            const pullRequestGuides = await collectAllGuides(async (cursor, page) => {
                const name = `collect-pull-request-guides-${String(page)}`;

                return await context.step.do(
                    name,
                    async () =>
                        await context.run(
                            internal.source_control.gdpr.collectGuidesForExport,
                            { cursor, userId },
                            { dedupId: stepDedupId(scope, "collect-pull-request-guides", page) },
                        ),
                );
            });
            const pullRequestThreads = await collectAllPullRequestThreads(async (cursor, page) => {
                const name = `collect-pull-request-threads-${String(page)}`;

                return await context.step.do(
                    name,
                    async () =>
                        await context.run(
                            internal.source_control.gdpr.collectPullRequestThreadsForExport,
                            { cursor, userId },
                            { dedupId: stepDedupId(scope, "collect-pull-request-threads", page) },
                        ),
                );
            });
            const viewedFileMarks = await collectAllViewedMarks(async (cursor, page) => {
                const name = `collect-viewed-marks-${String(page)}`;

                return await context.step.do(
                    name,
                    async () =>
                        await context.run(internal.source_control.gdpr.collectViewedMarksForExport, { cursor, userId }, { dedupId: stepDedupId(scope, name) }),
                );
            });
            const pullRequestFindings = await collectAllFindings(async (cursor, page) => {
                const name = `collect-pull-request-findings-${String(page)}`;

                return await context.step.do(
                    name,
                    async () =>
                        await context.run(internal.source_control.gdpr.collectFindingsForExport, { cursor, userId }, { dedupId: stepDedupId(scope, name) }),
                );
            });
            const reviewQueueSkips = await collectAllQueueSkips(async (cursor, page) => {
                const name = `collect-review-queue-skips-${String(page)}`;

                return await context.step.do(
                    name,
                    async () =>
                        await context.run(internal.source_control.gdpr.collectQueueSkipsForExport, { cursor, userId }, { dedupId: stepDedupId(scope, name) }),
                );
            });
            const watchedRepositories = await context.step.do(
                "collect-watched-repositories",
                // An id of its own: a replay skips finished steps, which shifts the body's positional dispatch ids.
                async () =>
                    await context.run(
                        internal.source_control.gdpr.collectWatchedRepositoriesForExport,
                        { userId },
                        { dedupId: stepDedupId(scope, "collect-watched-repositories") },
                    ),
            );
            const sourceControlConnections = await context.step.do(
                "collect-source-control-connections",
                async () =>
                    await context.run(
                        internal.source_control.gdpr.collectHostConnectionsForExport,
                        { userId },
                        { dedupId: stepDedupId(scope, "collect-source-control-connections") },
                    ),
            );
            const bots = await context.step.do(
                "collect-bots",
                async () => await context.run(internal.bots.gdpr.collectBotsForExport, { userId }, { dedupId: stepDedupId(scope, "collect-bots") }),
            );
            // A page per step, so no run (and no unanswered setup approval on one) is left out and no checkpoint outgrows the log's
            // size limit. The first step keeps its old name: a run recorded before paging replays as the only page.
            const codingAgentRuns = await collectAllCodingAgentRuns(async (cursor, page) => {
                const name = page === 0 ? "collect-coding-agent-runs" : `collect-coding-agent-runs-${String(page)}`;

                return await context.step.do(
                    name,
                    async () =>
                        await context.run(
                            internal.coding_agents.gdpr.collectCodingAgentRunsForExport,
                            { cursor, userId },
                            { dedupId: stepDedupId(scope, name) },
                        ),
                );
            });

            const notifications = await context.step.do(
                "collect-notifications",
                async () =>
                    await context.run(
                        internal.notifications.gdpr.collectNotificationsForExport,
                        { userId },
                        { dedupId: stepDedupId(scope, "collect-notifications") },
                    ),
            );
            const mcpEvents = await context.step.do(
                "collect-mcp-events",
                async () =>
                    await context.run(internal.public_api.gdpr.collectMcpEventsForExport, { userId }, { dedupId: stepDedupId(scope, "collect-mcp-events") }),
            );
            const eventWebhooks = await context.step.do(
                "collect-event-webhooks",
                async () =>
                    await context.run(
                        internal.public_api.gdpr.collectEventWebhooksForExport,
                        { userId },
                        { dedupId: stepDedupId(scope, "collect-event-webhooks") },
                    ),
            );
            const runWebhooks = await context.step.do(
                "collect-run-webhooks",
                async () =>
                    await context.run(
                        internal.run_webhooks.gdpr.collectRunWebhookForExport,
                        { userId },
                        { dedupId: stepDedupId(scope, "collect-run-webhooks") },
                    ),
            );
            const pages = await context.step.do(
                "collect-pages",
                async () => await context.run(internal.pages.gdpr.collectPagesForExport, { userId }, { dedupId: stepDedupId(scope, "collect-pages") }),
            );
            const devices = await context.step.do(
                "collect-devices",
                async () => await context.run(internal.devices.gdpr.collectDevicesForExport, { userId }, { dedupId: stepDedupId(scope, "collect-devices") }),
            );
            const activity = await context.step.do(
                "collect-activity",
                async () => await context.run(internal.gdpr.steps.collectActivityForExport, { userId }, { dedupId: stepDedupId(scope, "collect-activity") }),
            );

            // Browser sessions, the sites a run asked to clear, the extensions and the sessions' actions: a page per step, each stored as an
            // object under the run's prefix. Only the page count reaches the export file's action, which reads the pages itself, so no
            // dispatch body (Lunora's 1 MiB) or step result carries the whole history. Inside the try, so a page that fails for good
            // fails the export, and the pages already stored are deleted.
            const { cut: browserCut, pages: browserPages } = await storeAllBrowserPages(async (cursor, page) => {
                const name = `collect-browser-${String(page)}`;

                return (await context.step.do(
                    name,
                    async () =>
                        await context.run(
                            internal.browser.gdpr.storeBrowserExportPage,
                            { cursor, key: browserExportPageKey(browserPrefix, page), runKey: scope, userId },
                            { dedupId: stepDedupId(scope, name) },
                        ),
                )) as { bytes?: number; next?: BrowserExportCursor };
            });

            // The revisions of the grants the user held (`agent/gdpr.ts`): a page per step, each read in its own query and stored under
            // the run's prefix, as the browser pages are, so no single read budget can cut the section. Every page is stored before
            // the file is written; past `GRANT_REVISIONS_EXPORT_PAGES` the walk throws and the export fails, never completing short.
            const grantRevisionPages = await storeAllGrantRevisionPages(async (cursor, page) => {
                const name = `collect-grant-revisions-${String(page)}`;

                return (await context.step.do(
                    name,
                    async () =>
                        await context.run(
                            internal.agent.gdpr.storeGrantRevisionsExportPage,
                            { ...(cursor !== undefined && { cursor }), key: grantRevisionsExportPageKey(browserPrefix, page), runKey: scope, userId },
                            { dedupId: stepDedupId(scope, name) },
                        ),
                )) as { next?: string };
            });

            // The pages become a file of their own, written a page at a time from the stored ones (`public-api/gdpr.ts`): the main export only
            // names it, so no step, call body or JSON value carries the rows.
            revocationsPlannedKey = revocationsExportObjectKey(userId, requestId);

            let assembly: { parts: { etag: string; partNumber: number }[]; uploadId?: string; written: number } = { parts: [], written: 0 };

            for (let fromPage = 0; revocationsKey === undefined;) {
                const from = fromPage;
                const step = (await context.step.do(
                    `assemble-event-webhook-revocations-${String(from)}`,
                    async () =>
                        await context.run(
                            internal.public_api.gdpr.appendRevocationsExportFile,
                            { fromPage: from, pages: eventWebhookRevocationPages, prefix: revocationPrefix, requestId, runKey: scope, state: assembly, userId },
                            { dedupId: stepDedupId(scope, "assemble-event-webhook-revocations", from) },
                        ),
                )) as { failed?: boolean; key?: string; nextPage: number; state: typeof assembly };

                assembly = step.state;
                revocationsUploadId = assembly.uploadId;

                // The step failed and said which upload it opened: the failure path aborts it, so no unfinished parts are left behind.
                if (step.failed === true) {
                    throw new Error("The removed-host file could not be assembled");
                }

                revocationsKey = step.key;
                fromPage = step.nextPage;
            }

            // The user's task suggestions, every status: a page per step, each stored under the run's prefix as the browser pages are
            // (`tasks/export-pages.ts`), so no step result or dispatch body carries the history. Held to its share of the file: past it
            // the section is cut and says so (the pending ones come first), and the rest of the export is written.
            const { cut: taskSuggestionsCut, pages: taskSuggestionPages } = await storeAllTaskSuggestionPages(async (cursor, page) => {
                const name = `collect-task-suggestions-${String(page)}`;

                return (await context.step.do(
                    name,
                    async () =>
                        await context.run(
                            internal.tasks.gdpr.storeTaskSuggestionsExportPage,
                            { ...(cursor !== undefined && { cursor }), key: taskSuggestionsExportPageKey(browserPrefix, page), runKey: scope, userId },
                            { dedupId: stepDedupId(scope, name) },
                        ),
                )) as { bytes?: number; next?: string };
            });

            // The learned procedures, stored under the run's prefix as the pages above are: at their caps they pass what a step's
            // result or the file step's dispatch body carries, so only whether there were any comes back.
            const { stored: learnedSkillsStored } = (await context.step.do(
                "store-learned-skills",
                async () =>
                    await context.run(
                        internal.skills.gdpr.storeLearnedSkillsExport,
                        { key: learnedSkillsExportKey(browserPrefix), runKey: scope, userId },
                        { dedupId: stepDedupId(scope, "store-learned-skills") },
                    ),
            )) as { stored: boolean };

            // The team notes the user wrote, stored under the run's prefix the same way: retired rows keep them past any cap on active ones.
            const { stored: projectNotesStored } = (await context.step.do(
                "store-project-notes",
                async () =>
                    await context.run(
                        internal.project_notes.export.storeProjectNotesExport,
                        { key: projectNotesExportKey(browserPrefix), runKey: scope, userId },
                        { dedupId: stepDedupId(scope, "store-project-notes") },
                    ),
            )) as { stored: boolean };

            // The suggestions the user wrote, stored the same way: their text can pass what a step's result carries.
            const { stored: contentProposalsStored } = (await context.step.do(
                "store-content-proposals",
                async () =>
                    await context.run(
                        internal.content_proposals.gdpr.storeContentProposalsExport,
                        { key: contentProposalsExportKey(browserPrefix), runKey: scope, userId },
                        { dedupId: stepDedupId(scope, "store-content-proposals") },
                    ),
            )) as { stored: boolean };

            // The workflow runs with their steps' results, stored the same way.
            const { stored: workflowsStored } = (await context.step.do(
                "store-workflows",
                async () =>
                    await context.run(
                        internal.workflow.export.storeWorkflowsExport,
                        { key: workflowsExportKey(browserPrefix), runKey: scope, userId },
                        { dedupId: stepDedupId(scope, "store-workflows") },
                    ),
            )) as { stored: boolean };

            // The issues pasted into the user's chats, stored the same way: a long history of addresses can pass it too.
            const { stored: threadIssueLinksStored } = (await context.step.do(
                "store-thread-issue-links",
                async () =>
                    await context.run(
                        internal.source_control.gdpr.storeIssueLinksExport,
                        { key: issueLinksExportKey(browserPrefix), runKey: scope, userId },
                        { dedupId: stepDedupId(scope, "store-thread-issue-links") },
                    ),
            )) as { stored: boolean };

            // The person's own small tables (`gdpr/records-export.ts`), one stored object each, stored the same way: only which sections
            // are there goes to the file step, never a row. A section with no rows stores nothing.
            const recordSections: string[] = [];

            for (const section of RECORD_SECTIONS) {
                const name = `store-records-${section}`;
                const { stored } = (await context.step.do(
                    name,
                    async () =>
                        await context.run(
                            internal.gdpr.records_section.storeRecordsExportSection,
                            { key: recordsExportKey(browserPrefix, section), runKey: scope, section, userId },
                            { dedupId: stepDedupId(scope, name) },
                        ),
                )) as { stored: boolean };

                if (stored) {
                    recordSections.push(section);
                }
            }

            await progress({ currentStep: "collecting_usage", progress: 70 });
            const collected = await collectUsageExport(usageIo);

            // The usage action reads the kept pass into its own JSON object; the pieces it read are then cleared.
            const prepared = (await context.step.do(
                "prepare-usage",
                async () =>
                    await context.run(
                        internal.gdpr.steps.prepareUsageForExport,
                        { pass: collected.pass, requestId: scope, userId },
                        { dedupId: stepDedupId(scope, "prepare-usage") },
                    ),
            )) as string | null;

            // The usage action reports an oversized usage as `null`; the reason is raised here, where it keeps its type.
            if (prepared === null) {
                throw new UsageExportError("too-large");
            }

            usageKey = prepared;

            await progress({ currentStep: "generating_export", progress: 80 });
            storageId = (await context.step.do(
                "generate-export-file",
                async () =>
                    await context.run(
                        internal.gdpr.steps.generateExportFile,
                        {
                            activity,
                            bots,
                            browserCut,
                            browserPages,
                            browserPrefix,
                            codingAgentRuns,
                            contentProposalsStored,
                            conversations,
                            devices,
                            evals,
                            eventWebhooks,
                            files,
                            grantRevisionPages,
                            heldMessages,
                            learnedSkillsStored,
                            madeSnapshots,
                            mcpEvents,
                            memories,
                            notifications,
                            organizationAuditEvents,
                            pages,
                            profile,
                            projectNotesStored,
                            prompts,
                            pullRequestFindings,
                            pullRequestGuides,
                            pullRequestThreads,
                            recordSections,
                            requestId,
                            reviewDrafts,
                            reviewQueueSkips,
                            runWebhooks,
                            settings,
                            sharedThreadPins,
                            sharingHistory,
                            snapshotPlaces,
                            sourceControlConnections,
                            tasks,
                            taskSuggestionPages,
                            taskSuggestionsCut,
                            threadCollections,
                            threadIssueLinksStored,
                            threadTags,
                            usageKey,
                            userEmail,
                            userId,
                            viewedFileMarks,
                            watchedRepositories,
                            workflowsStored,
                        },
                        { dedupId: stepDedupId(scope, "generate-export-file") },
                    ),
            )) as Id<"_storage"> | undefined;
        } catch (error) {
            await deleteBrowserPages();
            // Do not rethrow: the row is already failed, and a rethrow would make the runtime retry the whole handler.
            await failExport(exportFailureMessage(error));

            return;
        }

        await deleteBrowserPages();

        if (!storageId) {
            await failExport("Failed to generate export file");

            return;
        }

        // The file's record comes first: once the file is stored, a failure in the cleanup below cannot leave it without its record. A
        // refused write here is left to the completion, which a cancelled export refuses too: the refusal deletes the stored file.
        await progress({ currentStep: "sending_notification", progress: 90, revocationsStorageId: revocationsKey as Id<"_storage"> | undefined, storageId });

        // Refused once the export was cancelled: nothing is announced, and the usage is cleared as a failed export's is.
        if ((await progress({ progress: 100, revocationsStorageId: revocationsKey as Id<"_storage"> | undefined, status: "completed", storageId })) === false) {
            await deleteRevocationsObject();
            await deleteUsageObject();
            await clearRunPieces();

            return;
        }

        await context.step.do(
            "notify-export-ready",
            async () =>
                await context.run(
                    internal.notifications.functions.createNotification,
                    {
                        dedupeKey: `data_export:${requestId}`,
                        link: "/dashboard/settings/privacy",
                        outcome: "success",
                        title: "Data export",
                        type: "data_export",
                        userId,
                    },
                    { dedupId: stepDedupId(scope, "notify-export-ready") },
                ),
        );
        await context.step.do(
            "send-ready-email",
            async () =>
                await context.run(internal.gdpr.steps.sendExportReadyEmail, { requestId, userEmail }, { dedupId: stepDedupId(scope, "send-ready-email") }),
        );

        await context.step.do(
            "log-audit",
            async () =>
                await context.run(
                    internal.gdpr.functions.logAudit,
                    {
                        action: "export_completed",
                        details: JSON.stringify({ requestId }),
                        performedBy: "system",
                        userId,
                    },
                    { dedupId: stepDedupId(scope, "log-audit") },
                ),
        );

        // The usage object it was read from, and the run's pieces, are no longer needed. They go after the audit: a cleanup that fails
        // permanently leaves the sweep to remove them, and must not hide the export's record.
        await deleteUsageObject();
        await clearRunPieces();
    },
};

export default dataExportWorkflowConfig;
