/**
 * The one save of a project's rule-file list, shared by the editor's save (`setProjectRuleFiles`) and an accepted suggestion
 * (`rule-file-proposals.ts`): the delete guard, the limits, the saving marks, the version guard and the recheck that the project is
 * still there. The caller has already decided that the writer may change the project, on the primary.
 */
import { LunoraError } from "lunorash/server";

import { markRuleFilesSaved, markRuleFilesSaving } from "../agent/table-writes";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { eraseProjectRuleFiles } from "./gdpr";
import { DELETION_MARKER_TTL_MS, DELETION_MARKER_URL } from "./repositories";
import { ruleFileRow, ruleFilesOf, writeProjectRuleFiles } from "./rule-file-rows";
import { contextFingerprint, isLegacyContextFile, normalizeRuleFiles, projectRuleFiles, type RuleFile, ruleFilesRevision } from "./rule-files";

/** Whether a delete of the project is in progress: its marker (`deleteProject`) was written within the TTL. */
export const deleteUnderway = async (context: MutationCtx, projectId: Id<"projects">): Promise<boolean> => {
    const marker = await context.db.projectRepositories.findFirst({ consistency: "primary", where: { projectId, url: DELETION_MARKER_URL } });

    return marker?.deletingAt !== undefined && marker.deletingAt > context.now - DELETION_MARKER_TTL_MS;
};

/**
 * Saves the list `prepare` returns for the list as it is now; `prepare` throws to refuse one that moved. The legacy `context` is
 * cleared in the same write, unless `keepContext` (see `setProjectRuleFiles`). Answers the list as written, a kept `context` left
 * out, and its revision.
 */
export const commitRuleFiles = async (
    context: MutationCtx,
    project: Doc<"projects">,
    {
        byOthers,
        keepContext,
        prepare,
    }: {
        /** The save writes words another member wrote (an accepted suggestion): the project reads as another's from now on (`ruleFilesByOthersAt`). */
        byOthers?: boolean;
        keepContext: boolean;
        prepare: (current: RuleFile[]) => RuleFile[];
    },
): Promise<{ files: RuleFile[]; revision: string }> => {
    const projectId = project._id;

    // A delete under way (its marker, `underDeleteMarker`) takes the rule files with it: no new text for it to miss.
    if (await deleteUnderway(context, projectId)) {
        throw new LunoraError("NOT_FOUND", "Project not found");
    }

    const row = await ruleFileRow(context, projectId, { primary: true });
    const current = ruleFilesOf(project, row);
    const ruleFiles = prepare(current);

    // A `context` still on the project that the list does not carry yet reads as the list's first file under its own
    // id. Kept, a file sent under that id is that file again, left out of the list, unless it was changed. A changed
    // one is saved as an ordinary file, held to its limits, and the `context` cleared, so a change is never reported
    // saved while the old text stays.
    const legacy = keepContext ? current.find((file) => isLegacyContextFile(file)) : undefined;
    const sent = legacy && ruleFiles.find((file) => file.id === legacy.id);
    const kept = legacy && (!sent || ruleFilesRevision([sent]) === ruleFilesRevision([legacy])) ? legacy.id : undefined;
    // A kept `context` is still one of the project's files, so it counts toward the limit.
    const normalized = kept
        ? normalizeRuleFiles(
              ruleFiles.filter((file) => file.id !== kept),
              { alongside: 1, stored: current },
          )
        : normalizeRuleFiles(ruleFiles, { stored: current });
    // The `context` text this save carries into the list, marked carried in the same write, so one the clear below
    // fails to remove is not read a second time.
    const carried = kept ? undefined : project.context;

    // The project reads as changed before the rules are written, and again (one millisecond on, so the mark differs) after: see `markRuleFilesSaving`.
    await markRuleFilesSaving(context.db, projectId, context.now, { byOthers: byOthers === true && project.ruleFilesByOthersAt === undefined });
    await writeProjectRuleFiles(context, project, row, { carriedContext: carried ? contextFingerprint(carried) : "", files: normalized });

    // Deleted since the check above: its delete may have erased the rule files before this write, so this one goes.
    if (!(await context.db.projects.findFirst({ consistency: "primary", where: { _id: projectId } }))) {
        await eraseProjectRuleFiles(context, projectId);

        throw new LunoraError("NOT_FOUND", "Project not found");
    }

    // The list carries the context from now on.
    await markRuleFilesSaved(context.db, projectId, context.now + 1, { clearContext: carried });

    context.log.event("projects.set_rule_files", {
        autoFiles: normalized.filter((file) => file.mode === "auto").length,
        globFiles: normalized.filter((file) => file.mode === "glob").length,
        projectId,
        ruleFiles: normalized.length,
    });

    // The revision of the list as written, for the editor's next save: never one read back from a lagging replica.
    return { files: normalized, revision: ruleFilesRevision(projectRuleFiles({ context: kept ? project.context : undefined, ruleFiles: normalized })) };
};
