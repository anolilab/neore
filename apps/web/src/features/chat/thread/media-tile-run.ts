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
    references: ReferenceSelection[];
    /** Recorded references that cannot be rebuilt here and are left out of the run. */
    unavailable: number;
}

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
    record: Pick<MediaTileRun, "referenceIds">;
    tileSrc: string;
}): TileRunPlan => {
    const references: ReferenceSelection[] = [];
    let unavailable = 0;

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

    return { references: cap === undefined ? references : references.slice(0, cap), unavailable };
};
