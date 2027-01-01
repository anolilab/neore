/* eslint-disable unicorn/no-await-expression-member -- reads a field off an answer or a row just awaited, in assertions */
/**
 * Unsent text on a person's other devices: that nothing typed is lost or brought back, whoever comes first, and that nobody but the person's
 * own apps reads it.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { signedIn, signedInNotOwn } from "../../test/signed-in";

const keyBytes = new Uint8Array(32);

crypto.getRandomValues(keyBytes);
vi.stubEnv("ENCRYPTION_KEY", btoa(String.fromCodePoint(...keyBytes)));

const registry = vi.hoisted(() => new Map<string, unknown>());
const world = vi.hoisted(() => {
    return { isOn: true, organization: null as string | null, queued: [] as { args: Record<string, unknown>; shardKey?: string }[], role: "member" };
});

vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../env", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../env")>()),
        get DRAFT_SYNC() {
            return world.isOn;
        },
    };
});

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) => {
            const { userId } = context.auth;

            return userId
                ? { activeOrganization: world.organization === null ? null : { id: world.organization, role: world.role }, id: userId, isAdmin: false, userId }
                : null;
        },
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
        getSessionUserWithAnonymous: sessionFrom,
    };
});
vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => undefined };
});
vi.mock("../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});
vi.mock("../lib/job-queue", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/job-queue")>()),
        enqueueJob: async (_reference: unknown, args: Record<string, unknown>, options?: { shardKey?: string }) => {
            world.queued.push({ args, shardKey: options?.shardKey });
        },
    };
});

const { default: schema } = await import("../schema");
const { updateThread } = await import("../agent/threads");
const { updateUserSettings } = await import("../auth/functions");
const { setOrganizationPolicy } = await import("../auth/organization-policy");
const { acknowledgeDraftsRemoved, endDraft, getDrafts, getDraftText, saveDraft } = await import("./functions");
const gdpr = await import("./gdpr");
const policy = await import("./policy");
const { MAX_NEW_CHAT_DRAFTS, NEW_CHAT_SLOT } = await import("./rules");
const { deleteDraftsOfThread, endSentDraft } = await import("./store");

const OWNER = "owner-user";
const OTHER = "other-user";
const ORG = "org-1";
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 30, 12);
const LAPTOP = { id: "laptop-device", kind: "computer" as const };
const PHONE = { id: "phone-device", kind: "phone" as const };

type Row = Record<string, any>;

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;
let saves = 0;

const run = async <T>(work: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(work)) as T;
const as = (userId = OWNER) => signedIn(harness, userId);

/** One save of a device, under an id of its own. */
const save = async (fields: Row, userId = OWNER): Promise<Row> => {
    saves += 1;

    return (await as(userId).mutation(
        saveDraft as never,
        { device: LAPTOP, draftId: "draft-one", saveId: `save-${String(saves).padStart(4, "0")}`, slot: threadId, ...fields } as never,
    )) as Row;
};
const read = async (fields: Row = {}, userId = OWNER): Promise<Row> =>
    (await as(userId).query(getDrafts as never, { deviceId: PHONE.id, slot: threadId, ...fields } as never)) as Row;
const end = async (fields: Row): Promise<Row> =>
    (await as().mutation(endDraft as never, { as: "emptied", draftId: "draft-one", slot: threadId, ...fields } as never)) as Row;
const send = async (sent: { id: string; revision?: number; unanswered?: string }, slot = threadId): Promise<void> => {
    await run(async (ctx) => await endSentDraft(ctx, OWNER, slot, sent));
};
const rows = async (): Promise<Row[]> => await run(async (ctx) => (await ctx.db.composerDrafts.findMany({ limit: 1000 })).page as Row[]);
const settings = async (userId = OWNER): Promise<Row | null> => await run(async (ctx) => await ctx.db.userSettings.findFirst({ where: { userId } }));
const newThread = async (fields: Row = {}): Promise<string> =>
    await run(async (ctx) => (await ctx.db.insert("threads", { model: "m", status: "active", title: "T", userId: OWNER, ...fields })) as string);
const setPolicy = async (document: string): Promise<void> => {
    await run(async (ctx) => {
        await ctx.db.insert("organizationPolicies", { document, organizationId: ORG, revision: 1, schemaVersion: 1, updatedAt: 1 });
    });
};
const join = async (userId = OWNER): Promise<void> => {
    await run(async (ctx) => {
        await ctx.db.insert("member", { createdAt: 1, organizationId: ORG, role: "member", userId });
    });
};

const OFF_POLICY = JSON.stringify({ schemaVersion: 1, unsentText: "off" });

beforeAll(() => {
    registerModule(registry, "drafts_gdpr", gdpr);
    registerModule(registry, "drafts_policy", policy);
});

beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    world.isOn = true;
    world.organization = null;
    world.role = "member";
    world.queued.length = 0;
    harness = lunoraTest(schema as never);
    threadId = await newThread();
    await run(async (ctx) => {
        await ctx.db.insert("userSettings", { draftSyncEnabled: true, userId: OWNER });
    });
});

afterEach(() => {
    vi.useRealTimers();
    harness.close();
});

describe("a draft of a chat", () => {
    it("is there on the other device, is stored unreadable, and says which kind of device wrote it", async () => {
        const saved = await save({ draftFrom: "suggestion", left: { files: 2 }, text: "half a thought" });

        expect(saved.status).toBe("saved");
        expect((await read()).drafts).toStrictEqual([
            {
                device: { kind: "computer" },
                draftFrom: "suggestion",
                draftId: "draft-one",
                left: { files: 2 },
                revision: saved.revision,
                text: "half a thought",
                updatedAt: NOW,
            },
        ]);
        expect(JSON.stringify(await rows())).not.toContain("half a thought");
    });

    it("keeps both texts when two devices changed it: the later save writes nothing", async () => {
        const first = await save({ text: "one" });

        await expect(save({ device: PHONE, revision: first.revision, text: "one, from the phone" })).resolves.toMatchObject({ status: "saved" });
        await expect(save({ revision: first.revision, text: "one, from the laptop" })).resolves.toStrictEqual({ status: "conflict" });
        expect((await read()).drafts).toMatchObject([{ text: "one, from the phone" }]);
    });

    it("is no conflict with the device's own save whose answer was lost, nor with the same words", async () => {
        const first = await save({ saveId: "lost-answer", text: "one" });

        await expect(save({ text: "one two", unanswered: "lost-answer" })).resolves.toStrictEqual({ revision: first.revision + 1, status: "saved" });
        // The other device typed on to the very same text.
        await expect(save({ device: PHONE, revision: first.revision, text: "one two" })).resolves.toStrictEqual({
            revision: first.revision + 1,
            status: "saved",
        });
    });

    it("gives way to another draft of the same chat only when the person chose, and as they saw it", async () => {
        const theirs = await save({ draftId: "from-laptop", text: "laptop" });
        const mine = { device: PHONE, draftId: "from-phone", text: "phone" };

        await expect(save(mine)).resolves.toStrictEqual({ status: "conflict" });
        await expect(save({ ...mine, replaces: { draftId: "from-laptop", revision: theirs.revision - 1 } })).resolves.toStrictEqual({ status: "conflict" });
        await expect(save({ ...mine, replaces: { draftId: "from-laptop", revision: theirs.revision } })).resolves.toMatchObject({ status: "saved" });
        await expect(read({ known: ["from-laptop"] })).resolves.toMatchObject({
            drafts: [{ draftId: "from-phone", text: "phone" }],
            ended: [{ as: "replaced", draftId: "from-laptop" }],
        });
    });

    it.each([
        ["with a text", { text: "one" }],
        ["held back for a secret", { held: true }],
    ])("answers the same save twice alike when it came %s, and leaves the revision other devices stand on", async (_name, fields) => {
        const first = await save({ saveId: "sent-twice", ...fields });

        await expect(save({ saveId: "sent-twice", ...fields })).resolves.toStrictEqual(first);
        expect(await rows()).toMatchObject([{ revision: first.revision }]);
    });

    it("past its day is no conflict, and takes no room, before the sweep has come", async () => {
        const first = await save({ text: "one" });

        for (let index = 0; index < MAX_NEW_CHAT_DRAFTS; index += 1) {
            await save({ draftId: `old-draft-${String(index)}`, slot: NEW_CHAT_SLOT, text: "old" });
        }

        vi.setSystemTime(NOW + 30 * DAY_MS);

        await expect(save({ device: PHONE, text: "one, a month later" })).resolves.toMatchObject({ status: "saved" });
        expect((await read()).drafts).toMatchObject([{ text: "one, a month later" }]);
        expect((await read()).drafts[0].revision).toBeGreaterThan(first.revision);

        for (const draftId of ["new-draft-0", "new-draft-1", "new-draft-2"]) {
            await save({ draftId, slot: NEW_CHAT_SLOT, text: "new" });
        }

        expect((await read({ slot: NEW_CHAT_SLOT })).drafts).toHaveLength(3);
    });

    it("whose row is gone is saved again, past every revision a device remembers", async () => {
        const first = await save({ text: "one" });

        await run(async (ctx) => await deleteDraftsOfThread(ctx, threadId));
        // Missing is not over: the device is told nothing and keeps its copy.
        await expect(read({ known: ["draft-one"] })).resolves.toMatchObject({ drafts: [], ended: [] });
        vi.setSystemTime(NOW + 1000);

        const again = await save({ revision: first.revision, text: "one again" });

        expect(again.status).toBe("saved");
        expect(again.revision).toBeGreaterThan(first.revision);
    });
});

describe("a draft that is over", () => {
    it("is gone everywhere once its message is saved, and a save that comes after it does not bring it back", async () => {
        const saved = await save({ text: "sent soon" });

        await send({ id: "draft-one", revision: saved.revision });

        await expect(save({ revision: saved.revision, text: "sent soon, late" })).resolves.toStrictEqual({ status: "ended" });
        await expect(read({ known: ["draft-one"] })).resolves.toMatchObject({ drafts: [], ended: [{ as: "sent", draftId: "draft-one" }] });
        expect((await rows())[0]).not.toHaveProperty("text");
    });

    it.each([
        ["sent", async () => await send({ id: "draft-one" }, NEW_CHAT_SLOT)],
        ["emptied", async () => await end({ slot: NEW_CHAT_SLOT })],
    ])("is over before its first save arrives when it was %s", async (_name, finish) => {
        await finish();

        await expect(save({ slot: NEW_CHAT_SLOT, text: "the first save, late" })).resolves.toStrictEqual({ status: "ended" });
        expect((await read({ slot: NEW_CHAT_SLOT })).drafts).toStrictEqual([]);
    });

    it("ends with a send that knows only its unanswered save", async () => {
        await save({ saveId: "in-flight", text: "typed and sent at once" });
        await send({ id: "draft-one", unanswered: "in-flight" });

        expect((await read()).drafts).toStrictEqual([]);
    });

    it.each([
        ["sent", async () => await send({ id: "draft-one" })],
        ["emptied", async () => await end({})],
    ])("is over when it was %s past its day, whoever wrote it last: a late save does not bring it back", async (_name, finish) => {
        await save({ device: PHONE, text: "long ago" });
        vi.setSystemTime(NOW + 30 * DAY_MS);
        await finish();

        await expect(save({ text: "long ago, late" })).resolves.toStrictEqual({ status: "ended" });
    });

    it.each([
        ["past its day", async () => vi.setSystemTime(NOW + 30 * DAY_MS)],
        ["gone", async () => await run(async (ctx) => await deleteDraftsOfThread(ctx, threadId))],
    ])("is over only up to what was sent when its row is %s: a device with a later revision keeps its copy", async (_name, lose) => {
        const sentFrom = await save({ text: "short" });
        const later = await save({ device: PHONE, revision: sentFrom.revision, text: "short, and a lot more" });

        await lose();
        await send({ id: "draft-one", revision: sentFrom.revision });

        const [ended] = (await read({ known: ["draft-one"] })).ended;

        expect(ended).toStrictEqual({ as: "sent", draftId: "draft-one", revision: sentFrom.revision });
        expect(later.revision).toBeGreaterThan(ended.revision);
    });

    it("is over in every revision when the newest was sent", async () => {
        const saved = await save({ text: "sent" });

        await send({ id: "draft-one", revision: saved.revision });

        expect((await read({ known: ["draft-one"] })).ended[0].revision).toBeGreaterThanOrEqual(saved.revision);
    });

    it("stays when another device wrote on after what was sent", async () => {
        const sentFrom = await save({ text: "short" });

        await save({ device: PHONE, revision: sentFrom.revision, text: "short, and a lot more" });
        await send({ id: "draft-one", revision: sentFrom.revision });
        await expect(end({ revision: sentFrom.revision })).resolves.toStrictEqual({ status: "conflict" });

        expect((await read()).drafts).toMatchObject([{ text: "short, and a lot more" }]);
    });

    it("leaves nothing behind for a person who has it off", async () => {
        await run(async (ctx) => await endSentDraft(ctx, OTHER, NEW_CHAT_SLOT, { id: "draft-one" }));
        world.isOn = false;
        await send({ id: "draft-two" });

        expect(await rows()).toStrictEqual([]);
    });
});

describe("the box for a new chat", () => {
    it("holds a few drafts beside each other, offered by their beginning, newest first", async () => {
        for (let index = 0; index <= MAX_NEW_CHAT_DRAFTS; index += 1) {
            vi.setSystemTime(NOW + index * 1000);
            await expect(
                save({ draftId: `new-draft-${String(index)}`, slot: NEW_CHAT_SLOT, text: `${String(index)} ${"x".repeat(500)}` }),
            ).resolves.toMatchObject({
                status: "saved",
            });
        }

        const { drafts, ended } = await read({ known: ["new-draft-0"], slot: NEW_CHAT_SLOT });

        expect(drafts.map((draft: Row) => draft.draftId)).toStrictEqual(["new-draft-5", "new-draft-4", "new-draft-3", "new-draft-2", "new-draft-1"]);
        expect(drafts[0]).not.toHaveProperty("text");
        expect(drafts[0].excerpt.length).toBeLessThan(200);
        // The oldest made room. It is not over: its device keeps it.
        expect(ended).toStrictEqual([]);
        await expect(as().query(getDraftText as never, { draftId: "new-draft-3" } as never)).resolves.toMatchObject({ text: `3 ${"x".repeat(500)}` });
    });
});

describe("a secret", () => {
    const key = ["sk", "-proj-", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4"].join("");

    it.each([
        ["the detector finds", { text: `use ${key} for it` }],
        ["a client took out", { text: "use [secret-k3f9] for it" }],
        ["a client says is there", { held: true }],
    ])("that %s keeps the whole text on the device, and what was stored of it goes", async (_name, fields) => {
        const first = await save({ text: "use this key for it" });

        await expect(save({ revision: first.revision, ...fields })).resolves.toMatchObject({ status: "saved" });

        const [draft] = (await read()).drafts;

        expect(draft).toMatchObject({ held: true });
        expect(draft).not.toHaveProperty("text");
        expect((await rows())[0]).not.toHaveProperty("text");
    });
});

describe("who may ask", () => {
    it("is only the person's own sign-in: not an admin acting as them, an extension, an ended session, or somebody else", async () => {
        await save({ text: "private" });

        const fields = { device: LAPTOP, draftId: "planted-1", saveId: "planted-save", slot: threadId, text: "planted" };
        const callers = [
            await signedInNotOwn(harness, OWNER, "impersonating"),
            await signedInNotOwn(harness, OWNER, "extension"),
            harness.withIdentity({ sessionId: "gone", userId: OWNER } as never),
        ];

        for (const caller of callers) {
            await expect(caller.query(getDrafts as never, { deviceId: PHONE.id, known: ["draft-one"], slot: threadId } as never)).resolves.toStrictEqual({
                drafts: [],
                ended: [],
                follow: false,
                off: "signIn",
            });
            await expect(caller.query(getDraftText as never, { draftId: "draft-one" } as never)).resolves.toBeNull();
            await expect(caller.mutation(saveDraft as never, fields as never)).resolves.toStrictEqual({ reason: "signIn", status: "off" });
            await expect(caller.mutation(endDraft as never, { as: "emptied", draftId: "draft-one", slot: threadId } as never)).resolves.toStrictEqual({
                status: "off",
            });
        }

        await run(async (ctx) => {
            await ctx.db.insert("userSettings", { draftSyncEnabled: true, userId: OTHER });
            // A collaborator with every right in the chat is still not the person who typed.
            await ctx.db.insert("threadAccess", { grantedAt: 1, grantedBy: OWNER, ownerId: OWNER, permission: "admin", threadId, userId: OTHER });
        });
        await expect(read({ known: ["draft-one"] }, OTHER)).resolves.toMatchObject({ drafts: [], ended: [] });
        await expect(as(OTHER).query(getDraftText as never, { draftId: "draft-one" } as never)).resolves.toBeNull();
        await expect(save({ draftId: "of-another", text: "into their chat" }, OTHER)).resolves.toStrictEqual({ status: "notKept" });
        expect(await rows()).toHaveLength(1);
    });

    it.each([
        ["locked", { lockedAt: 1 }],
        ["temporary", { isTemporary: true }],
        ["in the trash", { deleted: true }],
        ["on a computer", { runner: "host" }],
    ])("keeps the text of a chat that is %s on the device", async (_name, fields) => {
        await expect(save({ slot: await newThread(fields), text: "stays here" })).resolves.toStrictEqual({ status: "notKept" });
        expect(await rows()).toStrictEqual([]);
    });
});

describe("switched off", () => {
    it("is off until the person's own sign-in turns it on, and off deletes what is there and refuses what comes late", async () => {
        const saved = await save({ text: "one" });
        const admin = await signedInNotOwn(harness, OWNER, "impersonating");

        await send({ id: "was-sent" }, NEW_CHAT_SLOT);
        await as().mutation(updateUserSettings as never, { draftSyncEnabled: false } as never);
        await expect(save({ revision: saved.revision, text: "late" })).resolves.toStrictEqual({ reason: "person", status: "off" });
        await expect(admin.mutation(updateUserSettings as never, { draftSyncEnabled: true } as never)).rejects.toMatchObject({ code: "FORBIDDEN" });

        expect(harness.scheduler.list().map(({ args }) => args)).toStrictEqual([{ before: NOW, userId: OWNER }]);
        vi.setSystemTime(NOW + 1000);
        await as().mutation(updateUserSettings as never, { draftSyncEnabled: true } as never);
        await save({ draftId: "since-then", slot: NEW_CHAT_SLOT, text: "typed since" });
        await run(async (ctx) => await ctx.runMutation(gdpr.eraseDraftsBefore, { before: NOW, userId: OWNER }));

        expect((await rows()).filter((row) => row.state === "open").map((row) => row.draftId)).toStrictEqual(["since-then"]);
        // What was sent before stays sent for a device that was away.
        await expect(save({ draftId: "was-sent", slot: NEW_CHAT_SLOT, text: "late" })).resolves.toStrictEqual({ status: "ended" });
    });

    it("tells an admin acting as the person nothing of what their organization removed", async () => {
        await run(async (ctx) => {
            const row = await ctx.db.userSettings.findFirst({ where: { userId: OWNER } });

            await ctx.db.patch("userSettings", row._id, { draftsRemovedByOrganizationAt: 1, draftSyncEnabled: false });
        });

        const admin = await signedInNotOwn(harness, OWNER, "impersonating");
        const asked = { deviceId: PHONE.id, slot: threadId } as never;

        await expect(read()).resolves.toMatchObject({ off: "person", removedByOrganizationAt: 1 });
        await expect(admin.query(getDrafts as never, asked)).resolves.toStrictEqual({ drafts: [], ended: [], follow: false, off: "signIn" });
    });

    it("by default, and for everybody without the deployment's switch", async () => {
        await expect(save({ text: "never asked" }, OTHER)).resolves.toStrictEqual({ reason: "person", status: "off" });
        world.isOn = false;
        await expect(save({ text: "not here" })).resolves.toStrictEqual({ reason: "person", status: "off" });
        expect(await rows()).toStrictEqual([]);
    });
});

describe("an organization", () => {
    beforeEach(async () => {
        await join();
        world.organization = ORG;
        threadId = await newThread({ organizationId: ORG });
    });

    it("that turns it off has its members' drafts deleted, their own kept, and each told once", async () => {
        await save({ text: "work" });
        await send({ id: "work-sent" });
        world.organization = null;
        await save({ draftId: "private-one", slot: NEW_CHAT_SLOT, text: "private" });
        await setPolicy(OFF_POLICY);
        await join(OTHER);

        await run(async (ctx) => await ctx.runMutation(policy.fanOutDraftRemoval, { organizationId: ORG }));
        expect(world.queued.map(({ shardKey }) => shardKey).toSorted((a, b) => String(a).localeCompare(String(b)))).toStrictEqual([OTHER, OWNER]);
        await run(async (ctx) => await ctx.runMutation(policy.removeOrganizationDrafts, { organizationId: ORG, userId: OWNER }));

        expect((await rows()).map((row) => row.draftId)).toStrictEqual(["work-sent", "private-one"]);
        await expect(read()).resolves.toMatchObject({ off: "organization", removedByOrganizationAt: NOW });
        await as().mutation(acknowledgeDraftsRemoved as never, {} as never);
        await expect(read()).resolves.not.toHaveProperty("removedByOrganizationAt");
    });

    it("that turned it off gets no new draft, and one left there goes with the next save", async () => {
        const saved = await save({ text: "work" });

        await setPolicy(OFF_POLICY);

        await expect(save({ revision: saved.revision, text: "more work" })).resolves.toStrictEqual({ reason: "organization", status: "off" });
        expect(await rows()).toStrictEqual([]);
        expect(await settings()).toMatchObject({ draftsRemovedByOrganizationAt: NOW, draftSyncEnabled: true });
    });

    /** The desktop app's or the phone's sign-in, working in the organization: `ctx.user.activeOrganization` is empty for it. */
    const onDesktop = async () => {
        const signIn = await run(
            async (ctx) =>
                (await ctx.db.insert("session", {
                    activeOrganizationId: ORG,
                    clientGrant: "desktop",
                    createdAt: 1,
                    expiresAt: NOW + 90 * DAY_MS,
                    token: "desktop-token",
                    updatedAt: 1,
                    userId: OWNER,
                })) as string,
        );

        return harness.withIdentity({ grantSessionId: signIn, userId: OWNER } as never);
    };
    const newChatDraft = { device: LAPTOP, draftId: "on-desktop", saveId: "desktop-save", slot: NEW_CHAT_SLOT, text: "typed at work" } as never;

    it("is asked for the box of a new chat on the desktop and the phone too", async () => {
        world.organization = null;

        const desktop = await onDesktop();

        await expect(desktop.mutation(saveDraft as never, newChatDraft)).resolves.toMatchObject({ status: "saved" });
        expect(await rows()).toMatchObject([{ organizationId: ORG }]);
        await setPolicy(OFF_POLICY);
        await expect(desktop.mutation(saveDraft as never, newChatDraft)).resolves.toStrictEqual({ reason: "organization", status: "off" });
        expect(await rows()).toStrictEqual([]);
    });

    it.each([
        ["turned it off", OFF_POLICY, 0],
        ["has a policy nobody can read", '{"schemaVersion":1,"nonsense":1}', 1],
    ])("that %s keeps its rule over a draft typed on in another space", async (_name, document, left) => {
        const desktop = await onDesktop();
        const first = (await desktop.mutation(saveDraft as never, newChatDraft)) as Row;
        const typedOn = { draftId: "on-desktop", slot: NEW_CHAT_SLOT };
        const second = await save({ ...typedOn, revision: first.revision, text: "typed at work, and at home" });

        expect(await rows()).toMatchObject([{ organizationId: ORG, revision: second.revision }]);
        await setPolicy(document);

        // The second time the row may be gone, and only the device still knows where the text was begun.
        for (const text of ["one word more", "and one more"]) {
            await expect(save({ ...typedOn, begunIn: ORG, revision: second.revision, text })).resolves.toStrictEqual({
                reason: "organization",
                status: "off",
            });
            expect(await rows()).toHaveLength(left);
        }
    });

    it("has a draft begun in it stay on the device when it is typed on in another organization", async () => {
        const desktop = await onDesktop();
        const typedOn = { ...(newChatDraft as Row), begunIn: "org-2", text: "typed in both" };

        await expect(desktop.mutation(saveDraft as never, typedOn as never)).resolves.toStrictEqual({ status: "notKept" });
        expect(await rows()).toStrictEqual([]);
    });

    it("whose policy nobody can read has what was typed in its space offered in no other", async () => {
        const desktop = await onDesktop();

        await desktop.mutation(saveDraft as never, newChatDraft);
        world.organization = null;
        await expect(read({ slot: NEW_CHAT_SLOT })).resolves.toMatchObject({ drafts: [{ excerpt: "typed at work" }] });
        await setPolicy('{"schemaVersion":1,"nonsense":1}');

        await expect(read({ slot: NEW_CHAT_SLOT })).resolves.toMatchObject({ drafts: [] });
        await expect(as().query(getDraftText as never, { draftId: "on-desktop" } as never)).resolves.toBeNull();
        expect(await rows()).toHaveLength(1);
    });

    it.each([
        ["filed under another organization", { organizationId: "org-2" }],
        ["made temporary", { isTemporary: true }],
    ])("keeps nothing of a chat that is %s, and keeps it over any other change", async (_name, patch) => {
        await save({ text: "work" });
        await run(async (ctx) => await ctx.runMutation(updateThread, { patch: { organizationId: ORG }, threadId } as never));
        expect(await rows()).toHaveLength(1);
        await run(async (ctx) => await ctx.runMutation(updateThread, { patch, threadId } as never));

        expect(await rows()).toStrictEqual([]);
    });

    it("queues the removal with the policy that turns it off, and with no other", async () => {
        world.role = "owner";

        const publish = async (unsentText: string): Promise<unknown> =>
            await as().mutation(setOrganizationPolicy as never, { document: JSON.stringify({ schemaVersion: 1, unsentText }) } as never);
        const jobs = (): number => harness.scheduler.list().length;

        await publish("on");

        const other = jobs();

        await publish("off");

        // The second save queues what the first did, and the removal.
        expect(jobs()).toBe(other * 2 + 1);
    });

    it("cannot turn it on for a member, and a policy nobody can read keeps text here but deletes none", async () => {
        await run(async (ctx) => {
            await ctx.db.insert("userSettings", { userId: OTHER });
        });
        await join(OTHER);
        await save({ text: "work" });
        await setPolicy('{"schemaVersion":1,"unsentText":"on","nonsense":1}');

        await expect(save({ draftId: "unread-policy", text: "more" })).resolves.toStrictEqual({ reason: "organization", status: "off" });
        await run(async (ctx) => await ctx.runMutation(policy.removeOrganizationDrafts, { organizationId: ORG, userId: OWNER }));
        expect(await rows()).toHaveLength(1);

        await run(async (ctx) => {
            const row = await ctx.db.organizationPolicies.findFirst({ where: { organizationId: ORG } });

            await ctx.db.patch("organizationPolicies", row._id, { document: '{"schemaVersion":1,"unsentText":"on"}' });
        });
        await expect(save({ slot: NEW_CHAT_SLOT, text: "never asked" }, OTHER)).resolves.toStrictEqual({ reason: "person", status: "off" });
    });
});

describe("what is left of drafts", () => {
    it("goes by itself: the text within 30 days of the last change, the note that one is over after 90", async () => {
        await save({ text: "forgotten" });
        await send({ id: "sent-long-ago" }, NEW_CHAT_SLOT);

        const sweep = async (day: number): Promise<unknown[]> => {
            vi.setSystemTime(NOW + day * DAY_MS);
            await run(async (ctx) => await ctx.runMutation(gdpr.sweepExpiredDrafts, {}));

            return (await rows()).map((row) => row.draftId);
        };

        await expect(sweep(28)).resolves.toHaveLength(2);
        await expect(sweep(29)).resolves.toStrictEqual(["sent-long-ago"]);
        await expect(sweep(90)).resolves.toStrictEqual([]);
    });

    it("is swept for a person who only typed: a save keeps their shard on the list", async () => {
        const typist = "only-typed";

        await run(async (ctx) => {
            await ctx.db.insert("userSettings", { draftSyncEnabled: true, userId: typist });
        });
        await save({ slot: NEW_CHAT_SLOT, text: "never sent" }, typist);

        await expect(run(async (ctx) => await ctx.db.shardActivity.findFirst({ where: { shardKey: typist } }))).resolves.toMatchObject({
            lastActiveAt: NOW,
        });
    });

    it("is in the person's own export with its text, and goes with the account, more than a batch of it", async () => {
        await save({ text: "mine to take along" });
        await run(async (ctx) => {
            for (let index = 0; index < 45; index += 1) {
                await ctx.db.insert("composerDrafts", {
                    draftId: `ended-${String(index)}`,
                    endedAs: "sent",
                    expiresOn: NOW + DAY_MS,
                    revision: 1,
                    saveId: "save",
                    slot: NEW_CHAT_SLOT,
                    state: "ended",
                    updatedAt: 1,
                    userId: index < 41 ? OWNER : OTHER,
                });
            }
        });

        const exported = await run(async (ctx) => await ctx.runQuery(gdpr.collectDraftsForExport, { userId: OWNER }));

        expect(exported.rows).toMatchObject([{ device: "computer", slot: threadId, text: "mine to take along" }]);

        const erase = async (): Promise<unknown> => await run(async (ctx) => await ctx.runMutation(gdpr.deleteUserDrafts, { userId: OWNER }));

        await expect(erase()).resolves.toStrictEqual({ hasMore: true });
        await expect(erase()).resolves.toStrictEqual({ hasMore: false });
        expect((await rows()).every((row) => row.userId === OTHER)).toBe(true);
    });

    it("is worth following live only when another device was in use lately", async () => {
        const saved = await save({ device: PHONE, text: "from the phone" });

        await expect(read()).resolves.toMatchObject({ follow: false });
        await expect(read({ deviceId: LAPTOP.id })).resolves.toMatchObject({ follow: true });
        await end({ revision: saved.revision });
        await expect(read({ deviceId: LAPTOP.id })).resolves.toMatchObject({ follow: true });
        vi.setSystemTime(NOW + 8 * DAY_MS);
        await expect(read({ deviceId: LAPTOP.id })).resolves.toMatchObject({ follow: false });
    });
});
