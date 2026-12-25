import z from "zod/v4";

import { internal } from "../../_generated/internal";

/**
 * Knowledge Base Search Tool
 *
 * Allows the AI to search user-uploaded knowledge base files
 * for relevant information using vector similarity search.
 * Follows the searchMemory tool pattern.
 */
import type { ToolCtx as ToolContext } from "../../agent/client";
import { createTool } from "../../agent/client";

interface SearchHit {
    chunkIndex: number;
    content: string;
    fileName: string;
    pageNumber?: number;
    pageTo?: number;
    score: number;
    sectionHeading?: string;
}

/** A hit as the model reads it: `section` is the heading path and `pages` the range (`"14-15"`), for an answer to cite. */
export const modelHit = ({ pageNumber, pageTo, sectionHeading, ...hit }: SearchHit) => {
    return {
        ...hit,
        ...(pageNumber !== undefined && {
            pageNumber,
            pages: pageTo !== undefined && pageTo > pageNumber ? `${String(pageNumber)}-${String(pageTo)}` : String(pageNumber),
        }),
        ...(sectionHeading && { section: sectionHeading }),
    };
};

/**
 * `admittedRun` is set ONLY on the admitted variant below, which `buildAgentTools`
 * swaps in for a run the stream gate admitted (`chat/lib/agent-tools.ts`). The
 * default searches no locked chat's own files; it never reads the flag from
 * the model's input.
 */
const makeKnowledgeSearchTool = (admittedRun: boolean) =>
    createTool<{ fileIds?: string[]; query: string }, { results: ReturnType<typeof modelHit>[] }, ToolContext>({
        description:
            "Search your uploaded knowledge base files for relevant information. " +
            "Use this when the user has uploaded documents to their knowledge base and you need to " +
            "find specific facts, data, or context from those files. " +
            "Results are ranked by relevance using semantic similarity. " +
            "Each result may carry `section` (its heading path) and `pages` (its page range): cite them when you answer from it, only when present; never invent pages.",
        execute: async (context, { fileIds, query }) => {
            if (!context.userId) {
                return { results: [] };
            }

            try {
                const results = await context.runAction(internal.knowledge.retrieve.search, {
                    // A task's run searches only the files the task allows, read from the task by the server.
                    ...(context.chainSource !== undefined && { chainSource: context.chainSource }),
                    fileIds,
                    // Where the run started: the chat's own organization decides first (`policyOrganizationOf`).
                    ...(context.organizationId && { organizationId: context.organizationId }),
                    query,
                    threadId: context.threadId ?? undefined,
                    userId: context.userId,
                    ...(admittedRun && { admittedRun: true }),
                });

                return { results: results.map((hit) => modelHit(hit)) };
            } catch (error) {
                console.warn("[knowledge_search] Search failed:", error);

                return { results: [] };
            }
        },
        inputSchema: z.object({
            fileIds: z.array(z.string()).optional().meta({ description: "Optional: limit search to specific knowledge file IDs" }),
            query: z.string().min(1).max(2000).meta({ description: "Natural language query describing what to search for in the knowledge base" }),
        }),
        title: "Knowledge Base Search",
    });

const knowledgeSearchTool = makeKnowledgeSearchTool(false);

/** The same tool for a run admitted under its chat's lock (`buildAgentTools`'s `admittedRun`). */
export const admittedKnowledgeSearchTool = makeKnowledgeSearchTool(true);

export default knowledgeSearchTool;
