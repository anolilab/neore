import { describe, expect, it } from "vitest";

import { internal } from "../_generated/internal";
import { documentExtractions } from "../queues";
import { CONSUME_EXTRACTION_MESSAGE_REF } from "./document-jobs-refs";

describe("document-jobs-refs", () => {
    it("names the same functions as the generated references", () => {
        expect(CONSUME_EXTRACTION_MESSAGE_REF).toBe(internal.agent.extraction_jobs.consumeExtractionMessage.__lunoraRef);
    });

    it("declares the queue the document-jobs Worker sends to, under the name the deploy creates", () => {
        expect(documentExtractions.name).toBe("document-extractions");
    });
});
