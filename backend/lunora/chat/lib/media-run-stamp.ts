/**
 * What a media job records on its pending placeholder about the run it is: how many images the request asked for, who started it, and
 * whether it was stopped. The thread query puts a row's `providerMetadata` on its parts, so the web draws one skeleton cell per requested
 * image from this (not from the composer's live setting) and a "Stopped" state from the mark. It sits in `providerMetadata` beside the job
 * stamp (`chat/media-abandon.ts`), so no column or validator changes. Absent on every row written before it: one image, nobody's, running.
 * Pure, so the web can import it (`@neore/backend/chat/media-run-stamp`).
 */

/** The `providerMetadata` namespace the run's request lives under. */
const MEDIA_RUN_NAMESPACE = "neoreMedia";

/** A request clamps its count to this (`/chat/media`); the reader never draws more cells than that, whatever a row holds. */
export const MEDIA_RUN_STAMP_MAX_IMAGES = 4;

type RunFields = Record<string, unknown> | undefined;

const runFieldsOf = (providerMetadata: unknown): RunFields =>
    (providerMetadata as Record<string, Record<string, unknown> | undefined> | null | undefined)?.[MEDIA_RUN_NAMESPACE];

/** The stamp for a run's pending row: its requested image count (images only) and the person who started it. */
export const mediaRunStamp = ({ numImages, runBy }: { numImages?: number; runBy?: string }): Record<string, Record<string, number | string>> => {
    return { [MEDIA_RUN_NAMESPACE]: { ...(numImages !== undefined && { numImages }), ...(runBy !== undefined && { runBy }) } };
};

/** How many images the placeholder's run asked for; one when the row does not say. */
export const requestedImageCount = (providerMetadata: unknown): number => {
    const count = runFieldsOf(providerMetadata)?.numImages;

    return typeof count === "number" && Number.isSafeInteger(count) && count >= 1 ? Math.min(count, MEDIA_RUN_STAMP_MAX_IMAGES) : 1;
};

/** The person who started the run, when the row says. */
export const mediaRunBy = (providerMetadata: unknown): string | undefined => {
    const runBy = runFieldsOf(providerMetadata)?.runBy;

    return typeof runBy === "string" ? runBy : undefined;
};

/** `providerMetadata` with the run marked stopped, keeping whatever else the row carries. */
export const withStoppedMark = (providerMetadata: unknown): Record<string, unknown> => {
    const previous = (typeof providerMetadata === "object" && providerMetadata !== null ? providerMetadata : {}) as Record<string, unknown>;

    return { ...previous, [MEDIA_RUN_NAMESPACE]: { ...runFieldsOf(providerMetadata), stopped: true } };
};

/** Whether the run that wrote the row was stopped by its person. */
export const isStoppedMedia = (providerMetadata: unknown): boolean => runFieldsOf(providerMetadata)?.stopped === true;
