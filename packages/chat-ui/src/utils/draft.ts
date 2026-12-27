/**
 * A failed send's text, put back in front of what was typed since, so neither is lost. What was typed meanwhile goes on a line of
 * its own below.
 */
export const restoreDraft = (failed: string, typedSince: string): string => (typedSince.trim() === "" ? failed : `${failed}\n${typedSince}`);
