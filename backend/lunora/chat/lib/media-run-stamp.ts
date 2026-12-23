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
import { isReferenceId } from "@neore/ai/models";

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

/** A request carries at most this many reference ids; the reader never takes more from a row. */
export const MEDIA_RUN_STAMP_MAX_REFERENCES = 16;

const MAX_STAMPED_TEXT = 128;

/**
 * What a media run was asked to do, as the server accepted it, so a tile of its result can be run again as it was: the model, the
 * references (their ids, never URLs: `msg:`, `file:` or `doc:`, as `/chat/media` resolved them), and the settings the job has. Every
 * field but the model is optional; a row written before the record has none of it.
 */
export interface MediaTileRun {
    aspectRatio?: string;
    duration?: number;
    /** How many of the run's references were library files or documents (`file:`/`doc:`), whose ids are not recorded: they name the runner's own rows. */
    libraryReferences?: number;
    model: string;
    numImages?: number;
    /** The run's references that are images of its own chat (`msg:` ids), which every reader of the chat may already see. */
    referenceIds?: string[];
    seed?: number;
}

/** The record's own fields as the job writes them: the model, and whichever settings it was given. */
export type MediaRunRecord = Omit<MediaTileRun, "libraryReferences" | "numImages">;

/**
 * Only an image of the run's own chat (`msg:`) is recorded by id: the row reaches everyone who reads the chat, and a `file:` or `doc:` id names a
 * row of the runner's own library, which no one else should read. A run's library references are only counted ({@link MediaTileRun.libraryReferences}),
 * so a tile run again can say how many it cannot bring back.
 */
const messageReferenceIds = (ids: ReadonlyArray<string> | undefined): string[] => (ids ?? []).filter((id) => id.startsWith("msg:"));

const libraryReferenceCount = (ids: ReadonlyArray<string> | undefined): number => (ids ?? []).length - messageReferenceIds(ids).length;

/**
 * The stamp for a run's pending row: its requested image count (images only), the run's record ({@link MediaTileRun}) and, for a run Stop
 * can end (`requestedAt` set), the person who started it. The job's own mark (`mediaJobStamp`) comes first and is kept.
 */
export const runStampFor = (
    jobStamp: MediaRunMetadata | undefined,
    { numImages, requestedAt, run, userId }: { numImages?: number; requestedAt: number | undefined; run?: MediaRunRecord; userId: string },
): MediaRunMetadata => {
    return {
        ...jobStamp,
        [MEDIA_RUN_NAMESPACE]: {
            ...(numImages !== undefined && { numImages }),
            ...(run !== undefined && {
                ...(run.aspectRatio !== undefined && { aspectRatio: run.aspectRatio }),
                ...(run.duration !== undefined && { duration: run.duration }),
                ...(libraryReferenceCount(run.referenceIds) > 0 && { libraryReferences: libraryReferenceCount(run.referenceIds) }),
                model: run.model,
                ...(messageReferenceIds(run.referenceIds).length > 0 && { referenceIds: messageReferenceIds(run.referenceIds) }),
                ...(run.seed !== undefined && { seed: run.seed }),
            }),
            ...(requestedAt !== undefined && { runBy: userId }),
        },
    };
};

const textOf = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 && value.length <= MAX_STAMPED_TEXT ? value : undefined);

/**
 * The run's record as a row carries it, read defensively (a stored row is untrusted input here): the model, and only the fields that
 * hold what they should. `undefined` for a row with no model, which is every row written before the record.
 */
export const mediaTileRunOf = (providerMetadata: unknown): MediaTileRun | undefined => {
    const fields = runFieldsOf(providerMetadata);
    const model = textOf(fields?.model);

    if (fields === undefined || model === undefined) {
        return undefined;
    }

    const aspectRatio = textOf(fields.aspectRatio);
    const { duration, libraryReferences, numImages, referenceIds, seed } = fields;
    const ids = Array.isArray(referenceIds)
        ? referenceIds
              .filter((id): id is string => typeof id === "string" && id.startsWith("msg:") && isReferenceId(id))
              .slice(0, MEDIA_RUN_STAMP_MAX_REFERENCES)
        : [];

    return {
        ...(aspectRatio !== undefined && { aspectRatio }),
        ...(typeof duration === "number" && Number.isFinite(duration) && duration > 0 && { duration }),
        ...(typeof libraryReferences === "number" &&
            Number.isSafeInteger(libraryReferences) &&
            libraryReferences >= 1 && { libraryReferences: Math.min(libraryReferences, MEDIA_RUN_STAMP_MAX_REFERENCES) }),
        model,
        ...(typeof numImages === "number" &&
            Number.isSafeInteger(numImages) &&
            numImages >= 1 && { numImages: Math.min(numImages, MEDIA_RUN_STAMP_MAX_IMAGES) }),
        ...(ids.length > 0 && { referenceIds: ids }),
        ...(typeof seed === "number" && Number.isSafeInteger(seed) && { seed }),
    };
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

/**
 * `providerMetadata` without the run's author (`runBy`) and its reference ids: for an organization reader (`agent/org-reader-projection.ts`).
 */
export const withoutRunPrivate = (providerMetadata: unknown): MediaRunMetadata => {
    const fields = runFieldsOf(withoutRunBy(providerMetadata));

    if (fields === undefined || !("referenceIds" in fields)) {
        return withoutRunBy(providerMetadata);
    }

    return {
        ...withoutRunBy(providerMetadata),
        [MEDIA_RUN_NAMESPACE]: Object.fromEntries(Object.entries(fields).filter(([key]) => key !== "referenceIds")),
    } as MediaRunMetadata;
};

/**
 * What a run's final save writes as the row's `providerMetadata`: the provider's own, with the run's record added (no author), so the
 * record outlives the pending row's stamp, which the save replaces. Unchanged when the stamp holds no record.
 */
export const withRunRecord = (providerMetadata: unknown, stamp: unknown): MediaRunMetadata | undefined => {
    const { model, numImages, ...rest } = (runFieldsOf(withoutRunBy(stamp)) ?? {}) as Record<string, JSONValue>;

    if (model === undefined && numImages === undefined) {
        return providerMetadata === undefined ? undefined : (asMetadata(providerMetadata) as MediaRunMetadata);
    }

    return {
        ...(asMetadata(providerMetadata) as MediaRunMetadata),
        [MEDIA_RUN_NAMESPACE]: { ...(model !== undefined && { model }), ...(numImages !== undefined && { numImages }), ...rest },
    };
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
