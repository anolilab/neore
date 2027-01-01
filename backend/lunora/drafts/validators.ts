import { v } from "lunorash/server";

/** `rules.ts#DraftDeviceKind`: all another device is told of the one a draft was typed on. */
export const vDeviceKind = v.union(v.literal("computer"), v.literal("phone"), v.literal("tablet"));

/** The device that wrote a draft last: an id it made up for itself, which leaves the server for nobody, and its kind. */
export const vDevice = v.object({ id: v.string().max(255), kind: vDeviceKind });

/** `rules.ts#DraftEnd`. */
export const vDraftEnd = v.union(v.literal("emptied"), v.literal("replaced"), v.literal("sent"));

/** What a send says of the draft it was written from (`store.ts#SentDraft`). */
export const vSentDraft = v.object({ id: v.string().max(255), revision: v.optional(v.number()), unanswered: v.optional(v.string().max(255)) });

const vCount = v.number().check((value) => Number.isSafeInteger(value) && value >= 1 && value <= 100, { message: "A count is 1 to 100" });

/** What stayed on the device a draft was typed on, as counts alone: never a name or an id of a file. */
export const vLeft = v.object({ files: v.optional(vCount), references: v.optional(vCount), voiceNotes: v.optional(vCount) });
