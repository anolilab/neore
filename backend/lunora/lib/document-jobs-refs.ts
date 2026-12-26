/**
 * The dispatch path of the function the `document-extractions` queue consumer names (`queues.ts`).
 *
 * A module of its own with no imports, like `job-once-refs.ts`: `queues.ts` is loaded by `alchemy.run.ts`, whose program must not pull in
 * `_generated/internal`. `document-jobs-refs.test.ts` pins the string to the generated reference.
 */
export const CONSUME_EXTRACTION_MESSAGE_REF = "agent_extraction_jobs:consumeExtractionMessage";
export const RECONCILE_DOCUMENT_JOB_REF = "agent_extraction_jobs:reconcileDocumentJob";
