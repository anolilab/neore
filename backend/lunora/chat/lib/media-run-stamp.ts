/**
 * What a media job records on its pending placeholder about the run it is: how many images the request asked for, who started it (a run
 * Stop can end), and whether it was stopped. The thread query puts a row's `providerMetadata` on its parts, so the web draws one skeleton
 * cell per requested image from this (not from the composer's live setting) and a "Stopped" state from the mark. It sits in
 * `providerMetadata` beside the job stamp (`chat/media-abandon.ts`), so no column or validator changes. Absent on every row written before
 * it: one image, nobody's, running.
 *
 * `runBy` is written only for a run Stop can end (the job carries `requestedAt`), is the owner's account id, and is dropped once the run
 * settles; an organization reader's projection never sees it (`agent/org-reader-projection.ts`).
 *
 * Pure, so the web can import it (`@neore/backend/chat/media-run-stamp`).
 */
import type { JSONValue } from "@ai-sdk/provider";

/** The `providerMetadata` of a media row, as the agent saves it. */
export type MediaRunMetadata = Record<string, Record<string, JSONValue>>;

/** The `providerMetadata` namespace the run's request lives under. */
const MEDIA_RUN_NAMESPACE = "neoreMedia";

/** A request clamps its count to this (`/chat/media`); the reader never draws more cells than that, whatever a row holds. */
export const MEDIA_RUN_STAMP_MAX_IMAGES = 4;

export const AUDIO_GENERATING_MARKER = "__AUDIO_GENERATING__";
export const IMAGE_GENERATING_MARKER = "__IMAGE_GENERATING__";
export const MUSIC_GENERATING_MARKER = "__MUSIC_GENERATING__";
export const VIDEO_GENERATING_MARKER = "__VIDEO_GENERATING__";

/** The placeholder texts the generate actions write (image, audio, video, music): a row with one of them is a run in progress. */
export const MEDIA_GENERATING_MARKERS: ReadonlySet<string> = new Set([
    AUDIO_GENERATING_MARKER,
    IMAGE_GENERATING_MARKER,
    MUSIC_GENERATING_MARKER,
    VIDEO_GENERATING_MARKER,
]);

/** The runs Stop can end. Music is not in it: its job never asks whether it was stopped, so ending its row would not stop the call. */
export const STOPPABLE_MEDIA_MARKERS: ReadonlySet<string> = new Set([AUDIO_GENERATING_MARKER, IMAGE_GENERATING_MARKER, VIDEO_GENERATING_MARKER]);

/** The text of a media reply its person stopped. The thread view shows its own translated label for the mark. */
export const STOPPED_MEDIA_TEXT = "Stopped";

type RunFields = Record<string, unknown> | undefined;

const runFieldsOf = (providerMetadata: unknown): RunFields =>
    (providerMetadata as Record<string, Record<string, unknown> | undefined> | null | undefined)?.[MEDIA_RUN_NAMESPACE];

const asMetadata = (providerMetadata: unknown): Record<string, unknown> =>
    (typeof providerMetadata === "object" && providerMetadata !== null ? providerMetadata : {}) as Record<string, unknown>;

/**
 * The stamp for a run's pending row: its requested image count (images only) and, for a run Stop can end (`requestedAt` set), the person
 * who started it. The job's own mark (`mediaJobStamp`) comes first and is kept.
 */
export const runStampFor = (
    jobStamp: MediaRunMetadata | undefined,
    { numImages, requestedAt, userId }: { numImages?: number; requestedAt: number | undefined; userId: string },
): MediaRunMetadata => {
    return { ...jobStamp, [MEDIA_RUN_NAMESPACE]: { ...(numImages !== undefined && { numImages }), ...(requestedAt !== undefined && { runBy: userId }) } };
};

/** How many images the placeholder's run asked for; one when the row does not say. */
export const requestedImageCount = (providerMetadata: unknown): number => {
    const count = runFieldsOf(providerMetadata)?.numImages;

    return typeof count === "number" && Number.isSafeInteger(count) && count >= 1 ? Math.min(count, MEDIA_RUN_STAMP_MAX_IMAGES) : 1;
};

/** The person who started a run Stop can end, when the row says (a pending row only: it is dropped when the run settles). */
export const mediaRunBy = (providerMetadata: unknown): string | undefined => {
    const runBy = runFieldsOf(providerMetadata)?.runBy;

    return typeof runBy === "string" ? runBy : undefined;
};

/** `providerMetadata` without the run's author: for a row whose run has settled, and for a reader who must not see the author. */
export const withoutRunBy = (providerMetadata: unknown): MediaRunMetadata => {
    const fields = runFieldsOf(providerMetadata);

    if (fields === undefined || !("runBy" in fields)) {
        return asMetadata(providerMetadata) as MediaRunMetadata;
    }

    const rest = Object.fromEntries(Object.entries(fields).filter(([key]) => key !== "runBy"));

    return { ...asMetadata(providerMetadata), [MEDIA_RUN_NAMESPACE]: rest } as MediaRunMetadata;
};

/** `providerMetadata` with the run marked stopped (a settled run: no author), keeping whatever else the row carries. */
export const withStoppedMark = (providerMetadata: unknown): MediaRunMetadata =>
    ({ ...withoutRunBy(providerMetadata), [MEDIA_RUN_NAMESPACE]: { ...runFieldsOf(withoutRunBy(providerMetadata)), stopped: true } }) as MediaRunMetadata;

/** Whether the run that wrote the row was stopped by its person. */
export const isStoppedMedia = (providerMetadata: unknown): boolean => runFieldsOf(providerMetadata)?.stopped === true;

/** The one "Stopped" reply: what a pending row becomes, whichever of Stop (`chat/media-stop.ts`) or the job (`chat/lib/media-stop-job.ts`) writes it. */
export const stoppedMediaReply = (providerMetadata: unknown) => {
    return {
        message: { content: [{ text: STOPPED_MEDIA_TEXT, type: "text" as const }], role: "assistant" as const },
        providerMetadata: withStoppedMark(providerMetadata),
        text: STOPPED_MEDIA_TEXT,
    };
};
