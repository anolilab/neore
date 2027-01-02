/** The review of the secrets in a draft: a row for each, decided together. The rules only; the sheet draws them. */
import type { HeldSecret } from "@neore/ai/utils";
import { guessSecretProvider, offeredSecret } from "@neore/ai/utils";
import { SECRET_HEADER_VALUE_MAX } from "@neore/backend/request-secret-limits";
import type { SecretDestination } from "@neore/backend/secret-destination";
import { destinationKey, emptyDestination, fitsDestination, isSavableSecret, savesSecret } from "@neore/backend/secret-destination";

/** The choices beside the places a secret is saved in. */
export const LEAVE_OUT = "leave-out";
export const AS_TYPED = "as-typed";

export type SaveFailure = "failed" | "moved" | "unconfirmed" | "weak";

export interface ReviewRow {
    destination: SecretDestination;
    failure?: SaveFailure;
    /** The token's id; empty for a secret the person adds by hand, which stands nowhere in the draft. */
    id: string;
    /** What is saved. The person may correct it, for example to put `Bearer ` before it. */
    value: string;
}

export const startRow = ({ id, value }: HeldSecret): ReviewRow => {
    const offered = isSavableSecret(value) ? offeredSecret(value, SECRET_HEADER_VALUE_MAX) : value;

    return { destination: emptyDestination(guessSecretProvider(offered)), id, value: offered };
};

/** Another secret of this review goes there, or went there already: the second save would overwrite the first. */
export const isPlaceTaken = (row: ReviewRow, rows: ReadonlyArray<ReviewRow>, savedPlaces: ReadonlyArray<string>): boolean => {
    if (!savesSecret(row.destination)) {
        return false;
    }

    const key = destinationKey(row.destination);

    return savedPlaces.includes(key) || rows.slice(0, rows.indexOf(row)).some((other) => savesSecret(other.destination) && destinationKey(other.destination) === key);
};

/** Whether the person has said what happens to it, and it can. */
export const isDecided = (
    row: ReviewRow,
    { rows, savedPlaces, servers }: { rows: ReadonlyArray<ReviewRow>; savedPlaces: ReadonlyArray<string>; servers: ReadonlyArray<{ name: string }> },
): boolean =>
    row.destination.kind === LEAVE_OUT
    || row.destination.kind === AS_TYPED
    || (fitsDestination(row.value, row.destination, servers) && !isPlaceTaken(row, rows, savedPlaces));
