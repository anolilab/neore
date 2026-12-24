/**
 * What a person's own choice for the project of a run leaves of their MCP servers and connected apps (`projects/tool-choice.ts`).
 *
 * Applied by every path that assembles a run's tools (`buildAgentTools`) and by the MCP app proxy, BEFORE any server is connected or
 * any token is obtained or refreshed. It only narrows. The project is read server-side from the run's thread (a sub-agent child's
 * lead thread), or is the one a task row names: never an argument a client sends. A read that fails gives NO external server.
 */
import { internal } from "../../_generated/internal";
import type { ActionCtx } from "../../_generated/server";
import { connectorServerKey } from "../../bots/tool-selectors";
import { toolsLogger } from "../../lib/logger";
import { projectChoiceKeeps, projectChoiceKeepsServer } from "../../projects/tool-choice-rules";

/** What the choices of a run's project(s) leave. Several lists narrow together: a server must be in every one. */
export interface ProjectToolFilter {
    /** Whether a connected app is kept. */
    keepsConnector: (slug: string) => boolean;
    /**
     * Whether a server (a connector by its slug, else one the person added by its address) is kept. `shared`: the keys more than one of
     * the person's saved servers have (`sharedServerKeys`), which keep none of them.
     */
    keepsServer: (server: { connectorSlug?: string; url?: string }, shared?: ReadonlySet<string>) => boolean;
    /** False when there is no choice at all, so nothing is narrowed. */
    narrows: boolean;
}

const NO_CHOICE: ProjectToolFilter = { keepsConnector: () => true, keepsServer: () => true, narrows: false };

/** Built from the lists of the choices found: each is a project's list of server keys. */
export const projectToolFilter = (lists: ReadonlyArray<ReadonlyArray<string>>): ProjectToolFilter =>
    lists.length === 0
        ? NO_CHOICE
        : {
              keepsConnector: (slug) => lists.every((list) => projectChoiceKeeps(list, connectorServerKey(slug))),
              keepsServer: (server, shared) => lists.every((list) => projectChoiceKeepsServer(list, server, shared)),
              narrows: true,
          };

/** What a run reads when the choice cannot be read: no external server, never more than the person chose. */
const NO_SERVERS_FILTER: ProjectToolFilter = projectToolFilter([[]]);

/**
 * The filter for a run of `userId`'s (the person whose servers are loaded). `projectId` is a project the SERVER knows (a task's own);
 * `threadId` is the chat the run is in, whose project is read here. Both apply when both are given, so a task whose chat was moved to
 * another project is narrowed by either choice. A run with neither, or a chat with no project, makes no read of the person's settings.
 * Never rejects: a failed read is {@link NO_SERVERS_FILTER}.
 */
export const readRunProjectToolChoice = async (
    ctx: Pick<ActionCtx, "runQuery">,
    { projectId, threadId, userId }: { projectId?: string; threadId?: string; userId: string },
): Promise<ProjectToolFilter> => {
    if (projectId === undefined && threadId === undefined) {
        return NO_CHOICE;
    }

    try {
        const projects = new Set<string>(projectId === undefined ? [] : [projectId]);

        if (threadId !== undefined) {
            const found = await ctx.runQuery(internal.projects.tool_choice.getRunProjectId, { threadId });

            // Anything but a project id or "none" is an answer this cannot read as "no project".
            if (found !== null && typeof found !== "string") {
                throw new TypeError("The run's project was not an id.");
            }

            if (found !== null) {
                projects.add(found);
            }
        }

        const choices = await Promise.all(
            [...projects].map(async (id) => await ctx.runQuery(internal.projects.tool_choice.getProjectToolKeys, { projectId: id, userId })),
        );

        if (choices.some((choice) => choice !== null && !Array.isArray(choice))) {
            throw new TypeError("A project's choice was not a list.");
        }

        return projectToolFilter(choices.flatMap((choice) => (choice === null ? [] : [choice])));
    } catch (error: unknown) {
        // No key or address in the log: only that the read failed.
        toolsLogger.warn("[TOOLS] Project tool choice unavailable, offering no external servers:", error, { userId });

        return NO_SERVERS_FILTER;
    }
};
