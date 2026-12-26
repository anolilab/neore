import { describe, expect, it } from "vitest";

import { internal } from "../_generated/internal";
import { documentExtractions } from "../queues";
import { CONSUME_EXTRACTION_MESSAGE_REF, RECONCILE_DOCUMENT_JOB_REF } from "./document-jobs-refs";

describe("document-jobs-refs", () => {
    it("names the same functions as the generated references", () => {
        expect(CONSUME_EXTRACTION_MESSAGE_REF).toBe(internal.agent.extraction_jobs.consumeExtractionMessage.__lunoraRef);
        expect(RECONCILE_DOCUMENT_JOB_REF).toBe(internal.agent.extraction_jobs.reconcileDocumentJob.__lunoraRef);
    });

    it("declares the queue the document-jobs Worker sends to, under the name the deploy creates", () => {
        expect(documentExtractions.name).toBe("document-extractions");
    });
});
