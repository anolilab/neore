/**
 * What running a gallery tile again sends: the references its run used, rebuilt from the ids the server recorded
 * (`backend/lunora/chat/lib/media-run-stamp.ts`). The server re-validates every one on send, as for any run: an image deleted since, or a
 * chat no longer readable, refuses the run with the standard "no longer available" answer.
 *
 * An id alone is not a sendable reference: a request pairs each id with a URL, and the gateway wants a valid one. A `msg:` id names an
 * image of this chat's own messages, which the server signs itself and whose URL it ignores, so the gallery's own tile stands in. A
 * `file:` or `doc:` id names a row of the runner's library, which the server matches to the row's exact URL: the ids carry none, so only
 * what the composer's picker holds for that id can be rebuilt, and the rest is counted as not available.
 */
import type { MediaTileRun } from "@neore/backend/chat/media-run-stamp";

import type { ReferenceSelection } from "@/features/chat/components/reference-picker/types";

export interface TileRunPlan {
    /** Recorded references the tile's model takes too few of: the ones past its cap, left out of the run. */
    dropped: number;
    references: ReferenceSelection[];
    /** Recorded references that cannot be rebuilt here (a library file or document, whose id is not recorded) and are left out of the run. */
    unavailable: number;
}

/** What a run leaves out, for the line above the buttons: what cannot be rebuilt and what the model cannot take. */
export const leftOutCount = ({ dropped, unavailable }: Pick<TileRunPlan, "dropped" | "unavailable">): number => dropped + unavailable;

export const planTileRun = ({
    cap,
    composerReferences,
    items,
    mediaTypes,
    record,
    tileSrc,
}: {
    /** How many references the tile's model takes; every one when unknown. */
    cap: number | undefined;
    composerReferences: ReadonlyArray<ReferenceSelection>;
    items: ReadonlyArray<{ id: string; src: string }>;
    mediaTypes: ReadonlyMap<string, string>;
    record: Pick<MediaTileRun, "libraryReferences" | "referenceIds">;
    tileSrc: string;
}): TileRunPlan => {
    const references: ReferenceSelection[] = [];
    // Library files and documents are only counted by the record (their ids are the runner's own rows and are not kept).
    let unavailable = record.libraryReferences ?? 0;

    const recorded = record.referenceIds ?? [];

    for (const id of recorded) {
        if (id.startsWith("msg:")) {
            references.push({ id, mimeType: mediaTypes.get(id) ?? "image/png", url: items.find((item) => item.id === id)?.src ?? tileSrc });

            continue;
        }

        const held = composerReferences.find((reference) => reference.id === id);

        if (held) {
            references.push(held);
        } else {
            unavailable += 1;
        }
    }

    const kept = cap === undefined ? references : references.slice(0, cap);

    return { dropped: references.length - kept.length, references: kept, unavailable };
};
