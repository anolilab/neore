/**
 * One section of the account export's records (`gdpr/records-export.ts`), stored as one object under the run's prefix. The collector of the
 * section is a query in its module's `gdpr.ts`; this action pages through it, so a long history takes more queries and never a step result
 * or dispatch body of Lunora's 1 MiB, and stops at the section's bytes share and marks the section cut.
 */
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalAction } from "../_generated/server";
import { browserExportUserPrefix } from "../browser/export-pages";
import { withDependency } from "../lib/dependency";
import { MAX_LENGTH } from "../lib/validators";
import { isRecordSection, RECORDS_MAX_QUERIES, RECORDS_SECTION_BYTES, recordRowFileBytes, type RecordSection } from "./records-export";

/** What every collector answers: a page of rows, and where the next one starts (`null` after the last). */
interface CollectedPage {
    cursor: string | null;
    rows: unknown[];
}

/** Headroom of the stored object over the file share: the object is compact JSON, the share is measured as the file indents it. */
const STORED_SLACK_BYTES = 64 * 1024;

export const storeRecordsExportSection = internalAction
    .input({
        key: v.string().max(MAX_LENGTH.key),
        runKey: v.string().max(MAX_LENGTH.key),
        section: v.string().max(MAX_LENGTH.id),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.object({ stored: v.boolean() }))
    .action(async ({ args: { key, runKey, section, userId }, ctx }) => {
        if (!isRecordSection(section)) {
            throw new LunoraError("BAD_REQUEST", "Unknown export section");
        }

        // Only ever under the user's own export prefix: a key anywhere else would write another account's object.
        if (!key.startsWith(browserExportUserPrefix(userId))) {
            throw new LunoraError("FORBIDDEN", "The export's records belong under the user's own export prefix");
        }

        const collect = async (name: RecordSection, cursor: string | undefined): Promise<CollectedPage> => {
            const args = { ...(cursor !== undefined && { cursor }), userId };

            switch (name) {
                case "agentUsage": {
                    return await ctx.runQuery(internal.agent_usage.gdpr.collectAgentUsageForExport, args);
                }
                case "apiKeys": {
                    return await ctx.runQuery(internal.auth.gdpr.collectApiKeysForExport, args);
                }
                case "auditLog": {
                    return await ctx.runQuery(internal.admin.gdpr.collectAuditLogForExport, args);
                }
                case "chatImportJobs": {
                    return await ctx.runQuery(internal.chat_import.gdpr.collectChatImportJobsForExport, args);
                }
                case "memoryCleanups": {
                    return await ctx.runQuery(internal.memory.gdpr.collectMemoryCleanupsForExport, args);
                }
                case "messengerResets": {
                    return await ctx.runQuery(internal.messenger.gdpr.collectMessengerResetsForExport, args);
                }
                case "organizationInvitations": {
                    return await ctx.runQuery(internal.auth.gdpr.collectOrganizationInvitationsForExport, args);
                }
                case "pageInvitesAccepted": {
                    return await ctx.runQuery(internal.pages.gdpr.collectPageInvitesAcceptedForExport, args);
                }
                case "pageInvitesSent": {
                    return await ctx.runQuery(internal.pages.gdpr.collectPageInvitesSentForExport, args);
                }
                case "projectNotesAccess": {
                    return await ctx.runQuery(internal.project_notes.gdpr.collectProjectNoteGrantsForExport, args);
                }
                case "signUpInvitations": {
                    return await ctx.runQuery(internal.auth.gdpr.collectSignUpInvitationsForExport, args);
                }
                case "skillInvocations": {
                    return await ctx.runQuery(internal.skills.gdpr.collectSkillInvocationsForExport, args);
                }
                case "systemPromptPresets": {
                    return await ctx.runQuery(internal.system_prompts.gdpr.collectSystemPromptPresetsForExport, args);
                }
                case "teamMemberships": {
                    return await ctx.runQuery(internal.auth.gdpr.collectTeamMembershipsForExport, args);
                }
                case "threadVariables": {
                    return await ctx.runQuery(internal.prompts.gdpr.collectThreadVariablesForExport, args);
                }
                case "unsentDrafts": {
                    return await ctx.runQuery(internal.drafts.gdpr.collectDraftsForExport, args);
                }
                case "userVariableDefaults": {
                    return await ctx.runQuery(internal.prompts.gdpr.collectUserVariableDefaultsForExport, args);
                }
                default: {
                    throw new LunoraError("BAD_REQUEST", "Unknown export section");
                }
            }
        };

        const stopIfRunStopped = async (): Promise<void> => {
            if ((await ctx.runQuery(internal.usage.gdpr.exportRunStopped, { runKey, userId })) !== true) {
                return;
            }

            await withDependency("file storage", () => ctx.storage.delete(key));

            throw new LunoraError("CONFLICT", "The export has stopped: its request ended or the account's deletion is underway");
        };

        await stopIfRunStopped();

        const rows: unknown[] = [];
        let bytes = 0;
        let cut = false;
        let cursor: string | undefined;

        let queries = 0;
        let ended = false;

        while (!ended && !cut && queries < RECORDS_MAX_QUERIES) {
            queries += 1;

            const page = await collect(section, cursor);

            for (const row of page.rows) {
                const rowBytes = recordRowFileBytes(row);

                if (bytes + rowBytes > RECORDS_SECTION_BYTES) {
                    cut = true;

                    break;
                }

                rows.push(row);
                bytes += rowBytes;
            }

            ended = page.cursor === null;
            cursor = page.cursor ?? undefined;
        }

        // A walk that ran out of queries before the history ended is cut, as one that ran out of bytes is.
        cut ||= !ended;

        if (rows.length === 0 && !cut) {
            return { stored: false };
        }

        const blob = new Blob([JSON.stringify({ cut, rows })], { type: "application/json" });

        await withDependency("file storage", () =>
            ctx.storage.store(key, blob, {
                allowedContentTypes: ["application/json"],
                contentType: "application/json",
                maxSize: RECORDS_SECTION_BYTES + STORED_SLACK_BYTES,
            }),
        );

        await stopIfRunStopped();

        return { stored: true };
    });
