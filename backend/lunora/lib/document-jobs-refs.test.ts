import { describe, expect, it } from "vitest";

import { internal } from "../_generated/internal";
import { documentExtractions, extractionDispatchOf } from "../queues";
import { CONSUME_EXTRACTION_MESSAGE_REF, CONSUME_KNOWLEDGE_MESSAGE_REF } from "./document-jobs-refs";

describe("document-jobs-refs", () => {
    it("names the same functions as the generated references", () => {
        expect(CONSUME_EXTRACTION_MESSAGE_REF).toBe(internal.agent.extraction_jobs.consumeExtractionMessage.__lunoraRef);
        expect(CONSUME_KNOWLEDGE_MESSAGE_REF).toBe(internal.knowledge.extraction_jobs.consumeKnowledgeExtractionMessage.__lunoraRef);
    });

    it("sends a chat file's message as it is, on the root shard", () => {
        const message = { fileId: "k3n0c1xv", jobId: "job-1", pagesDone: 1, pagesTotal: 2, type: "progress" as const };

        expect(extractionDispatchOf(message)).toStrictEqual({ args: message, ref: CONSUME_EXTRACTION_MESSAGE_REF });
    });

    it("sends a knowledge file's message to its uploader's shard, with the row id and the file id apart", () => {
        const message = { fileId: "knowledge:user-1:row_2", jobId: "job-1", pagesDone: 1, pagesTotal: 2, type: "done" as const };

        expect(extractionDispatchOf(message)).toStrictEqual({
            args: { ...message, fileId: "row_2", fileRef: "knowledge:user-1:row_2" },
            ref: CONSUME_KNOWLEDGE_MESSAGE_REF,
            shardKey: "user-1",
        });
    });

    it.each(["knowledge:user-1", "knowledge:user-1:row:more", "agent-files:user:row", "xknowledge:u:r"])("reads %s as no knowledge file", (fileId) => {
        expect(extractionDispatchOf({ fileId, jobId: "job-1", pagesDone: 0, pagesTotal: 0, type: "done" }).ref).toBe(CONSUME_EXTRACTION_MESSAGE_REF);
    });

    it("declares the queue the document-jobs Worker sends to, under the name the deploy creates", () => {
        expect(documentExtractions.name).toBe("document-extractions");
    });
});
