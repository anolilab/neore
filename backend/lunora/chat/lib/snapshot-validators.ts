/**
 * The stored and returned shape of a frozen chat snapshot (`chat/snapshots.ts`).
 *
 * It is the public share page's allow-list (`public-thread.ts`) with two differences: a file is never kept, whoever made it (a signed
 * URL must not be frozen into a row that lives for weeks), and a tool call may carry its redacted input and output when the owner chose
 * to include tool details.
 */
import { v } from "lunorash/server";
import type { Infer } from "lunorash/server";

/** Who may read a link: anyone holding it, or only signed-in members of the chat's organization. */
export const vAudience = v.union(v.literal("anyone"), v.literal("organization"));

export const vSnapshotPart = v.union(
    v.object({ text: v.string(), type: v.literal("text") }),
    v.object({ title: v.optional(v.string()), type: v.literal("source-url"), url: v.string() }),
    v.object({ mediaType: v.optional(v.string()), type: v.literal("attachment") }),
    v.object({ input: v.optional(v.string()), output: v.optional(v.string()), toolName: v.string(), type: v.literal("tool") }),
);

export const vSnapshotMessage = v.object({
    createdAt: v.number(),
    id: v.string(),
    parts: v.array(vSnapshotPart),
    role: v.union(v.literal("user"), v.literal("assistant")),
    speakerName: v.optional(v.string()),
});

export type SnapshotPart = Infer<typeof vSnapshotPart>;
export type SnapshotMessage = Infer<typeof vSnapshotMessage>;
