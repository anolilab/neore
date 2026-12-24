/**
 * What the snapshot suites (`lunora/chat/snapshots*.test.ts`) share: the cast of users, the pinned clock and the helpers that seed a chat,
 * make and read a link. A suite keeps its own `vi.mock` calls (they are hoisted per file) and hands the helpers its harness, its chat and
 * the snapshots module once its mocks are in place.
 */
import type { lunoraTest } from "@lunora/testing";

export const OWNER = "user-owner";
export const ADMIN = "user-admin";
export const WRITER = "user-writer";
export const STRANGER = "user-stranger";
export const MEMBER = "user-member";
export const ORG = "org-1";
export const IMPERSONATING = /while impersonating/u;
// Assembled at run time: a key-shaped literal in the source would trip the secret scanner.
export const LEAKED_KEY = ["sk", "proj", "ab12".repeat(9)].join("-");

/** The pinned clock every test runs at, so expiry is decided by the values here and never by how long a test takes. */
export const NOW = Date.UTC(2026, 0, 15, 12);

const DAY = 24 * 60 * 60 * 1000;

export const asText = (text: string) => {
    return { text, type: "text" };
};

export const createSnapshotKit = ({
    harness: getHarness,
    snapshots,
    threadId: getThreadId,
}: {
    harness: () => ReturnType<typeof lunoraTest>;
    snapshots: typeof import("../lunora/chat/snapshots");
    threadId: () => string;
}) => {
    const as = (userId: string) => getHarness().withIdentity({ userId } as never);
    const rows = async (table: string) =>
        await getHarness().run(async (ctx: any) => await ctx.db[table].findMany({}).then((found: { page: any[] }) => found.page));

    const addMessage = async (order: number, role: "assistant" | "tool" | "user", parts: unknown[], extra: Record<string, unknown> = {}) =>
        await getHarness().run(async (ctx: any) => {
            const text = parts.flatMap((part: any) => (part.type === "text" ? [part.text] : [])).join("");

            return await ctx.db.insert("messages", {
                message: { content: parts, role },
                order,
                status: "success",
                stepOrder: 0,
                text,
                threadId: getThreadId(),
                tool: false,
                userId: role === "user" ? OWNER : undefined,
                ...extra,
            });
        });

    /**
     * A chat with a question and a reply, in the form the rows are stored in: the reply carries a secret, two sources (one with a token
     * in its address), a file, reasoning and a tool call whose input and output hold credentials.
     */
    const seedChat = async () => {
        await addMessage(0, "user", [
            asText("what is the key?"),
            { data: "storage:uploads/u/private.pdf", filename: "private.pdf", mediaType: "application/pdf", type: "file" },
        ]);
        await addMessage(1, "assistant", [
            asText(`It is ${LEAKED_KEY}, as in api_key=${LEAKED_KEY}`),
            { id: "s1", sourceType: "url", title: "Docs", type: "source", url: "https://example.com/docs" },
            { id: "s2", sourceType: "url", title: "Leaky", type: "source", url: `https://example.com/?token=${LEAKED_KEY}` },
            { data: "https://signed.example/img.png?sig=abc", mediaType: "image/png", type: "file" },
            { text: "hidden", type: "reasoning" },
            { input: { authorization: "Bearer abc", query: "key" }, toolCallId: "t1", toolName: "webSearch", type: "tool-call" },
        ]);
        await addMessage(
            1,
            "tool",
            [{ output: { type: "json", value: { found: `value ${LEAKED_KEY}` } }, toolCallId: "t1", toolName: "webSearch", type: "tool-result" }],
            { stepOrder: 1, tool: true },
        );
    };

    const draftOf = async (userId = OWNER, includeToolDetails = false) =>
        (await as(userId).query(snapshots.previewSnapshot as never, { includeToolDetails, threadId: getThreadId() } as never)) as {
            canUseOrganization: boolean;
            digest: string;
            messages: { parts: { text?: string; type: string }[] }[];
            organizationId?: string;
        };

    const create = async (overrides: Record<string, unknown> = {}, userId = OWNER) => {
        const draft = await draftOf(userId, (overrides.includeToolDetails as boolean | undefined) ?? false);

        return (await as(userId).mutation(
            snapshots.createSnapshot as never,
            { audience: "anyone", days: 7, digest: draft.digest, includeToolDetails: false, threadId: getThreadId(), ...overrides } as never,
        )) as { expiresAt: number; id: string; token: string };
    };

    const read = async (token: string, viewer?: string) =>
        (await (viewer ? as(viewer) : getHarness()).action(async (ctx: any) => await ctx.runAction(snapshots.getSnapshot, { token }))) as null | {
            audience: string;
            messages: { parts: { text?: string; type: string }[]; role: string }[];
            title?: string;
        };

    const addMember = async (userId: string) =>
        await getHarness().run(async (ctx: any) => await ctx.db.insert("member", { createdAt: 0, organizationId: ORG, role: "member", userId }));

    /** A link in the store as a create leaves it. With a `slot` it holds that place of its maker's cap (`chatSnapshotSlots`), as every link made now does; `slotOwner` names whose place it is when that is not the maker (a link a guest merge moved). */
    const insertLink = async (
        fields: { createdAt: number; createdBy: string; expiresAt?: number; ownerId: string; slot?: number; slotOwner?: string; tokenHash: string },
        onThread = getThreadId(),
    ) =>
        await getHarness().run(async (ctx: any) => {
            const { slot, slotOwner, ...link } = fields;
            const bodyId = await ctx.db.insert("chatSnapshotBodies", {
                createdBy: "body-maker",
                expiresAt: NOW + 30 * DAY,
                messages: [],
                ownerId: "body-owner",
            });
            const slotId =
                slot === undefined
                    ? undefined
                    : await ctx.db.insert("chatSnapshotSlots", {
                          claimedAt: link.createdAt,
                          createdBy: slotOwner ?? link.createdBy,
                          expiresAt: link.expiresAt ?? NOW + 30 * DAY,
                          slot,
                      });

            return await ctx.db.insert("chatSnapshots", {
                audience: "anyone",
                bodyId,
                expiresAt: NOW + 30 * DAY,
                includesToolDetails: false,
                messageCount: 0,
                threadId: onThread,
                ...(slotId !== undefined && { slotId }),
                ...link,
            });
        });

    return { addMember, addMessage, as, create, draftOf, insertLink, read, rows, seedChat };
};
