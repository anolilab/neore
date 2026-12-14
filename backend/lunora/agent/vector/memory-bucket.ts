/**
 * The probe bucket of a memory vector: one of {@link MEMORY_BUCKETS} values, stored on the vector row and written to the index as
 * the `memory_bucket` metadata field. The read-back (`memory/vector-scope-verify.ts`) adds it to its filtered query, so identical
 * embeddings, which a similarity query cannot tell apart, are split into about a sixteenth each and the answer is short enough to
 * prove a vector is missing.
 */
export const MEMORY_BUCKETS = 16;

/** A bucket for a new vector: random, stored with the row, so it never changes. */
export const newMemoryBucket = (): string => String(Math.floor(Math.random() * MEMORY_BUCKETS));
