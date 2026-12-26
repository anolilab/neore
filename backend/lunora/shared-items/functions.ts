/**
 * What the caller shares now, over every way of sharing (`sources.ts`): links anyone can open, invites not used yet, people with access,
 * and what an organization or the public can read. Read only. Each row is ended by the mutation of its own kind, which checks the caller
 * again, so this list grants and decides nothing.
 */
import { LunoraError, v } from "lunorash/server";

import { getMembersByUserId } from "../auth/lib/better-auth-queries";
import { authQuery, rateLimit } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import type { ReadMeter, SharedItem, SharedItemKind } from "./sources";
import { SOURCES, vSharedItem } from "./sources";

/** The sources in the order the list reads them: what the most people can open comes first. */
const ORDER: ReadonlyArray<SharedItemKind> = [
    "chat_public",
    "chat_snapshot",
    "chat_guest_link",
    "chat_organization",
    "chat_person",
    "chat_invite",
    "knowledge_collection",
    "page_person",
    "page_public",
    "page_invite",
    "workflow_public",
    "skill",
];

/** A call stops once it has this many rows, has read one page of whole documents, or has read this many pages, kept rows or none. */
const ENOUGH = 50;
const MAX_READS = 14;
/** Characters of chat rows after which a call stops too: up to 3 bytes each, and one more page of ten 2 MB rows, stay under the 32 MiB limit. */
const MAX_CHAT_CHARS = 3_000_000;

/** `<source>|<its own cursor>`: a call goes on in the source the last one stopped in. */
const parseCursor = (cursor: string | null | undefined): { index: number; inner: string | null } => {
    if (cursor === undefined || cursor === null) {
        return { index: 0, inner: null };
    }

    const split = cursor.indexOf("|");
    const index = Number(split === -1 ? NaN : cursor.slice(0, split));

    if (!Number.isSafeInteger(index) || index < 0 || index >= ORDER.length) {
        throw new LunoraError("BAD_REQUEST", "Unknown position in the list");
    }

    return { index, inner: cursor.slice(split + 1) || null };
};

/**
 * The caller's shares, a page at a time. A page can be short, even empty, while `continueCursor` is set: rows that no longer share
 * anything are dropped after the read. The client follows the cursor to its end, so the list is whole.
 */
export const listSharedItems = authQuery
    .use(rateLimit("library/read"))
    .input({ cursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())) })
    .output(
        v.object({
            continueCursor: v.union(v.string(), v.null()),
            organizations: v.array(v.object({ id: v.string(), name: v.string() })),
            page: v.array(v.from(vSharedItem)),
        }),
    )
    .query(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const page: SharedItem[] = [];
        const meter: ReadMeter = { chars: 0 };
        let { index, inner } = parseCursor(args.cursor);
        let isDone = false;

        for (let reads = 0; !isDone && page.length < ENOUGH && meter.chars < MAX_CHAT_CHARS && reads < MAX_READS; reads += 1) {
            const source = SOURCES[ORDER[index]!];
            const { items, next } = await source.read(ctx, userId, inner, meter);

            page.push(...items);
            inner = next;

            if (next === null) {
                index += 1;
                isDone = index === ORDER.length;
            }

            if (source.isHeavy && (items.length > 0 || next !== null)) {
                break;
            }
        }

        // Named only to a member: what an organization the caller left is called by now is not theirs to know. The share is listed all the same.
        const sharedWith = page.flatMap((item) => item.organizationId ?? []);
        const memberships = sharedWith.length === 0 ? [] : await getMembersByUserId(ctx, userId);
        const named = [...new Set(memberships.map((member) => member.organizationId).filter((id) => sharedWith.includes(id)))];
        const { page: organizations } =
            named.length === 0 ? { page: [] } : await ctx.db.organization.findMany({ limit: named.length, where: { _id: { in: named as never[] } } });

        return {
            continueCursor: isDone ? null : `${String(index)}|${inner ?? ""}`,
            organizations: organizations.map((organization) => {
                return { id: organization._id as string, name: organization.name };
            }),
            page,
        };
    });
