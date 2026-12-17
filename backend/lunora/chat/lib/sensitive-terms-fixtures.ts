import type { SensitiveTermEntry } from "./sensitive-terms";

/**
 * Entries for a list of terms, with ids that are easy to read in a test. Production ids are random (`newPlaceholderId`);
 * these are only for tests, which need a fixed id per term.
 */
export const entriesOf = (terms: ReadonlyArray<string>): SensitiveTermEntry[] =>
    terms.map((term, index) => {
        return { id: (index + 1).toString(16).padStart(8, "0"), term };
    });
