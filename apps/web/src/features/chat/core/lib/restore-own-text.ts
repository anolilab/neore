/**
 * A message the caller wrote in a thread shared with others is stored with their sensitive terms as placeholders (`⟦N<id>⟧`). The
 * thread's owner reads their own back from the server; a collaborator's terms live on their own shard, so the server returns their
 * rows as stored and `restoreOwnText` puts the terms back. The server shows every other person's placeholder as a label, so any
 * placeholder left in the messages is the caller's own, or one the action turns into the label: restoring it reveals nothing the
 * caller does not already hold.
 */

/** A placeholder as the backend writes it (`chat/lib/sensitive-terms.ts`): `⟦N` and eight hex digits. */
const PLACEHOLDER = /⟦N[\da-f]{8}⟧/u;

/** The most strings one `restoreOwnText` call takes (`MAX_RESTORE_TEXTS` in the backend). */
export const RESTORE_BATCH = 300;

const hasPlaceholder = (text: string): boolean => text.includes("⟦") && PLACEHOLDER.test(text);

/** Every distinct string of `value` that holds a placeholder. */
export const placeholderStrings = (value: unknown, into: Set<string> = new Set()): Set<string> => {
    if (typeof value === "string") {
        if (hasPlaceholder(value)) {
            into.add(value);
        }
    } else if (Array.isArray(value)) {
        for (const item of value) {
            placeholderStrings(item, into);
        }
    } else if (value !== null && typeof value === "object") {
        for (const item of Object.values(value)) {
            placeholderStrings(item, into);
        }
    }

    return into;
};

/**
 * `value` with each string of `restored` replaced. Anything with no string to replace is returned as it is, so an unchanged
 * message keeps its identity and the list does not render again.
 */
export const applyRestored = <VALUE>(value: VALUE, restored: ReadonlyMap<string, string>): VALUE => {
    if (typeof value === "string") {
        return (restored.get(value) ?? value) as VALUE;
    }

    if (Array.isArray(value)) {
        const mapped = value.map((item) => applyRestored(item, restored));

        return mapped.some((item, index) => item !== value[index]) ? (mapped as VALUE) : value;
    }

    if (value !== null && typeof value === "object") {
        let changed = false;
        const entries = Object.entries(value).map(([key, item]) => {
            const next = applyRestored(item, restored);

            changed ||= next !== item;

            return [key, next] as const;
        });

        return changed ? (Object.fromEntries(entries) as VALUE) : value;
    }

    return value;
};
