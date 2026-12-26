/**
 * The list of what a person shares: that it holds every way of sharing, only the caller's own and only what still shares something, that
 * no secret leaves with it, that paging loses nothing, and that each row can be ended by the mutation of its kind.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { revokeGuestLink } from "../chat/guest-links";
import { removeThreadAccess, revokeThreadInvite, setThreadOrgShare, toggleThreadVisibility } from "../chat/sharing";
import { revokeSnapshot } from "../chat/snapshots";
import { updateCollection } from "../knowledge/collections";
import { removePageGrant, revokePageInvite, setPagePublic } from "../pages/sharing";
import { compareStrings } from "../lib/collections";
import schema from "../schema";
import { updateSkill } from "../skills/functions";
import { unpublishWorkflow } from "../workflow/gallery";
import { listSharedItems } from "./functions";
import type { SharedItem, SharedItemKind } from "./sources";
import { SOURCES } from "./sources";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null,
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => undefined };
});

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

const NOW = 1_900_000_000_000;
const HOUR = 60 * 60_000;
const ALICE = "user-alice";
const EVE = "user-eve";
const SECRET = "secret-token";

let harness: ReturnType<typeof lunoraTest>;
let bob: string;
let organization: string;

const run = async <T>(body: (ctx: any) => Promise<T>): Promise<T> => await harness.run(body as never);
const as = (userId: string) => harness.withIdentity({ userId } as never);
const insert = async (table: string, fields: Record<string, unknown>): Promise<string> => await run(async (ctx) => await ctx.db.insert(table, fields));

interface Page {
    continueCursor: string | null;
    organizations: { id: string; name: string }[];
    page: SharedItem[];
}

const readPage = async (userId: string, cursor?: string | null): Promise<Page> => await as(userId).query(listSharedItems as never, { cursor } as never);

/** The whole list, as the client reads it. */
const list = async (userId: string): Promise<SharedItem[]> => {
    const items: SharedItem[] = [];
    let cursor: string | null | undefined;

    do {
        const result: Page = await readPage(userId, cursor);

        items.push(...result.page);
        cursor = result.continueCursor;
    } while (cursor !== null);

    return items;
};

const sorted = (values: string[]): string[] => values.toSorted(compareStrings);

const chat = async (fields: Record<string, unknown> = {}): Promise<string> =>
    await insert("threads", { status: "active", title: "Plans", userId: ALICE, ...fields });

const page = async (fields: Record<string, unknown> = {}): Promise<string> =>
    await insert("pages", {
        content: "The whole text",
        contentRevision: 1,
        createdAt: NOW,
        order: 0,
        revision: 1,
        title: "Notes",
        updatedAt: NOW,
        userId: ALICE,
        ...fields,
    });

const grant = async (threadId: string, fields: Record<string, unknown> = {}): Promise<string> =>
    await insert("threadAccess", { grantedAt: NOW - HOUR, grantedBy: ALICE, ownerId: ALICE, permission: "write", threadId, userId: bob, ...fields });

const invite = async (threadId: string, fields: Record<string, unknown> = {}): Promise<string> =>
    await insert("threadInvites", {
        expiresAt: NOW + HOUR,
        invitedBy: ALICE,
        invitedEmail: "carol@example.com",
        inviteToken: SECRET,
        ownerId: ALICE,
        permission: "read",
        status: "pending",
        threadId,
        ...fields,
    });

const snapshot = async (threadId: string, fields: Record<string, unknown> = {}): Promise<string> =>
    await insert("chatSnapshots", {
        audience: "anyone",
        bodyId: await insert("chatSnapshotBodies", { createdBy: ALICE, expiresAt: NOW + HOUR, messages: [], ownerId: ALICE }),
        createdAt: NOW - HOUR,
        createdBy: ALICE,
        expiresAt: NOW + HOUR,
        includesToolDetails: false,
        messageCount: 1,
        ownerId: ALICE,
        threadId,
        title: "Plans",
        tokenHash: SECRET,
        ...fields,
    });

/** Alice shares one thing in every way there is. */
const shareEverything = async (): Promise<void> => {
    await chat({ isPublic: true, publicAccessToken: SECRET });
    await chat({ orgSharedWith: organization, orgShareId: `${String(NOW - HOUR)}.${SECRET}` });
    const shared = await chat();

    await grant(shared);
    await invite(shared);
    await snapshot(shared);
    await insert("threadGuestLinks", { createdAt: NOW - HOUR, expiresAt: NOW + HOUR, linkHash: SECRET, threadId: await chat(), userId: ALICE });

    const note = await page({ isPublic: true, publicAccessToken: SECRET });

    await insert("pageAccess", { grantedAt: NOW, grantedBy: ALICE, ownerId: ALICE, pageId: note, permission: "comment", title: "Notes", userId: bob });
    await insert("pageInvites", {
        createdAt: NOW,
        expiresAt: NOW + HOUR,
        ownerId: ALICE,
        pageId: note,
        permission: "read",
        status: "pending",
        tokenHash: SECRET,
        userId: ALICE,
    });
    await insert("knowledgeCollections", { createdAt: NOW, name: "Handbook", organizationId: organization, updatedAt: NOW, userId: ALICE });
    await insert("skills", {
        description: "d",
        instructions: "Private words",
        name: "Reviewer",
        organizationId: organization,
        slug: "reviewer",
        source: { type: "editor" },
        userId: ALICE,
        visibility: "organization",
    });
    await insert("projects", {
        createdAt: NOW,
        galleryPublishedAt: NOW,
        isPublic: true,
        projectType: "workflow",
        publicAccessToken: SECRET,
        title: "Pipeline",
        updatedAt: NOW,
        userId: ALICE,
        workflowContent: { edges: [], nodes: [] },
    });
};

/** The mutation that ends a row of each kind, called as the web calls it. */
const REVOKES: Readonly<Record<SharedItemKind, (item: SharedItem) => [mutation: unknown, args: Record<string, unknown>]>> = {
    chat_guest_link: ({ itemId, shareId }) => [revokeGuestLink, { linkId: shareId, threadId: itemId }],
    chat_invite: ({ shareId }) => [revokeThreadInvite, { inviteId: shareId }],
    chat_organization: ({ itemId }) => [setThreadOrgShare, { share: false, threadId: itemId }],
    chat_person: ({ itemId, shareId }) => [removeThreadAccess, { targetUserId: shareId, threadId: itemId }],
    chat_public: ({ itemId }) => [toggleThreadVisibility, { isPublic: false, threadId: itemId }],
    chat_snapshot: ({ shareId }) => [revokeSnapshot, { snapshotId: shareId }],
    knowledge_collection: ({ itemId }) => [updateCollection, { collectionId: itemId, shareWithOrganization: false }],
    page_invite: ({ shareId }) => [revokePageInvite, { inviteId: shareId }],
    page_person: ({ itemId, shareId }) => [removePageGrant, { pageId: itemId, targetUserId: shareId }],
    page_public: ({ itemId }) => [setPagePublic, { isPublic: false, pageId: itemId }],
    skill: ({ itemId }) => [updateSkill, { skillId: itemId, visibility: "private" }],
    workflow_public: ({ itemId }) => [unpublishWorkflow, { projectId: itemId }],
};

beforeAll(async () => {
    registerModule(registry, "chat_sharing", await import("../chat/sharing"));
    registerModule(registry, "agent_sharing", await import("../agent/sharing"));
    registerModule(registry, "agent_threads", await import("../agent/threads"));
    registerModule(registry, "agent_projects", await import("../agent/projects"));
    registerModule(registry, "agent_followup_suggestions", await import("../agent/followup-suggestions"));
    registerModule(registry, "chat_follows_functions", await import("../chat/follows/functions"));
});

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    harness = lunoraTest(schema as never);
    bob = await insert("user", { createdAt: NOW, email: "bob@example.com", emailVerified: true, name: "Bob", updatedAt: NOW });
    organization = await insert("organization", { createdAt: NOW, name: "Acme", slug: "acme" });
});

afterEach(() => {
    vi.useRealTimers();
    harness.close();
});

describe("what a person shares", () => {
    it("holds every way of sharing once, with who and until when, and no token, hash or content", async () => {
        await shareEverything();

        const items = await list(ALICE);

        expect(sorted(items.map((item) => item.kind))).toStrictEqual(sorted(Object.keys(SOURCES)));

        const byKind = Object.fromEntries(items.map((item) => [item.kind, item]));

        expect(byKind.chat_person).toMatchObject({ permission: "write", person: { email: "bob@example.com", id: bob, name: "Bob" }, title: "Plans" });
        expect(byKind.chat_invite).toMatchObject({ expiresAt: NOW + HOUR, invitedEmail: "carol@example.com", permission: "read" });
        expect(byKind.chat_organization).toMatchObject({ organizationId: organization, sharedAt: NOW - HOUR });
        expect(byKind.skill).toMatchObject({ audience: "organization", organizationId: organization, title: "Reviewer" });
        expect(byKind.page_person).toMatchObject({ permission: "comment", person: { name: "Bob" }, title: "Notes" });

        const sent = JSON.stringify(items);

        expect(sent).not.toContain(SECRET);
        expect(sent).not.toContain("Private words");
        expect(sent).not.toContain("The whole text");
    });

    it("holds nothing another person shares, also with the caller, but a snapshot link the caller made on their chat", async () => {
        await shareEverything();

        expect(await list(EVE)).toStrictEqual([]);
        // Bob has access to Alice's chat and page: what she shares is hers to see.
        expect(await list(bob)).toStrictEqual([]);

        const link = await snapshot(await chat({ userId: ALICE }), { createdBy: bob });

        expect(await list(bob)).toMatchObject([{ itemOfAnother: true, kind: "chat_snapshot", shareId: link }]);
    });

    it("leaves out what shares nothing any more: used, revoked, expired, being removed, private, in the trash", async () => {
        const open = await chat();

        await invite(open, { expiresAt: NOW - 1 });
        await invite(open, { inviteToken: "b", status: "revoked" });
        await invite(open, { inviteToken: "c", status: "accepted" });
        await grant(open, { expiresAt: NOW - 1 });
        await grant(open, { revision: -3 });
        await snapshot(open, { expiresAt: NOW - 1 });
        await insert("threadGuestLinks", { createdAt: 1, expiresAt: NOW - 1, linkHash: "x", threadId: open, userId: ALICE });
        await chat({ isPublic: false });
        await chat({ deleted: true, isPublic: true });
        await chat({ isPublic: true, isTemporary: true });
        await grant(await chat({ deletingAt: NOW }));
        await page({ isPublic: false });
        await insert("skills", { description: "d", instructions: "i", name: "n", slug: "s", source: { type: "editor" }, userId: ALICE, visibility: "private" });

        expect(await list(ALICE)).toStrictEqual([]);
    });

    it("loses and repeats nothing over its pages", async () => {
        const ids: string[] = [];

        for (let index = 0; index < 60; index += 1) {
            ids.push(await chat({ isPublic: true, publicAccessToken: `t${String(index)}` }));
        }

        const notes: string[] = [];

        for (let index = 0; index < 23; index += 1) {
            notes.push(await page({ isPublic: true, publicAccessToken: `p${String(index)}` }));
        }

        const items = await list(ALICE);

        expect(sorted(items.map((item) => item.itemId))).toStrictEqual(sorted([...ids, ...notes]));
    });

    it("lists the people and invites of a temporary chat, which keep their access, without its title", async () => {
        const threadId = await chat({ isTemporary: true });

        await grant(threadId);
        await invite(threadId);

        const items = await list(ALICE);

        expect(sorted(items.map((item) => item.kind))).toStrictEqual(["chat_invite", "chat_person"]);
        expect(JSON.stringify(items)).not.toContain("Plans");
    });

    it("lists the people and invites of a chat in the trash until they are removed: they can still read it", async () => {
        const threadId = await chat({ deleted: true });

        await grant(threadId);
        await invite(threadId);

        const items = await list(ALICE);

        expect(sorted(items.map((item) => item.kind))).toStrictEqual(["chat_invite", "chat_person"]);
    });

    it("reads no further in a call that has read much text, and leaves nothing out", async () => {
        const long = await chat({ customSystemPrompt: "x".repeat(1_900_000), isPublic: true });
        const longer = await chat({ customSystemPrompt: "x".repeat(1_900_000), isPublic: true });

        await grant(await chat());

        const first = await readPage(ALICE);
        const items = await list(ALICE);

        expect(sorted(first.page.map((item) => item.itemId))).toStrictEqual(sorted([long, longer]));
        expect(items.map((item) => item.kind)).toStrictEqual(["chat_public", "chat_public", "chat_person"]);
    });

    it("leaves out a snapshot link that a lock or the trash ended, before the job has removed it", async () => {
        await snapshot(await chat({ lockedAt: NOW - 1, snapshotsEndedAt: NOW }));
        await snapshot(await chat({ deleted: true }), { tokenHash: "b" });
        // Unlocked since: the chat is shareable again, its old links are not.
        await snapshot(await chat({ snapshotsEndedAt: NOW }), { tokenHash: "c" });

        const live = await snapshot(await chat({ snapshotsEndedAt: NOW - 2 * HOUR }), { tokenHash: "d" });
        const items = await list(ALICE);

        expect(items.map((item) => item.shareId)).toStrictEqual([live]);
    });

    it("names an organization to its member only, and lists the share all the same", async () => {
        await chat({ orgSharedWith: organization, orgShareId: `${String(NOW)}.x` });

        await expect(readPage(ALICE)).resolves.toMatchObject({ organizations: [], page: [{ organizationId: organization }] });

        await insert("member", { createdAt: NOW, organizationId: organization, role: "member", userId: ALICE });

        await expect(readPage(ALICE)).resolves.toMatchObject({ organizations: [{ id: organization, name: "Acme" }] });
    });

    it("reads on past many chats that share nothing any more, a bounded number at a time", async () => {
        await run(async (ctx) => {
            for (let index = 0; index < 400; index += 1) {
                await ctx.db.insert("threads", { deleted: true, isPublic: true, status: "active", title: "Old", userId: ALICE });
            }
        });

        const last = await chat({ isPublic: true });
        const first = await readPage(ALICE);
        const items = await list(ALICE);

        // One clock for every row, so where the live chat falls is chance: that the first call stops before the end is not.
        expect(first.continueCursor).toStrictEqual(expect.any(String));
        expect(items.map((item) => item.itemId)).toStrictEqual([last]);
    });

    it.each(["", "x", "99|", "-1|", "1.5|"])("refuses the made-up position %j", async (cursor) => {
        await expect(readPage(ALICE, cursor)).rejects.toThrow("Unknown position");
    });
});

const REFUSED = /^(?:FORBIDDEN|NOT_FOUND)$/u;

describe("ending a share from the list", () => {
    it.each(Object.keys(SOURCES) as SharedItemKind[])("takes a row of %s off by its own mutation, for its owner alone", async (kind) => {
        await shareEverything();

        const before = await list(ALICE);
        const item = before.find((row) => row.kind === kind)!;
        const [mutation, args] = REVOKES[kind](item);

        await expect(as(EVE).mutation(mutation as never, args as never)).rejects.toMatchObject({ code: expect.stringMatching(REFUSED) });
        expect(await list(ALICE)).toHaveLength(before.length);

        await as(ALICE).mutation(mutation as never, args as never);

        const after = await list(ALICE);

        expect(after.map((row) => row.kind)).not.toContain(kind);
        expect(after).toHaveLength(before.length - 1);
    });
});
